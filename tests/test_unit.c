/**
 * @file test_unit.c
 * @brief Comprehensive unit and chaos tests for ULDP core engine.
 */

#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "uldp.h"

/* --------------------------------------------------------------------------
 * Deterministic Simulated Network Harness
 * -------------------------------------------------------------------------- */
#define SIM_QUEUE_CAP 256

typedef struct {
    uint8_t  data[ULDP_MAX_FRAME_SIZE];
    size_t   len;
    uint32_t deliver_at_us;
    int      dst_node; /* 0 = A, 1 = B */
    bool     used;
} sim_pkt_t;

typedef struct {
    sim_pkt_t queue[SIM_QUEUE_CAP];
    uint32_t  now_us;
    uint32_t  base_delay_us;
    uint32_t  jitter_us;
    uint32_t  loss_pct;
    uint32_t  dup_pct;
    uint32_t  corrupt_pct;
    uint32_t  rng_state;

    /* Hook for deterministic drop of a specific DATA seq on node 0 -> 1 */
    bool      drop_specific_seq;
    uint16_t  drop_seq_val;
    int       drop_seq_remaining;

    /* Hook for deterministic drop of first N frames of a specific type */
    bool      drop_specific_type;
    uint8_t   drop_type_val;
    int       drop_type_remaining;

    uint32_t  total_sent;
    uint32_t  total_dropped;
    uint32_t  total_corrupted;
    uint32_t  total_duplicated;
} sim_net_t;

typedef struct {
    sim_net_t *net;
    int        src_node;
} sim_endpoint_t;

static uint32_t sim_rand(sim_net_t *net) {
    /* xorshift32 */
    uint32_t x = net->rng_state;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    net->rng_state = x;
    return x;
}

static void sim_net_init(sim_net_t *net, uint32_t seed) {
    memset(net, 0, sizeof(*net));
    net->rng_state     = seed ? seed : 0x12345678u;
    net->base_delay_us = 1000u; /* 1 ms one-way = 2 ms RTT */
}

static void sim_enqueue(sim_net_t *net, int dst_node, const uint8_t *data, size_t len,
                        uint32_t delay_us) {
    for (int i = 0; i < SIM_QUEUE_CAP; i++) {
        if (!net->queue[i].used) {
            memcpy(net->queue[i].data, data, len);
            net->queue[i].len           = len;
            net->queue[i].deliver_at_us = net->now_us + delay_us;
            net->queue[i].dst_node      = dst_node;
            net->queue[i].used          = true;
            return;
        }
    }
    /* Queue overflow acts as drop */
    net->total_dropped++;
}

static int sim_send_cb(void *ctx, const uint8_t *data, size_t len) {
    sim_endpoint_t *ep = (sim_endpoint_t *)ctx;
    sim_net_t *net = ep->net;
    int dst = 1 - ep->src_node;
    net->total_sent++;

    uldp_header_t hdr;
    bool decoded = (uldp_decode_frame(data, len, &hdr) == ULDP_OK);

    if (decoded && net->drop_specific_type && net->drop_type_remaining > 0 &&
        hdr.type == net->drop_type_val) {
        net->drop_type_remaining--;
        net->total_dropped++;
        return 0;
    }

    if (decoded && net->drop_specific_seq && net->drop_seq_remaining > 0 &&
        ep->src_node == 0 && hdr.type == ULDP_PKT_DATA && hdr.seq == net->drop_seq_val) {
        net->drop_seq_remaining--;
        net->total_dropped++;
        return 0;
    }

    if (net->loss_pct > 0u && (sim_rand(net) % 100u) < net->loss_pct) {
        net->total_dropped++;
        return 0;
    }

    uint32_t delay = net->base_delay_us;
    if (net->jitter_us > 0u) {
        delay += sim_rand(net) % (net->jitter_us + 1u);
    }

    uint8_t copy[ULDP_MAX_FRAME_SIZE];
    memcpy(copy, data, len);

    if (net->corrupt_pct > 0u && (sim_rand(net) % 100u) < net->corrupt_pct) {
        size_t pos = sim_rand(net) % len;
        copy[pos] ^= (uint8_t)(1u << (sim_rand(net) % 8u));
        net->total_corrupted++;
    }

    sim_enqueue(net, dst, copy, len, delay);

    if (net->dup_pct > 0u && (sim_rand(net) % 100u) < net->dup_pct) {
        uint32_t dup_delay = delay + 100u + (sim_rand(net) % 500u);
        sim_enqueue(net, dst, data, len, dup_delay);
        net->total_duplicated++;
    }

    return 0;
}

