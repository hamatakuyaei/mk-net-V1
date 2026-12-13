/**
 * @file esp_multi_server.c
 * @brief Multi-ESP Linux UDP server optimized for high-volume ESP -> Server uplinks.
 *
 * Build with asymmetric server profile (~17.5 KB RAM per connected ESP):
 *   -DULDP_TX_WINDOW_SIZE=4  -DULDP_TX_MAX_PAYLOAD=128
 *   -DULDP_RX_WINDOW_SIZE=16 -DULDP_RX_MAX_PAYLOAD=1024
 *
 * Features:
 *   - Handles up to MAX_ESP_CLIENTS devices simultaneously on a single UDP port
 *   - Zero dynamic allocation (fixed client slot table)
 *   - 4:1 ACK coalescing (uldp_config_server_uplink_rx) to cut Wi-Fi reverse airtime by 75%
 *   - Seamlessly handles ESP reboots / new Session IDs
 *   - Sends lightweight downlink control commands back to individual ESP devices
 *
 * Usage: ./esp_multi_server [port]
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
#include "uldp_udp.h"

#define MAX_ESP_CLIENTS 32

static volatile sig_atomic_t g_running = 1;

static void on_sigint(int sig) {
    (void)sig;
    g_running = 0;
}

typedef struct {
    bool               active;
    int                sock_fd;
    struct sockaddr_in addr;
    uldp_conn_t        conn;
    uint64_t           rx_bytes;
    uint32_t           rx_msgs;
    uint32_t           last_report_us;
    uint32_t           cmd_seq;
} esp_client_slot_t;

typedef struct {
    uint8_t  cmd_type;
    uint8_t  reserved;
    uint16_t param1;
    uint32_t param2;
} srv_cmd_pkt_t;

static esp_client_slot_t g_clients[MAX_ESP_CLIENTS];

static int multi_send_cb(void *ctx, const uint8_t *data, size_t len) {
    esp_client_slot_t *c = (esp_client_slot_t *)ctx;
    ssize_t n = sendto(c->sock_fd, data, len, 0,
                       (const struct sockaddr *)&c->addr, sizeof(c->addr));
    if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
        return -1;
    }
    return 0;
}

static bool addr_equal(const struct sockaddr_in *a, const struct sockaddr_in *b) {
    return a->sin_addr.s_addr == b->sin_addr.s_addr && a->sin_port == b->sin_port;
}

static esp_client_slot_t *find_or_alloc_client(int sock_fd, const struct sockaddr_in *src,
                                               const uldp_header_t *hdr) {
    /* 1. Match active client by IP:port (or same session_id if NAT/port stayed) */
    for (int i = 0; i < MAX_ESP_CLIENTS; i++) {
        if (g_clients[i].active && addr_equal(&g_clients[i].addr, src)) {
            return &g_clients[i];
        }
    }

    /* 2. Only allocate a new slot on incoming SYN */
    if (hdr->type != ULDP_PKT_SYN) {
        return NULL;
    }

    for (int i = 0; i < MAX_ESP_CLIENTS; i++) {
        if (!g_clients[i].active) {
            esp_client_slot_t *c = &g_clients[i];
            memset(c, 0, sizeof(*c));
            c->active         = true;
            c->sock_fd        = sock_fd;
            c->addr           = *src;
            c->last_report_us = uldp_now_us();

            uldp_config_t cfg;
            uldp_config_server_uplink_rx(&cfg);
            uldp_init(&c->conn, &cfg, multi_send_cb, c);
            uldp_listen(&c->conn, (uint16_t)(100u + (uint16_t)i * 17u));

            char ip_str[INET_ADDRSTRLEN];
            inet_ntop(AF_INET, &src->sin_addr, ip_str, sizeof(ip_str));
            printf("[Server] New ESP slot #%d from %s:%u (session=0x%04X)\n",
                   i, ip_str, ntohs(src->sin_port), hdr->session_id);
            return c;
        }
    }

    return NULL;
}

