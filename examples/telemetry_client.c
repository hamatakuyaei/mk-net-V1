/**
 * @file telemetry_client.c
 * @brief Example 1 kHz robotics/IoT UDP telemetry client using ULDP zero-copy TX.
 *
 * Usage: ./telemetry_client [host] [port] [num_frames]
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "uldp.h"
#include "uldp_udp.h"

typedef struct {
    uint32_t seq_no;
    uint32_t timestamp_us;
    int32_t  accel_mg[3];
    int32_t  gyro_mdps[3];
} telemetry_frame_t;

int main(int argc, char **argv) {
    const char *host = (argc > 1) ? argv[1] : "127.0.0.1";
    uint16_t port    = (argc > 2) ? (uint16_t)atoi(argv[2]) : 9000u;
    uint32_t total   = (argc > 3) ? (uint32_t)atoi(argv[3]) : 500u;

    uldp_udp_t udp;
    if (uldp_udp_open_client(&udp, host, port) < 0) {
        fprintf(stderr, "Failed to open UDP client to %s:%u\n", host, port);
        return 1;
    }

    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);

    uldp_conn_t conn;
    uldp_init(&conn, &cfg, uldp_udp_send_cb, &udp);
    uldp_connect(&conn, 0x2026u, 1u, uldp_now_us());

    printf("[Client] Connecting to %s:%u ...\n", host, port);
    while (uldp_get_state(&conn) != ULDP_STATE_ESTABLISHED) {
        uldp_err_t err = uldp_udp_step(&udp, &conn, 2000u);
        if (err == ULDP_ERR_TIMEOUT) {
            fprintf(stderr, "[Client] Handshake timed out.\n");
            uldp_udp_close(&udp);
            return 1;
        }
    }
    printf("[Client] Connected! (1-RTT SRTT = %u us)\n", uldp_get_rtt_us(&conn));

    uint32_t sent = 0u;
    uint32_t next_frame_us = uldp_now_us();

    while (sent < total || uldp_tx_in_flight(&conn) > 0u) {
        uint32_t now = uldp_now_us();

        if (sent < total && (int32_t)(now - next_frame_us) >= 0 && uldp_tx_available(&conn) > 0u) {
            /* Zero-copy TX: serialize directly into ULDP TX slot */
            uint8_t *slot_buf = uldp_tx_alloc(&conn, sizeof(telemetry_frame_t), NULL);
            if (slot_buf) {
                telemetry_frame_t tf;
                tf.seq_no       = sent + 1u;
                tf.timestamp_us = now;
                tf.accel_mg[0]  = 12;
                tf.accel_mg[1]  = -4;
                tf.accel_mg[2]  = 981;
                tf.gyro_mdps[0] = (int32_t)(sent % 50u);
                tf.gyro_mdps[1] = 0;
                tf.gyro_mdps[2] = -15;
                memcpy(slot_buf, &tf, sizeof(tf));

                uldp_tx_commit(&conn, sizeof(telemetry_frame_t), ULDP_FLAG_FAST, now);
                sent++;
                next_frame_us = now + 1000u; /* 1 kHz */
            }
        }

        uldp_udp_step(&udp, &conn, 500u);
    }

    uldp_stats_t st;
    uldp_get_stats(&conn, &st);
    printf("[Client] Delivered %u frames (tx_pkts=%u, fast_retx=%u, rto_retx=%u, srtt=%u us)\n",
           sent, st.tx_packets, st.tx_fast_retx, st.tx_rto_retx, uldp_get_rtt_us(&conn));

    uldp_close(&conn, uldp_now_us());
    for (int i = 0; i < 100 && uldp_get_state(&conn) != ULDP_STATE_CLOSED; i++) {
        uldp_udp_step(&udp, &conn, 2000u);
    }

    uldp_udp_close(&udp);
    return 0;
}