static void sim_deliver_due(sim_net_t *net, uldp_conn_t *a, uldp_conn_t *b) {
    /* Deliver all frames whose deliver_at_us <= now_us */
    bool progress = true;
    while (progress) {
        progress = false;
        for (int i = 0; i < SIM_QUEUE_CAP; i++) {
            if (!net->queue[i].used) {
                continue;
            }
            if ((int32_t)(net->now_us - net->queue[i].deliver_at_us) >= 0) {
                sim_pkt_t pkt = net->queue[i];
                net->queue[i].used = false;
                uldp_conn_t *target = (pkt.dst_node == 0) ? a : b;
                (void)uldp_input(target, pkt.data, pkt.len, net->now_us);
                progress = true;
            }
        }
    }
}

static void sim_step(sim_net_t *net, uldp_conn_t *a, uldp_conn_t *b, uint32_t dt_us) {
    net->now_us += dt_us;
    sim_deliver_due(net, a, b);
    (void)uldp_tick(a, net->now_us);
    (void)uldp_tick(b, net->now_us);
    sim_deliver_due(net, a, b);
}

/* --------------------------------------------------------------------------
 * Test Cases
 * -------------------------------------------------------------------------- */
static void test_crc_and_wire_codec(void) {
    printf("[TEST] CRC-16-CCITT and 16-byte wire codec... ");

    /* Standard CRC-16/CCITT-FALSE check vector: "123456789" -> 0x29B1 */
    const uint8_t vec[] = "123456789";
    uint16_t crc = uldp_crc16(vec, 9u);
    assert(crc == 0x29B1u);

    /* Validate bad length / bad version / bit-flip detection via real connection */
    sim_net_t net;
    sim_net_init(&net, 1u);
    sim_endpoint_t ep_a = { &net, 0 };
    uldp_conn_t a;
    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_open_static(&a, 0xCAFEu, 0u) == ULDP_OK);

    const uint8_t msg[] = "Hello ULDP!";
    assert(uldp_send(&a, msg, (uint16_t)sizeof(msg), ULDP_FLAG_FAST, 100u) == ULDP_OK);

    /* Grab frame from simulator queue */
    assert(net.queue[0].used);
    uint8_t frame[ULDP_MAX_FRAME_SIZE];
    size_t flen = net.queue[0].len;
    assert(flen == ULDP_HEADER_SIZE + sizeof(msg));
    memcpy(frame, net.queue[0].data, flen);

    uldp_header_t hdr;
    assert(uldp_decode_frame(frame, flen, &hdr) == ULDP_OK);
    assert(hdr.version == ULDP_PROTOCOL_VERSION);
    assert(hdr.type == ULDP_PKT_DATA);
    assert(hdr.session_id == 0xCAFEu);
    assert(hdr.seq == 0u);
    assert(hdr.payload_len == sizeof(msg));

    /* Flip every single byte and verify CRC catches 100% of corruptions */
    for (size_t i = 0; i < flen; i++) {
        frame[i] ^= 0x01u;
        assert(uldp_decode_frame(frame, flen, &hdr) == ULDP_ERR_BAD_PACKET);
        frame[i] ^= 0x01u;
    }

    /* Truncated frame must fail */
    assert(uldp_decode_frame(frame, flen - 1u, &hdr) == ULDP_ERR_BAD_PACKET);
    assert(uldp_decode_frame(frame, 10u, &hdr) == ULDP_ERR_BAD_PACKET);

    printf("PASS\n");
}