int main(int argc, char **argv) {
    uint16_t port = (argc > 1) ? (uint16_t)atoi(argv[1]) : 9000u;
    signal(SIGINT, on_sigint);

    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) {
        perror("socket");
        return 1;
    }

    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);

    int reuse = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
    int tos = IPTOS_LOWDELAY;
    setsockopt(fd, IPPROTO_IP, IP_TOS, &tos, sizeof(tos));

    /* Larger kernel RX buffer absorbs bursty multi-ESP Wi-Fi uplinks cleanly */
    int rcvbuf = 2 * 1024 * 1024;
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvbuf, sizeof(rcvbuf));

    struct sockaddr_in bind_addr;
    memset(&bind_addr, 0, sizeof(bind_addr));
    bind_addr.sin_family      = AF_INET;
    bind_addr.sin_port        = htons(port);
    bind_addr.sin_addr.s_addr = htonl(INADDR_ANY);

    if (bind(fd, (struct sockaddr *)&bind_addr, sizeof(bind_addr)) < 0) {
        perror("bind");
        close(fd);
        return 1;
    }

    printf("[Server] ULDP Multi-ESP Server listening on UDP :%u\n", port);
    printf("[Server] Profile: TX=%ux%uB (cmd downlink), RX=%ux%uB (ESP uplink), RAM/ESP=%zu B\n",
           (unsigned)ULDP_TX_WINDOW_SIZE, (unsigned)ULDP_TX_MAX_PAYLOAD,
           (unsigned)ULDP_RX_WINDOW_SIZE, (unsigned)ULDP_RX_MAX_PAYLOAD,
           sizeof(uldp_conn_t));

    uint8_t rx_buf[ULDP_RX_MAX_FRAME];

    while (g_running) {
        uint32_t now = uldp_now_us();

        /* Compute earliest next timer across all active ESPs */
        uint32_t wait_us = 10000u;
        for (int i = 0; i < MAX_ESP_CLIENTS; i++) {
            if (g_clients[i].active) {
                uint32_t nt = uldp_next_tick_us(&g_clients[i].conn, now);
                if (nt < wait_us) wait_us = nt;
            }
        }

        struct pollfd pfd;
        pfd.fd      = fd;
        pfd.events  = POLLIN;
        pfd.revents = 0;
        int timeout_ms = (wait_us == 0u) ? 0 : (int)((wait_us + 999u) / 1000u);
        int pr = poll(&pfd, 1, timeout_ms);

        now = uldp_now_us();

        /* 1. Drain all incoming UDP frames and demux to owning ESP slot */
        if (pr > 0 && (pfd.revents & POLLIN)) {
            for (int k = 0; k < 256; k++) {
                struct sockaddr_in src;
                socklen_t srclen = sizeof(src);
                ssize_t n = recvfrom(fd, rx_buf, sizeof(rx_buf), 0,
                                     (struct sockaddr *)&src, &srclen);
                if (n < 0) {
                    break;
                }

                uldp_header_t hdr;
                if (uldp_decode_frame(rx_buf, (size_t)n, &hdr) != ULDP_OK) {
                    continue;
                }

                esp_client_slot_t *c = find_or_alloc_client(fd, &src, &hdr);
                if (!c) {
                    continue;
                }

                (void)uldp_input(&c->conn, rx_buf, (size_t)n, now);

                /* Drain in-order uplink messages zero-copy */
                uint16_t mlen = 0u;
                const uint8_t *mp = NULL;
                while ((mp = uldp_rx_peek(&c->conn, &mlen, NULL)) != NULL) {
                    (void)mp;
                    c->rx_msgs++;
                    c->rx_bytes += mlen;
                    uldp_rx_consume(&c->conn);
                }
            }
        }

        /* 2. Advance timers, print 1-second stats, send occasional downlink cmds */
        for (int i = 0; i < MAX_ESP_CLIENTS; i++) {
            if (!g_clients[i].active) continue;
            esp_client_slot_t *c = &g_clients[i];

            uldp_err_t err = uldp_tick(&c->conn, now);
            if (err == ULDP_ERR_TIMEOUT || uldp_get_state(&c->conn) == ULDP_STATE_CLOSED) {
                printf("[Server] ESP slot #%d disconnected/timed out (total %u msgs)\n",
                       i, c->rx_msgs);
                c->active = false;
                continue;
            }

            if (uldp_get_state(&c->conn) == ULDP_STATE_CLOSE_WAIT) {
                uldp_close(&c->conn, now);
                continue;
            }

            if ((uint32_t)(now - c->last_report_us) >= 1000000u &&
                uldp_get_state(&c->conn) == ULDP_STATE_ESTABLISHED) {
                uldp_stats_t st;
                uldp_get_stats(&c->conn, &st);
                printf("[Server] ESP #%d: rx=%u msgs (%.1f KB) | srtt=%u us | acks=%u | ooo=%u | max_tx=%u B\n",
                       i, c->rx_msgs, (double)c->rx_bytes / 1024.0,
                       uldp_get_rtt_us(&c->conn), st.tx_acks, st.rx_out_of_order,
                       uldp_get_max_payload(&c->conn));
                c->last_report_us = now;

                /* Example: send a lightweight 8-byte downlink command every 5 reports */
                c->cmd_seq++;
                if ((c->cmd_seq % 5u) == 0u && uldp_tx_available(&c->conn) > 0u) {
                    srv_cmd_pkt_t cmd = { 1u, 0u, 0u, 2000u };
                    (void)uldp_send(&c->conn, (const uint8_t *)&cmd, sizeof(cmd),
                                    ULDP_FLAG_FAST, now);
                }
            }
        }
    }

    close(fd);
    return 0;
}
