/**
 * @file bench_uldp.c
 * @brief Performance, latency (p50/p95/p99), throughput, and loss-recovery benchmark for ULDP.
 */

#define _POSIX_C_SOURCE 200809L

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "uldp.h"
#include "uldp_udp.h"

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static int cmp_u32(const void *a, const void *b) {
    uint32_t va = *(const uint32_t *)a;
    uint32_t vb = *(const uint32_t *)b;
    return (va > vb) - (va < vb);
}

/* --------------------------------------------------------------------------
 * Benchmark 1: Pure CPU Frame Encode + CRC-16 + Decode Overhead
 * -------------------------------------------------------------------------- */
static int noop_send(void *ctx, const uint8_t *data, size_t len) {
    uint8_t *dst = (uint8_t *)ctx;
    memcpy(dst, data, len);
    return 0;
}

static void bench_cpu_codec(void) {
    const uint32_t iters = 200000u;
    const uint16_t sizes[3] = { 32u, 256u, 1024u };

    printf("\n[1] CPU Protocol Overhead (Zero-Copy TX + CRC-16 + RX Decode)\n");
    printf("    %-12s %-14s %-14s %-14s\n", "Payload", "ns / pkt", "Kpps", "Goodput MB/s");

    uint8_t wire[ULDP_MAX_FRAME_SIZE];
    for (int s = 0; s < 3; s++) {
        uint16_t plen = sizes[s];
        if (plen > ULDP_MAX_PAYLOAD) continue;

        uldp_conn_t tx, rx;
        uldp_config_t cfg;
        uldp_config_low_latency(&cfg);
        uldp_init(&tx, &cfg, noop_send, wire);
        uldp_init(&rx, &cfg, noop_send, wire);
        uldp_open_static(&tx, 0x1111u, 0u);
        uldp_open_static(&rx, 0x1111u, 0u);

        uint64_t t0 = now_ns();
        for (uint32_t i = 0; i < iters; i++) {
            uint8_t *p = uldp_tx_alloc(&tx, plen, NULL);
            if (!p) {
                /* Simulate ACK advancing window */
                tx.snd_una = tx.snd_nxt;
                for (uint16_t k = 0; k < ULDP_WINDOW_SIZE; k++) {
                    tx.tx_slots[k].state = 0u;
                }
                p = uldp_tx_alloc(&tx, plen, NULL);
            }
            p[0] = (uint8_t)i;
            uldp_tx_commit(&tx, plen, ULDP_FLAG_FAST, i);

            uldp_header_t hdr;
            uldp_err_t derr = uldp_decode_frame(wire, (size_t)ULDP_HEADER_SIZE + plen, &hdr);
            (void)derr;
        }
        uint64_t elapsed_ns = now_ns() - t0;
        double ns_per_pkt = (double)elapsed_ns / (double)iters;
        double kpps = (1e6 / ns_per_pkt);
        double mbps = ((double)plen * (double)iters) / ((double)elapsed_ns / 1e9) / (1024.0 * 1024.0);
        printf("    %-9u B  %10.1f ns  %10.1f K   %10.1f MB/s\n",
               plen, ns_per_pkt, kpps, mbps);
    }
}

/* --------------------------------------------------------------------------
 * Benchmark 2: Real Linux UDP Loopback Ping-Pong RTT Distribution
 * -------------------------------------------------------------------------- */