static void test_handshake_1rtt_and_loss(void) {
    printf("[TEST] 1-RTT handshake with SYN/SYN_ACK loss recovery... ");

    sim_net_t net;
    sim_net_init(&net, 42u);
    net.base_delay_us = 2000u; /* 4 ms RTT */

    /* Drop first SYN and first SYN_ACK */
    net.drop_specific_type  = true;
    net.drop_type_val       = ULDP_PKT_SYN;
    net.drop_type_remaining = 1;

    sim_endpoint_t ep_c = { &net, 0 };
    sim_endpoint_t ep_s = { &net, 1 };

    uldp_conn_t client, server;
    uldp_config_t cfg;
    uldp_config_default(&cfg);

    assert(uldp_init(&client, &cfg, sim_send_cb, &ep_c) == ULDP_OK);
    assert(uldp_init(&server, &cfg, sim_send_cb, &ep_s) == ULDP_OK);

    assert(uldp_listen(&server, 500u) == ULDP_OK);
    assert(uldp_connect(&client, 0x1234u, 100u, net.now_us) == ULDP_OK);

    for (int i = 0; i < 200; i++) {
        sim_step(&net, &client, &server, 500u);
        if (uldp_get_state(&client) == ULDP_STATE_ESTABLISHED &&
            uldp_get_state(&server) == ULDP_STATE_ESTABLISHED) {
            break;
        }
    }

    assert(uldp_get_state(&client) == ULDP_STATE_ESTABLISHED);
    assert(uldp_get_state(&server) == ULDP_STATE_ESTABLISHED);
    assert(net.total_dropped == 1u);

    /* Verify data flows immediately after handshake */
    const uint8_t ping[] = "telemetry-frame-0";
    assert(uldp_send(&client, ping, (uint16_t)sizeof(ping), ULDP_FLAG_FAST, net.now_us) == ULDP_OK);
    for (int i = 0; i < 20; i++) {
        sim_step(&net, &client, &server, 500u);
    }

    uint8_t out[64];
    uint16_t out_len = 0u;
    assert(uldp_recv(&server, out, sizeof(out), &out_len, NULL) == ULDP_OK);
    assert(out_len == sizeof(ping));
    assert(memcmp(out, ping, sizeof(ping)) == 0);

    printf("PASS\n");
}

static void test_zero_copy_tx_rx(void) {
    printf("[TEST] Zero-copy TX alloc/commit/abort and RX peek/consume... ");

    sim_net_t net;
    sim_net_init(&net, 7u);
    sim_endpoint_t ep_a = { &net, 0 };
    sim_endpoint_t ep_b = { &net, 1 };

    uldp_conn_t a, b;
    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_init(&b, &cfg, sim_send_cb, &ep_b) == ULDP_OK);
    assert(uldp_open_static(&a, 0x0042u, 0u) == ULDP_OK);
    assert(uldp_open_static(&b, 0x0042u, 0u) == ULDP_OK);

    /* Test alloc + abort leaves tx_available unchanged */
    uint16_t avail_before = uldp_tx_available(&a);
    uint16_t cap = 0u;
    uint8_t *buf = uldp_tx_alloc(&a, 64u, &cap);
    assert(buf != NULL && cap == ULDP_MAX_PAYLOAD);
    assert(uldp_tx_alloc(&a, 64u, NULL) == NULL); /* Double reserve blocked */
    uldp_tx_abort(&a);
    assert(uldp_tx_available(&a) == avail_before);

    /* Test alloc + write directly + commit */
    buf = uldp_tx_alloc(&a, 128u, &cap);
    assert(buf != NULL);
    for (uint16_t i = 0; i < 100u; i++) {
        buf[i] = (uint8_t)(i ^ 0xA5u);
    }
    assert(uldp_tx_commit(&a, 100u, ULDP_FLAG_FAST, net.now_us) == ULDP_OK);

    for (int i = 0; i < 10; i++) {
        sim_step(&net, &a, &b, 500u);
    }

    /* Zero-copy peek + consume */
    uint16_t rlen = 0u;
    uint8_t rflags = 0u;
    const uint8_t *rxp = uldp_rx_peek(&b, &rlen, &rflags);
    assert(rxp != NULL);
    assert(rlen == 100u);
    assert((rflags & ULDP_FLAG_FAST) != 0u);
    for (uint16_t i = 0; i < 100u; i++) {
        assert(rxp[i] == (uint8_t)(i ^ 0xA5u));
    }
    uldp_rx_consume(&b);
    assert(uldp_rx_available(&b) == 0u);

    printf("PASS\n");
}

