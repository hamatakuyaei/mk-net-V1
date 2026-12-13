/**
 * @file esp32_accel_server.c
 * @brief Real-time Linux UDP receiver for 100 Hz ESP32 3-axis accelerometer + extra binary data.
 *
 * Compiled with asymmetric 100 Hz server profile (~5.2 KB RAM per ESP32):
 *   -DULDP_TX_WINDOW_SIZE=4  -DULDP_TX_MAX_PAYLOAD=64
 *   -DULDP_RX_WINDOW_SIZE=16 -DULDP_RX_MAX_PAYLOAD=256
 *
 * Usage:
 *   ./esp32_accel_server [port] [--csv output.csv]
 */

#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/ip.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "uldp.h"
#include "uldp_accel_pkt.h"
#include "uldp_udp.h"

#define MAX_ESP32_NODES 32

static volatile sig_atomic_t g_running = 1;

static void on_sigint(int sig) {
    (void)sig;
    g_running = 0;
}

typedef struct {
    bool               active;
    int                fd;
    struct sockaddr_in addr;
    uldp_conn_t        conn;
    uint32_t           rx_count;
    uint32_t           last_log_us;
} node_slot_t;

static node_slot_t g_nodes[MAX_ESP32_NODES];

static int node_send_cb(void *ctx, const uint8_t *data, size_t len) {
    node_slot_t *n = (node_slot_t *)ctx;
    ssize_t rc = sendto(n->fd, data, len, 0,
                        (const struct sockaddr *)&n->addr, sizeof(n->addr));
    if (rc < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
        return -1;
    }
    return 0;
}

static node_slot_t *find_or_alloc_node(int fd, const struct sockaddr_in *src,
                                       const uldp_header_t *hdr) {
    for (int i = 0; i < MAX_ESP32_NODES; i++) {
        if (g_nodes[i].active &&
            g_nodes[i].addr.sin_addr.s_addr == src->sin_addr.s_addr &&
            g_nodes[i].addr.sin_port == src->sin_port) {
            return &g_nodes[i];
        }
    }
    if (hdr->type != ULDP_PKT_SYN) {
        return NULL;
    }
    for (int i = 0; i < MAX_ESP32_NODES; i++) {
        if (!g_nodes[i].active) {
            node_slot_t *n = &g_nodes[i];
            memset(n, 0, sizeof(*n));
            n->active      = true;
            n->fd          = fd;
            n->addr        = *src;
            n->last_log_us = uldp_now_us();

            uldp_config_t cfg;
            uldp_config_server_100hz(&cfg);
            uldp_init(&n->conn, &cfg, node_send_cb, n);
            uldp_listen(&n->conn, (uint16_t)(100u + (uint16_t)i * 31u));

            char ip[INET_ADDRSTRLEN];
            inet_ntop(AF_INET, &src->sin_addr, ip, sizeof(ip));
            printf("[Server] ESP32 #%d connected from %s:%u (session=0x%04X)\n",
                   i, ip, ntohs(src->sin_port), hdr->session_id);
            return n;
        }
    }
    return NULL;
}