static void bench_udp_rtt(void) {
    const uint32_t samples = 5000u;
    uint32_t *rtts = (uint32_t *)malloc(samples * sizeof(uint32_t));
    assert(rtts != NULL);

    uldp_udp_t srv_u, cli_u;
    assert(uldp_udp_open_bind(&srv_u, "127.0.0.1", 0u) == 0);
    uint16_t port = uldp_udp_local_port(&srv_u);
    assert(uldp_udp_open_client(&cli_u, "127.0.0.1", port) == 0);

    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);

    uldp_conn_t srv, cli;
    assert(uldp_init(&srv, &cfg, uldp_udp_send_cb, &srv_u) == ULDP_OK);
    assert(uldp_init(&cli, &cfg, uldp_udp_send_cb, &cli_u) == ULDP_OK);
    assert(uldp_listen(&srv, 1u) == ULDP_OK);
    assert(uldp_connect(&cli, 0x2222u, 1u, uldp_now_us()) == ULDP_OK);

    while (uldp_get_state(&cli) != ULDP_STATE_ESTABLISHED ||
           uldp_get_state(&srv) != ULDP_STATE_ESTABLISHED) {
        uint32_t now = uldp_now_us();
        uldp_udp_drain_rx(&srv_u, &srv, 16, now);
        uldp_tick(&srv, now);
        uldp_udp_drain_rx(&cli_u, &cli, 16, now);
        uldp_tick(&cli, now);
    }

    uint8_t msg[64];
    memset(msg, 0x5A, sizeof(msg));

    for (uint32_t i = 0; i < samples; i++) {
        uint64_t t0 = now_ns();
        uint32_t now = uldp_now_us();
        assert(uldp_send(&cli, msg, sizeof(msg), ULDP_FLAG_FAST, now) == ULDP_OK);

        /* Wait for server to receive and echo */
        while (uldp_rx_available(&srv) == 0u) {
            uldp_udp_drain_rx(&srv_u, &srv, 16, uldp_now_us());
        }
        uint16_t rlen = 0u;
        const uint8_t *rp = uldp_rx_peek(&srv, &rlen, NULL);
        assert(uldp_send(&srv, rp, rlen, ULDP_FLAG_FAST, uldp_now_us()) == ULDP_OK);
        uldp_rx_consume(&srv);

        /* Wait for client to receive echo */
        while (uldp_rx_available(&cli) == 0u) {
            uldp_udp_drain_rx(&cli_u, &cli, 16, uldp_now_us());
        }
        uldp_rx_consume(&cli);

        uint64_t dt_ns = now_ns() - t0;
        rtts[i] = (uint32_t)(dt_ns / 1000ull); /* microseconds */
    }

    qsort(rtts, samples, sizeof(uint32_t), cmp_u32);

    printf("\n[2] Real Linux UDP Loopback Ping-Pong RTT (64-byte robotics telemetry, N=%u)\n", samples);
    printf("    min = %u us | p50 = %u us | p95 = %u us | p99 = %u us | max = %u us\n",
           rtts[0],
           rtts[samples / 2u],
           rtts[(samples * 95u) / 100u],
           rtts[(samples * 99u) / 100u],
           rtts[samples - 1u]);

    uldp_udp_close(&cli_u);
    uldp_udp_close(&srv_u);
    free(rtts);
}

/* --------------------------------------------------------------------------
 * Benchmark 3: Real Linux UDP Streaming Throughput
 * -------------------------------------------------------------------------- */