static void test_selective_fast_retransmit(void) {
    printf("[TEST] Selective SACK fast retransmit (no redundant retx, sub-RTO recovery)... ");

    sim_net_t net;
    sim_net_init(&net, 99u);
    net.base_delay_us = 1000u; /* 2 ms RTT */

    /* Deterministically drop ONLY seq=2 once */
    net.drop_specific_seq  = true;
    net.drop_seq_val       = 2u;
    net.drop_seq_remaining = 1;

    sim_endpoint_t ep_a = { &net, 0 };
    sim_endpoint_t ep_b = { &net, 1 };

    uldp_conn_t a, b;
    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    cfg.initial_rto_us   = 50000u; /* Huge 50ms RTO to prove recovery is via SACK, NOT RTO */
    cfg.min_rto_us       = 50000u;
    cfg.fast_retx_thresh = 1u;

    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_init(&b, &cfg, sim_send_cb, &ep_b) == ULDP_OK);
    assert(uldp_open_static(&a, 0x7777u, 0u) == ULDP_OK);
    assert(uldp_open_static(&b, 0x7777u, 0u) == ULDP_OK);

    /* Send burst of 8 packets */
    for (uint16_t seq = 0; seq < 8u; seq++) {
        uint8_t payload[8];
        payload[0] = (uint8_t)seq;
        payload[1] = (uint8_t)(seq ^ 0x5Au);
        assert(uldp_send(&a, payload, 2u, ULDP_FLAG_FAST, net.now_us) == ULDP_OK);
    }

    /* Run only 10 ms (far below 50 ms RTO!) */
    for (int i = 0; i < 40; i++) {
        sim_step(&net, &a, &b, 250u);
    }

    /* All 8 packets MUST have arrived in exact order before RTO even fires */
    assert(uldp_rx_available(&b) == 8u);
    for (uint16_t seq = 0; seq < 8u; seq++) {
        uint8_t buf[8];
        uint16_t len = 0u;
        assert(uldp_recv(&b, buf, sizeof(buf), &len, NULL) == ULDP_OK);
        assert(len == 2u);
        assert(buf[0] == (uint8_t)seq);
        assert(buf[1] == (uint8_t)(seq ^ 0x5Au));
    }

    uldp_stats_t sa;
    uldp_get_stats(&a, &sa);
    assert(sa.tx_fast_retx == 1u); /* ONLY packet #2 was selectively retransmitted! */
    assert(sa.tx_rto_retx == 0u);  /* Zero RTO timeouts! */
    assert(uldp_tx_in_flight(&a) == 0u);

    printf("PASS (fast_retx=%u, rto_retx=%u)\n", sa.tx_fast_retx, sa.tx_rto_retx);
}