int main(int argc, char **argv) {
    uint16_t    port     = 9000u;
    const char *csv_path = NULL;
    FILE       *csv_fp   = NULL;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--csv") == 0 && i + 1 < argc) {
            csv_path = argv[++i];
        } else {
            port = (uint16_t)atoi(argv[i]);
        }
    }

    if (csv_path) {
        csv_fp = fopen(csv_path, "w");
        if (!csv_fp) {
            perror("fopen csv");
            return 1;
        }
        fprintf(csv_fp, "node,seq_no,esp_ts_us,srv_ts_us,ax_mg,ay_mg,az_mg,vbat_mv,status,extra_len\n");
    }

    signal(SIGINT, on_sigint);

    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) {
        perror("socket");
        if (csv_fp) fclose(csv_fp);
        return 1;
    }

    int fl = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, fl | O_NONBLOCK);
    int reuse = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
    int tos = IPTOS_LOWDELAY;
    setsockopt(fd, IPPROTO_IP, IP_TOS, &tos, sizeof(tos));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family      = AF_INET;
    addr.sin_port        = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        close(fd);
        if (csv_fp) fclose(csv_fp);
        return 1;
    }

    printf("[Server] ULDP ESP32 100 Hz Accel Server listening on UDP :%u\n", port);
    printf("[Server] Profile: TX=%ux%uB, RX=%ux%uB, RAM/ESP32=%zu B (%.2f KB)\n",
           (unsigned)ULDP_TX_WINDOW_SIZE, (unsigned)ULDP_TX_MAX_PAYLOAD,
           (unsigned)ULDP_RX_WINDOW_SIZE, (unsigned)ULDP_RX_MAX_PAYLOAD,
           sizeof(uldp_conn_t), (double)sizeof(uldp_conn_t) / 1024.0);

    uint8_t rx_buf[ULDP_RX_MAX_FRAME];

    while (g_running) {
        uint32_t now = uldp_now_us();
        uint32_t wait_us = 10000u;
        for (int i = 0; i < MAX_ESP32_NODES; i++) {
            if (g_nodes[i].active) {
                uint32_t nt = uldp_next_tick_us(&g_nodes[i].conn, now);
                if (nt < wait_us) wait_us = nt;
            }
        }

        struct pollfd pfd = { fd, POLLIN, 0 };
        int timeout_ms = (wait_us == 0u) ? 0 : (int)((wait_us + 999u) / 1000u);
        int pr = poll(&pfd, 1, timeout_ms);
        now = uldp_now_us();

        if (pr > 0 && (pfd.revents & POLLIN)) {
            for (int k = 0; k < 128; k++) {
                struct sockaddr_in src;
                socklen_t srclen = sizeof(src);
                ssize_t n = recvfrom(fd, rx_buf, sizeof(rx_buf), 0,
                                     (struct sockaddr *)&src, &srclen);
                if (n < 0) break;

                uldp_header_t hdr;
                if (uldp_decode_frame(rx_buf, (size_t)n, &hdr) != ULDP_OK) {
                    continue;
                }

                node_slot_t *node = find_or_alloc_node(fd, &src, &hdr);
                if (!node) continue;

                (void)uldp_input(&node->conn, rx_buf, (size_t)n, now);

                uint16_t plen = 0u;
                const uint8_t *payload = NULL;
                while ((payload = uldp_rx_peek(&node->conn, &plen, NULL)) != NULL) {
                    uldp_accel_hdr_t ah;
                    const uint8_t *extra = NULL;
                    if (uldp_accel_decode(payload, plen, &ah, &extra)) {
                        node->rx_count++;
                        if (csv_fp) {
                            fprintf(csv_fp, "%d,%u,%u,%u,%d,%d,%d,%u,0x%04X,%u\n",
                                    (int)(node - g_nodes), ah.seq_no, ah.esp_ts_us, now,
                                    ah.accel_mg[0], ah.accel_mg[1], ah.accel_mg[2],
                                    ah.vbat_mv, ah.status_flags, ah.extra_len);
                        }
                        if ((uint32_t)(now - node->last_log_us) >= 1000000u || node->rx_count == 1u) {
                            uldp_stats_t st;
                            uldp_get_stats(&node->conn, &st);
                            printf("[ESP32 #%d] seq=%u | accel=(%5d,%5d,%5d) mg | vbat=%umV | extra=%uB | srtt=%uus | ooo=%u\n",
                                   (int)(node - g_nodes), ah.seq_no,
                                   ah.accel_mg[0], ah.accel_mg[1], ah.accel_mg[2],
                                   ah.vbat_mv, ah.extra_len,
                                   uldp_get_rtt_us(&node->conn), st.rx_out_of_order);
                            node->last_log_us = now;
                        }
                    }
                    uldp_rx_consume(&node->conn);
                }
            }
        }

        for (int i = 0; i < MAX_ESP32_NODES; i++) {
            if (!g_nodes[i].active) continue;
            uldp_err_t err = uldp_tick(&g_nodes[i].conn, now);
            if (err == ULDP_ERR_TIMEOUT || uldp_get_state(&g_nodes[i].conn) == ULDP_STATE_CLOSED) {
                printf("[Server] ESP32 #%d disconnected (total %u samples)\n", i, g_nodes[i].rx_count);
                g_nodes[i].active = false;
            } else if (uldp_get_state(&g_nodes[i].conn) == ULDP_STATE_CLOSE_WAIT) {
                uldp_close(&g_nodes[i].conn, now);
            }
        }
    }

    if (csv_fp) fclose(csv_fp);
    close(fd);
    return 0;
}