static void bench_udp_throughput(void) {
    const uint32_t total_msgs = 20000u;
    const uint16_t plen = (ULDP_MAX_PAYLOAD >= 1024u) ? 1024u : ULDP_MAX_PAYLOAD;

    uldp_udp_t srv_u, cli_u;
    assert(uldp_udp_open_bind(&srv_u, "127.0.0.1", 0u) == 0);
    uint16_t port = uldp_udp_local_port(&srv_u);
    assert(uldp_udp_open_client(&cli_u, "127.0.0.1", port) == 0);

    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);

    uldp_conn_t srv, cli;
    assert(uldp_init(&srv, &cfg, uldp_udp_send_cb, &srv_u) == ULDP_OK);
    assert(uldp_init(&cli, &cfg, uldp_udp_send_cb, &cli_u) == ULDP_OK);
    assert(uldp_listen(&srv, 10u) == ULDP_OK);
    assert(uldp_connect(&cli, 0x3333u, 10u, uldp_now_us()) == ULDP_OK);

    while (uldp_get_state(&cli) != ULDP_STATE_ESTABLISHED ||
           uldp_get_state(&srv) != ULDP_STATE_ESTABLISHED) {
        uint32_t now = uldp_now_us();
        uldp_udp_drain_rx(&srv_u, &srv, 32, now);
        uldp_tick(&srv, now);
        uldp_udp_drain_rx(&cli_u, &cli, 32, now);
        uldp_tick(&cli, now);
    }

    uint32_t sent = 0u, recvd = 0u;
    uint64_t t0 = now_ns();
    while (recvd < total_msgs) {
        uint32_t now = uldp_now_us();
        while (sent < total_msgs && uldp_tx_available(&cli) > 0u) {
            uint8_t *p = uldp_tx_alloc(&cli, plen, NULL);
            if (!p) break;
            p[0] = (uint8_t)sent;
            assert(uldp_tx_commit(&cli, plen, ULDP_FLAG_FAST, now) == ULDP_OK);
            sent++;
        }

        uldp_udp_drain_rx(&srv_u, &srv, 64, now);
        while (uldp_rx_available(&srv) > 0u) {
            uldp_rx_consume(&srv);
            recvd++;
        }
        uldp_tick(&srv, now);

        uldp_udp_drain_rx(&cli_u, &cli, 64, now);
        uldp_tick(&cli, now);
    }
    uint64_t elapsed_ns = now_ns() - t0;
    double sec = (double)elapsed_ns / 1e9;
    double msg_s = (double)total_msgs / sec;
    double mbps = ((double)total_msgs * (double)plen * 8.0) / sec / 1e6;

    printf("\n[3] Real Linux UDP Reliable Streaming Throughput (%u B payload, %u msgs)\n",
           plen, total_msgs);
    printf("    %.0f msg/s | %.1f Mbps goodput | elapsed = %.1f ms\n",
           msg_s, mbps, sec * 1000.0);

    uldp_udp_close(&cli_u);
    uldp_udp_close(&srv_u);
}

/* --------------------------------------------------------------------------
 * Benchmark 4: Lossy Wireless Link (5% Loss, 2 ms RTT) Tail Latency
 *              SACK Fast-Retransmit vs RTO-Only
 * -------------------------------------------------------------------------- */
#define LOSS_Q 128
typedef struct {
    uint8_t  data[ULDP_MAX_FRAME_SIZE];
    size_t   len;
    uint32_t deliver_us;
    int      dst;
    bool     used;
} lq_item_t;

typedef struct {
    lq_item_t q[LOSS_Q];
    uint32_t  now_us;
    uint32_t  one_way_us;
    uint32_t  loss_pct;
    uint32_t  rng;
} loss_net_t;

typedef struct {
    loss_net_t *net;
    int         src;
} loss_ep_t;

static int loss_send_cb(void *ctx, const uint8_t *data, size_t len) {
    loss_ep_t *ep = (loss_ep_t *)ctx;
    loss_net_t *net = ep->net;
    uint32_t x = net->rng;
    x ^= x << 13; x ^= x >> 17; x ^= x << 5;
    net->rng = x;
    if ((x % 100u) < net->loss_pct) {
        return 0;
    }
    for (int i = 0; i < LOSS_Q; i++) {
        if (!net->q[i].used) {
            memcpy(net->q[i].data, data, len);
            net->q[i].len        = len;
            net->q[i].deliver_us = net->now_us + net->one_way_us;
            net->q[i].dst        = 1 - ep->src;
            net->q[i].used       = true;
            return 0;
        }
    }
    return 0;
}