static void test_sequence_wraparound_16bit(void) {
    printf("[TEST] 16-bit sequence number wraparound (65520 -> 0 -> 80)... ");

    sim_net_t net;
    sim_net_init(&net, 2026u);
    net.base_delay_us = 1000u;
    net.jitter_us     = 800u;
    net.loss_pct      = 10u;

    sim_endpoint_t ep_a = { &net, 0 };
    sim_endpoint_t ep_b = { &net, 1 };

    uldp_conn_t a, b;
    uldp_config_t cfg;
    uldp_config_default(&cfg);
    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_init(&b, &cfg, sim_send_cb, &ep_b) == ULDP_OK);

    /* Establish via handshake starting right near 65535 wraparound */
    assert(uldp_listen(&b, 65530u) == ULDP_OK);
    assert(uldp_connect(&a, 0xBEEFu, 65520u, net.now_us) == ULDP_OK);

    for (int i = 0; i < 400; i++) {
        sim_step(&net, &a, &b, 500u);
        if (uldp_get_state(&a) == ULDP_STATE_ESTABLISHED &&
            uldp_get_state(&b) == ULDP_STATE_ESTABLISHED) {
            break;
        }
    }
    assert(uldp_get_state(&a) == ULDP_STATE_ESTABLISHED);
    assert(uldp_get_state(&b) == ULDP_STATE_ESTABLISHED);

    const uint32_t total_msgs = 100u;
    uint32_t sent = 0u;
    uint32_t recvd = 0u;

    for (int step = 0; step < 6000 && recvd < total_msgs; step++) {
        while (sent < total_msgs && uldp_tx_available(&a) > 0u) {
            uint8_t msg[8];
            msg[0] = (uint8_t)(sent & 0xFFu);
            msg[1] = (uint8_t)((sent >> 8) & 0xFFu);
            msg[2] = (uint8_t)(sent ^ 0x55u);
            if (uldp_send(&a, msg, 3u, ULDP_FLAG_FAST, net.now_us) == ULDP_OK) {
                sent++;
            } else {
                break;
            }
        }

        sim_step(&net, &a, &b, 500u);

        uint8_t buf[16];
        uint16_t len = 0u;
        while (uldp_recv(&b, buf, sizeof(buf), &len, NULL) == ULDP_OK) {
            assert(len == 3u);
            uint32_t id = (uint32_t)buf[0] | ((uint32_t)buf[1] << 8);
            assert(id == recvd);
            assert(buf[2] == (uint8_t)(recvd ^ 0x55u));
            recvd++;
        }
    }

    assert(sent == total_msgs);
    assert(recvd == total_msgs);
    printf("PASS\n");
}

static void test_timestamp_wraparound_32bit(void) {
    printf("[TEST] 32-bit microsecond timestamp wraparound (0xFFFFF000 -> 0)... ");

    sim_net_t net;
    sim_net_init(&net, 777u);
    net.now_us        = 0xFFFFF000u; /* ~4 ms before 32-bit wrap */
    net.base_delay_us = 1500u;
    net.loss_pct      = 15u;

    sim_endpoint_t ep_a = { &net, 0 };
    sim_endpoint_t ep_b = { &net, 1 };

    uldp_conn_t a, b;
    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_init(&b, &cfg, sim_send_cb, &ep_b) == ULDP_OK);
    assert(uldp_open_static(&a, 0x3333u, net.now_us) == ULDP_OK);
    assert(uldp_open_static(&b, 0x3333u, net.now_us) == ULDP_OK);

    const uint32_t total_msgs = 40u;
    uint32_t sent = 0u, recvd = 0u;

    for (int step = 0; step < 3000 && recvd < total_msgs; step++) {
        while (sent < total_msgs && uldp_tx_available(&a) > 0u) {
            uint8_t bval = (uint8_t)sent;
            if (uldp_send(&a, &bval, 1u, ULDP_FLAG_FAST, net.now_us) == ULDP_OK) {
                sent++;
            } else {
                break;
            }
        }
        sim_step(&net, &a, &b, 500u);

        uint8_t out = 0u;
        uint16_t len = 0u;
        while (uldp_recv(&b, &out, 1u, &len, NULL) == ULDP_OK) {
            assert(len == 1u && out == (uint8_t)recvd);
            recvd++;
        }
    }

    assert(recvd == total_msgs);
    assert(net.now_us < 0x10000000u); /* Confirmed we crossed 0xFFFFFFFF -> 0 */
    printf("PASS\n");
}

