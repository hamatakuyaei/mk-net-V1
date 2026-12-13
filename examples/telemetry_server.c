/**
 * @file telemetry_server.c
 * @brief Example UDP robotics/IoT telemetry server using ULDP.
 *
 * Usage: ./telemetry_server [port]
 */

#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "uldp.h"
#include "uldp_udp.h"

static volatile sig_atomic_t g_running = 1;

static void on_sigint(int sig) {
    (void)sig;
    g_running = 0;
}

typedef struct {
    uint32_t seq_no;
    uint32_t timestamp_us;
    int32_t  accel_mg[3];
    int32_t  gyro_mdps[3];
} telemetry_frame_t;

int main(int argc, char **argv) {
    uint16_t port = (argc > 1) ? (uint16_t)atoi(argv[1]) : 9000u;
    signal(SIGINT, on_sigint);

    uldp_udp_t udp;
    if (uldp_udp_open_bind(&udp, "0.0.0.0", port) < 0) {
        fprintf(stderr, "Failed to bind UDP port %u\n", port);
        return 1;
    }

    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);
    cfg.allow_reconnect = true;

    uldp_conn_t conn;
    uldp_init(&conn, &cfg, uldp_udp_send_cb, &udp);
    uldp_listen(&conn, 100u);

    printf("[Server] ULDP telemetry server listening on UDP :%u (conn RAM = %zu bytes)\n",
           port, sizeof(conn));

    uint32_t count = 0u;
    while (g_running) {
        uldp_err_t err = uldp_udp_step(&udp, &conn, 5000u);
        if (err == ULDP_ERR_TIMEOUT) {
            printf("[Server] Peer timed out, returning to LISTEN.\n");
            uldp_listen(&conn, 100u);
            continue;
        }

        uint16_t len = 0u;
        const uint8_t *rx = NULL;
        while ((rx = uldp_rx_peek(&conn, &len, NULL)) != NULL) {
            if (len == sizeof(telemetry_frame_t)) {
                telemetry_frame_t tf;
                memcpy(&tf, rx, sizeof(tf));
                count++;
                if ((count % 100u) == 0u || count == 1u) {
                    printf("[Server] RX #%u: ts=%u us, accel=(%d,%d,%d) mg, srtt=%u us\n",
                           tf.seq_no, tf.timestamp_us,
                           tf.accel_mg[0], tf.accel_mg[1], tf.accel_mg[2],
                           uldp_get_rtt_us(&conn));
                }
            }
            uldp_rx_consume(&conn);
        }

        if (uldp_get_state(&conn) == ULDP_STATE_CLOSE_WAIT) {
            printf("[Server] Client closed cleanly after %u frames.\n", count);
            uldp_close(&conn, uldp_now_us());
            break;
        }
    }

    uldp_udp_close(&udp);
    return 0;
}