static void run_loss_sim(const char *label, uint8_t fast_retx_thresh, uint32_t min_rto_us) {
    const uint32_t total = 1000u;
    uint32_t *lat = (uint32_t *)malloc(total * sizeof(uint32_t));
    uint32_t *send_ts = (uint32_t *)malloc(total * sizeof(uint32_t));
    assert(lat && send_ts);

    loss_net_t net;
    memset(&net, 0, sizeof(net));
    net.one_way_us = 1000u; /* 2 ms RTT */
    net.loss_pct   = 5u;    /* 5% random packet loss */
    net.rng        = 0x20261208u;

    loss_ep_t ep_a = { &net, 0 };
    loss_ep_t ep_b = { &net, 1 };

    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    cfg.fast_retx_thresh = fast_retx_thresh;
    cfg.min_rto_us       = min_rto_us;
    cfg.initial_rto_us   = min_rto_us;

    uldp_conn_t a, b;
    uldp_init(&a, &cfg, loss_send_cb, &ep_a);
    uldp_init(&b, &cfg, loss_send_cb, &ep_b);
    uldp_open_static(&a, 0x5555u, 0u);
    uldp_open_static(&b, 0x5555u, 0u);

    uint32_t sent = 0u, recvd = 0u;
    uint32_t next_send_us = 0u;
    uint8_t  payload[32];
    memset(payload, 0x33, sizeof(payload));

    /* Simulate a 1 kHz (1000 us period) robotics telemetry stream */
    while (recvd < total) {
        if (sent < total && net.now_us >= next_send_us && uldp_tx_available(&a) > 0u) {
            payload[0] = (uint8_t)(sent & 0xFFu);
            payload[1] = (uint8_t)((sent >> 8) & 0xFFu);
            if (uldp_send(&a, payload, sizeof(payload), ULDP_FLAG_FAST, net.now_us) == ULDP_OK) {
                send_ts[sent] = net.now_us;
                sent++;
                next_send_us = net.now_us + 1000u;
            }
        }

        net.now_us += 100u;
        for (int i = 0; i < LOSS_Q; i++) {
            if (net.q[i].used && (int32_t)(net.now_us - net.q[i].deliver_us) >= 0) {
                lq_item_t it = net.q[i];
                net.q[i].used = false;
                uldp_input(it.dst == 0 ? &a : &b, it.data, it.len, net.now_us);
            }
        }
        uldp_tick(&a, net.now_us);
        uldp_tick(&b, net.now_us);

        uint16_t rlen = 0u;
        while (uldp_rx_available(&b) > 0u) {
            const uint8_t *rp = uldp_rx_peek(&b, &rlen, NULL);
            uint32_t id = (uint32_t)rp[0] | ((uint32_t)rp[1] << 8);
            assert(id == recvd);
            lat[recvd] = net.now_us - send_ts[recvd];
            uldp_rx_consume(&b);
            recvd++;
        }
    }

    qsort(lat, total, sizeof(uint32_t), cmp_u32);
    uldp_stats_t sa;
    uldp_get_stats(&a, &sa);

    printf("    %-28s p50=%4.1f ms | p95=%4.1f ms | p99=%4.1f ms | max=%5.1f ms (fast=%u, rto=%u)\n",
           label,
           lat[total / 2u] / 1000.0,
           lat[(total * 95u) / 100u] / 1000.0,
           lat[(total * 99u) / 100u] / 1000.0,
           lat[total - 1u] / 1000.0,
           sa.tx_fast_retx, sa.tx_rto_retx);

    free(lat);
    free(send_ts);
}

int main(void) {
    printf("=== ULDP Benchmark Suite ===\n");
    printf("Compile config: ULDP_WINDOW_SIZE=%u, ULDP_MAX_PAYLOAD=%u, sizeof(uldp_conn_t)=%zu bytes (%.2f KB)\n",
           (unsigned)ULDP_WINDOW_SIZE, (unsigned)ULDP_MAX_PAYLOAD,
           sizeof(uldp_conn_t), (double)sizeof(uldp_conn_t) / 1024.0);

    bench_cpu_codec();
    bench_udp_rtt();
    bench_udp_throughput();

    printf("\n[4] Simulated 1 kHz Telemetry Stream over 5%% Loss / 2 ms RTT Wi-Fi Link (N=1000)\n");
    run_loss_sim("ULDP SACK Fast-Retx (t=1):", 1u, 10000u);
    run_loss_sim("ULDP SACK Fast-Retx (t=2):", 2u, 10000u);
    run_loss_sim("RTO-only baseline (200ms):", 255u, 200000u);

    printf("\nBenchmark complete.\n");
    return 0;
}