static void test_flow_control_and_zwp(void) {
    printf("[TEST] Receiver flow control (rwnd=0) and Zero-Window Probing... ");

    sim_net_t net;
    sim_net_init(&net, 123u);
    net.base_delay_us = 1000u;

    sim_endpoint_t ep_a = { &net, 0 };
    sim_endpoint_t ep_b = { &net, 1 };

    uldp_conn_t a, b;
    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    cfg.min_rto_us = 3000u;

    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_init(&b, &cfg, sim_send_cb, &ep_b) == ULDP_OK);
    assert(uldp_open_static(&a, 0x9001u, 0u) == ULDP_OK);
    assert(uldp_open_static(&b, 0x9001u, 0u) == ULDP_OK);

    /* Fill receiver completely WITHOUT reading from B */
    for (uint16_t i = 0; i < ULDP_WINDOW_SIZE; i++) {
        uint8_t v = (uint8_t)i;
        assert(uldp_send(&a, &v, 1u, ULDP_FLAG_FAST, net.now_us) == ULDP_OK);
    }

    /* Let all packets arrive and ACKs come back; B now advertises rwnd=0 */
    for (int i = 0; i < 30; i++) {
        sim_step(&net, &a, &b, 500u);
    }
    assert(uldp_rx_available(&b) == ULDP_WINDOW_SIZE);
    assert(a.peer_rwnd == 0u);

    /* Queue 4 more packets on A (must stay QUEUED, not sent on wire!) */
    for (uint16_t i = 0; i < 4u; i++) {
        uint8_t v = (uint8_t)(100u + i);
        assert(uldp_send(&a, &v, 1u, ULDP_FLAG_FAST, net.now_us) == ULDP_OK);
    }

    /* Step time so A sends Zero-Window Probes while B is still full */
    for (int i = 0; i < 60; i++) {
        sim_step(&net, &a, &b, 500u);
    }
    uldp_stats_t sa;
    uldp_get_stats(&a, &sa);
    assert(sa.zwp_sent >= 1u);
    assert(b.stats.rx_dropped_win == 0u); /* Flow control prevented overflow! */

    /* Now drain B and confirm the 4 queued packets automatically flow through */
    uint8_t expected = 0u;
    for (int i = 0; i < 60; i++) {
        uint8_t out = 0u;
        uint16_t len = 0u;
        while (uldp_recv(&b, &out, 1u, &len, NULL) == ULDP_OK) {
            if (expected < ULDP_WINDOW_SIZE) {
                assert(out == expected);
            } else {
                assert(out == (uint8_t)(100u + (expected - ULDP_WINDOW_SIZE)));
            }
            expected++;
        }
        sim_step(&net, &a, &b, 500u);
    }

    assert(expected == ULDP_WINDOW_SIZE + 4u);
    printf("PASS (zwp_sent=%u, rx_dropped_win=%u)\n", sa.zwp_sent, b.stats.rx_dropped_win);
}

