/**
 * @file test_esp32_100hz.c
 * @brief Verification & Wi-Fi latency benchmark specifically for ESP32 (original)
 *        100 Hz 3-axis accelerometer + extra binary payload.
 *
 * Compiled with ESP32 100 Hz profile:
 *   -DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=256
 *   -DULDP_RX_WINDOW_SIZE=4  -DULDP_RX_MAX_PAYLOAD=64
 *   -DULDP_CRC_TINY_TABLE
 */

#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "uldp.h"
#include "uldp_accel_pkt.h"

#define SIM_Q 128

typedef struct {
    uint8_t  data[ULDP_MAX_FRAME_SIZE];
    size_t   len;
    uint32_t deliver_us;
    int      dst;
    bool     used;
} pkt_t;

typedef struct {
    pkt_t    q[SIM_Q];
    uint32_t now_us;
    uint32_t one_way_us;
    uint32_t jitter_us;
    uint32_t loss_pct;
    uint32_t rng;
} wifi_sim_t;

typedef struct {
    wifi_sim_t *sim;
    int         src;
} ep_t;

static uint32_t xrand(wifi_sim_t *s) {
    uint32_t x = s->rng;
    x ^= x << 13; x ^= x >> 17; x ^= x << 5;
    s->rng = x;
    return x;
}

static int wifi_send_cb(void *ctx, const uint8_t *data, size_t len) {
    ep_t *ep = (ep_t *)ctx;
    wifi_sim_t *s = ep->sim;
    if (s->loss_pct > 0u && (xrand(s) % 100u) < s->loss_pct) {
        return 0;
    }
    uint32_t delay = s->one_way_us + (s->jitter_us ? (xrand(s) % (s->jitter_us + 1u)) : 0u);
    for (int i = 0; i < SIM_Q; i++) {
        if (!s->q[i].used) {
            memcpy(s->q[i].data, data, len);
            s->q[i].len        = len;
            s->q[i].deliver_us = s->now_us + delay;
            s->q[i].dst        = 1 - ep->src;
            s->q[i].used       = true;
            return 0;
        }
    }
    return 0;
}

static int cmp_u32(const void *a, const void *b) {
    uint32_t va = *(const uint32_t *)a;
    uint32_t vb = *(const uint32_t *)b;
    return (va > vb) - (va < vb);
}