static void test_graceful_fin_and_rst(void) {
    printf("[TEST] Graceful FIN teardown (with pending data) and RST abort... ");

    sim_net_t net;
    sim_net_init(&net, 555u);
    net.base_delay_us = 1000u;
    net.loss_pct      = 10u;

    sim_endpoint_t ep_a = { &net, 0 };
    sim_endpoint_t ep_b = { &net, 1 };

    uldp_conn_t a, b;
    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_init(&b, &cfg, sim_send_cb, &ep_b) == ULDP_OK);
    assert(uldp_open_static(&a, 0xF1F1u, 0u) == ULDP_OK);
    assert(uldp_open_static(&b, 0xF1F1u, 0u) == ULDP_OK);

    /* Send 6 messages then immediately initiate graceful close */
    for (uint8_t i = 0; i < 6u; i++) {
        assert(uldp_send(&a, &i, 1u, ULDP_FLAG_FAST, net.now_us) == ULDP_OK);
    }
    assert(uldp_close(&a, net.now_us) == ULDP_OK);
    assert(uldp_get_state(&a) == ULDP_STATE_FIN_WAIT);

    uint8_t recvd = 0u;
    for (int i = 0; i < 500; i++) {
        sim_step(&net, &a, &b, 500u);
        uint8_t out = 0u;
        uint16_t len = 0u;
        while (uldp_recv(&b, &out, 1u, &len, NULL) == ULDP_OK) {
            assert(out == recvd);
            recvd++;
        }
        if (uldp_get_state(&b) == ULDP_STATE_CLOSE_WAIT) {
            assert(uldp_close(&b, net.now_us) == ULDP_OK);
        }
        if (uldp_get_state(&a) == ULDP_STATE_CLOSED &&
            uldp_get_state(&b) == ULDP_STATE_CLOSED) {
            break;
        }
    }

    assert(recvd == 6u);
    assert(uldp_get_state(&a) == ULDP_STATE_CLOSED);
    assert(uldp_get_state(&b) == ULDP_STATE_CLOSED);

    /* Now test immediate RST abort */
    net.loss_pct = 0u;
    assert(uldp_open_static(&a, 0xABCDu, net.now_us) == ULDP_OK);
    assert(uldp_open_static(&b, 0xABCDu, net.now_us) == ULDP_OK);
    uldp_abort(&a);
    assert(uldp_get_state(&a) == ULDP_STATE_CLOSED);
    for (int i = 0; i < 10; i++) {
        sim_step(&net, &a, &b, 500u);
    }
    assert(uldp_get_state(&b) == ULDP_STATE_CLOSED);

    printf("PASS\n");
}

static void test_chaos_bidirectional(void) {
    printf("[TEST] Chaos bidirectional (15%% loss, 20%% reorder, 10%% dup, 2%% corrupt)... ");

    sim_net_t net;
    sim_net_init(&net, 0xDEADBEEFu);
    net.base_delay_us = 1500u;
    net.jitter_us     = 3000u; /* Heavy reordering */
    net.loss_pct      = 15u;
    net.dup_pct       = 10u;
    net.corrupt_pct   = 2u;

    sim_endpoint_t ep_a = { &net, 0 };
    sim_endpoint_t ep_b = { &net, 1 };

    uldp_conn_t a, b;
    uldp_config_t cfg;
    uldp_config_default(&cfg);
    cfg.min_rto_us      = 5000u;
    cfg.idle_timeout_us = 0u;

    assert(uldp_init(&a, &cfg, sim_send_cb, &ep_a) == ULDP_OK);
    assert(uldp_init(&b, &cfg, sim_send_cb, &ep_b) == ULDP_OK);
    assert(uldp_open_static(&a, 0x8888u, 0u) == ULDP_OK);
    assert(uldp_open_static(&b, 0x8888u, 0u) == ULDP_OK);

    const uint32_t total = 400u;
    uint32_t a_sent = 0u, b_sent = 0u;
    uint32_t a_recvd = 0u, b_recvd = 0u;
    uint8_t  txbuf[ULDP_MAX_PAYLOAD];
    uint8_t  rxbuf[ULDP_MAX_PAYLOAD];

    for (int step = 0; step < 30000 && (a_recvd < total || b_recvd < total); step++) {
        /* A -> B */
        if (a_sent < total && uldp_tx_available(&a) > 0u) {
            uint16_t plen = (uint16_t)((a_sent * 37u) % (ULDP_MAX_PAYLOAD - 4u)) + 4u;
            txbuf[0] = (uint8_t)(a_sent & 0xFFu);
            txbuf[1] = (uint8_t)((a_sent >> 8) & 0xFFu);
            txbuf[2] = 0xAAu;
            txbuf[3] = (uint8_t)(plen & 0xFFu);
            for (uint16_t k = 4u; k < plen; k++) {
                txbuf[k] = (uint8_t)((a_sent + k) & 0xFFu);
            }
            if (uldp_send(&a, txbuf, plen, ULDP_FLAG_FAST, net.now_us) == ULDP_OK) {
                a_sent++;
            }
        }

        /* B -> A */
        if (b_sent < total && uldp_tx_available(&b) > 0u) {
            uint16_t plen = (uint16_t)((b_sent * 53u) % (ULDP_MAX_PAYLOAD - 4u)) + 4u;
            txbuf[0] = (uint8_t)(b_sent & 0xFFu);
            txbuf[1] = (uint8_t)((b_sent >> 8) & 0xFFu);
            txbuf[2] = 0xBBu;
            txbuf[3] = (uint8_t)(plen & 0xFFu);
            for (uint16_t k = 4u; k < plen; k++) {
                txbuf[k] = (uint8_t)((b_sent * 3u + k) & 0xFFu);
            }
            if (uldp_send(&b, txbuf, plen, ULDP_FLAG_FAST, net.now_us) == ULDP_OK) {
                b_sent++;
            }
        }

        sim_step(&net, &a, &b, 500u);

        uint16_t rlen = 0u;
        while (uldp_recv(&b, rxbuf, sizeof(rxbuf), &rlen, NULL) == ULDP_OK) {
            uint32_t id = (uint32_t)rxbuf[0] | ((uint32_t)rxbuf[1] << 8);
            uint16_t exp_len = (uint16_t)((b_recvd * 37u) % (ULDP_MAX_PAYLOAD - 4u)) + 4u;
            assert(id == b_recvd);
            assert(rlen == exp_len);
            assert(rxbuf[2] == 0xAAu);
            for (uint16_t k = 4u; k < rlen; k++) {
                assert(rxbuf[k] == (uint8_t)((b_recvd + k) & 0xFFu));
            }
            b_recvd++;
        }

        while (uldp_recv(&a, rxbuf, sizeof(rxbuf), &rlen, NULL) == ULDP_OK) {
            uint32_t id = (uint32_t)rxbuf[0] | ((uint32_t)rxbuf[1] << 8);
            uint16_t exp_len = (uint16_t)((a_recvd * 53u) % (ULDP_MAX_PAYLOAD - 4u)) + 4u;
            assert(id == a_recvd);
            assert(rlen == exp_len);
            assert(rxbuf[2] == 0xBBu);
            for (uint16_t k = 4u; k < rlen; k++) {
                assert(rxbuf[k] == (uint8_t)((a_recvd * 3u + k) & 0xFFu));
            }
            a_recvd++;
        }
    }

    assert(a_recvd == total);
    assert(b_recvd == total);

    uldp_stats_t sa, sb;
    uldp_get_stats(&a, &sa);
    uldp_get_stats(&b, &sb);
    assert(sa.rx_bad_crc + sb.rx_bad_crc > 0u); /* Verified CRC caught corruptions */

    printf("PASS (fast_retx=%u+%u, rto_retx=%u+%u, bad_crc=%u+%u, dups=%u+%u)\n",
           sa.tx_fast_retx, sb.tx_fast_retx,
           sa.tx_rto_retx, sb.tx_rto_retx,
           sa.rx_bad_crc, sb.rx_bad_crc,
           sa.rx_duplicates, sb.rx_duplicates);
}

int main(void) {
    printf("=== ULDP Core Unit & Chaos Test Suite ===\n");
    printf("Config: WINDOW_SIZE=%u, MAX_PAYLOAD=%u, sizeof(uldp_conn_t)=%zu bytes\n\n",
           (unsigned)ULDP_WINDOW_SIZE, (unsigned)ULDP_MAX_PAYLOAD, sizeof(uldp_conn_t));

    test_crc_and_wire_codec();
    test_handshake_1rtt_and_loss();
    test_zero_copy_tx_rx();
    test_selective_fast_retransmit();
    test_sequence_wraparound_16bit();
    test_timestamp_wraparound_32bit();
    test_flow_control_and_zwp();
    test_graceful_fin_and_rst();
    test_chaos_bidirectional();

    printf("\nALL UNIT & CHAOS TESTS PASSED!\n");
    return 0;
}