static void run_100hz_wifi_sim(const char *label, uint32_t loss_pct,
                               uint8_t fast_retx_thresh, uint32_t min_rto_us) {
    const uint32_t N = 500u; /* 5 seconds of 100 Hz streaming */
    uint32_t *lat = (uint32_t *)malloc(N * sizeof(uint32_t));
    uint32_t *tx_ts = (uint32_t *)malloc(N * sizeof(uint32_t));
    assert(lat && tx_ts);

    wifi_sim_t sim;
    memset(&sim, 0, sizeof(sim));
    sim.one_way_us = 1500u; /* 3 ms Wi-Fi RTT */
    sim.jitter_us  = 1500u; /* +/- 1.5 ms Wi-Fi jitter */
    sim.loss_pct   = loss_pct;
    sim.rng        = 0xE5321000u;

    ep_t ep_esp = { &sim, 0 };
    ep_t ep_srv = { &sim, 1 };

    uldp_config_t cfg_esp, cfg_srv;
    uldp_config_esp32_100hz(&cfg_esp);
    uldp_config_server_100hz(&cfg_srv);
    cfg_esp.fast_retx_thresh = fast_retx_thresh;
    cfg_esp.min_rto_us       = min_rto_us;
    cfg_esp.initial_rto_us   = min_rto_us;

    uldp_conn_t esp, srv;
    assert(uldp_init(&esp, &cfg_esp, wifi_send_cb, &ep_esp) == ULDP_OK);
    assert(uldp_init(&srv, &cfg_srv, wifi_send_cb, &ep_srv) == ULDP_OK);
    assert(uldp_open_static(&esp, 0x3210u, 0u) == ULDP_OK);
    assert(uldp_open_static(&srv, 0x3210u, 0u) == ULDP_OK);

    uint32_t sent = 0u, recvd = 0u;
    uint32_t next_sample_us = 0u;

    while (recvd < N) {
        if (sent < N && sim.now_us >= next_sample_us && uldp_tx_available(&esp) > 0u) {
            uint16_t cap = 0u;
            uint8_t *slot = uldp_tx_alloc(&esp, 64u, &cap);
            assert(slot != NULL);

            uldp_accel_hdr_t ah;
            ah.seq_no       = sent + 1u;
            ah.esp_ts_us    = sim.now_us;
            ah.accel_mg[0]  = (int16_t)(sent % 100u);
            ah.accel_mg[1]  = (int16_t)(-(int32_t)(sent % 50u));
            ah.accel_mg[2]  = 981;
            ah.vbat_mv      = 3850u;
            ah.status_flags = 0x0001u;
            uint8_t extra[12];
            for (int k = 0; k < 12; k++) extra[k] = (uint8_t)(sent + (uint32_t)k);
            ah.extra_len = sizeof(extra);

            uint16_t enc = uldp_accel_encode(slot, cap, &ah, extra);
            assert(enc == ULDP_ACCEL_HDR_SIZE + sizeof(extra)); /* 32 B payload -> 48 B UDP */
            assert(uldp_tx_commit(&esp, enc, ULDP_FLAG_FAST, sim.now_us) == ULDP_OK);

            tx_ts[sent] = sim.now_us;
            sent++;
            next_sample_us += 10000u; /* Exact 100 Hz (10 ms) */
        }

        sim.now_us += 250u;
        for (int i = 0; i < SIM_Q; i++) {
            if (sim.q[i].used && (int32_t)(sim.now_us - sim.q[i].deliver_us) >= 0) {
                pkt_t p = sim.q[i];
                sim.q[i].used = false;
                (void)uldp_input(p.dst == 0 ? &esp : &srv, p.data, p.len, sim.now_us);
            }
        }
        (void)uldp_tick(&esp, sim.now_us);
        (void)uldp_tick(&srv, sim.now_us);

        uint16_t rlen = 0u;
        const uint8_t *rp = NULL;
        while ((rp = uldp_rx_peek(&srv, &rlen, NULL)) != NULL) {
            uldp_accel_hdr_t ah;
            const uint8_t *extra = NULL;
            assert(uldp_accel_decode(rp, rlen, &ah, &extra));
            assert(ah.seq_no == recvd + 1u);
            assert(ah.accel_mg[2] == 981);
            assert(ah.extra_len == 12u && extra != NULL);
            assert(extra[0] == (uint8_t)recvd);
            lat[recvd] = sim.now_us - tx_ts[recvd];
            uldp_rx_consume(&srv);
            recvd++;
        }
    }

    qsort(lat, N, sizeof(uint32_t), cmp_u32);
    uldp_stats_t st;
    uldp_get_stats(&esp, &st);

    printf("  %-34s p50=%5.1fms | p95=%5.1fms | p99=%5.1fms | max=%5.1fms (fast=%u, rto=%u)\n",
           label,
           lat[N / 2u] / 1000.0,
           lat[(N * 95u) / 100u] / 1000.0,
           lat[(N * 99u) / 100u] / 1000.0,
           lat[N - 1u] / 1000.0,
           st.tx_fast_retx, st.tx_rto_retx);

    free(lat);
    free(tx_ts);
}

int main(void) {
    printf("=== ESP32 (Original) 100 Hz 3-Axis Accel + Extra Binary Test ===\n");
    printf("Profile: TX=%ux%uB, RX=%ux%uB, sizeof(uldp_conn_t)=%zu B (%.2f KB RAM!)\n",
           (unsigned)ULDP_TX_WINDOW_SIZE, (unsigned)ULDP_TX_MAX_PAYLOAD,
           (unsigned)ULDP_RX_WINDOW_SIZE, (unsigned)ULDP_RX_MAX_PAYLOAD,
           sizeof(uldp_conn_t), (double)sizeof(uldp_conn_t) / 1024.0);
    printf("Packet size: 16B ULDP hdr + 20B accel hdr + 12B extra = 48B/frame (4.8 KB/s @ 100Hz)\n\n");

    /* Unit check for command codec */
    uint8_t cbuf[16];
    uldp_cmd_pkt_t cmd_in = { ULDP_CMD_SET_RATE_HZ, 0u, 100u, 0x12345678u };
    uldp_cmd_pkt_t cmd_out;
    assert(uldp_cmd_encode(cbuf, sizeof(cbuf), &cmd_in) == ULDP_CMD_PKT_SIZE);
    assert(uldp_cmd_decode(cbuf, ULDP_CMD_PKT_SIZE, &cmd_out));
    assert(cmd_out.cmd_type == cmd_in.cmd_type && cmd_out.param_u16 == 100u && cmd_out.param_u32 == 0x12345678u);

    /* Simulated 100 Hz Wi-Fi (3 ms RTT + 1.5 ms jitter) */
    printf("100 Hz Wi-Fi End-to-End One-Way Latency (3ms RTT + 1.5ms jitter, N=500):\n");
    run_100hz_wifi_sim("0% loss  (ULDP 100Hz preset):",   0u, 1u, 12000u);
    run_100hz_wifi_sim("3% loss  (ULDP 100Hz preset):",   3u, 1u, 12000u);
    run_100hz_wifi_sim("5% loss  (ULDP 100Hz preset):",   5u, 1u, 12000u);
    run_100hz_wifi_sim("5% loss  (RTO-only 200ms ref):",  5u, 255u, 200000u);

    printf("\nESP32 100 Hz TEST PASSED!\n");
    return 0;
}
