/**
 * @file uldp_esp.c
 * @brief ESP32 (ESP-IDF / Arduino-ESP32) lwIP non-blocking UDP adapter for ULDP.
 */

#include "uldp_esp.h"

#include <errno.h>
#include <fcntl.h>
#include <string.h>

#include "esp_timer.h"
#include "lwip/inet.h"
#include "lwip/ip.h"
#include "lwip/sockets.h"

uint32_t uldp_esp_now_us(void) {
    return (uint32_t)esp_timer_get_time();
}

int uldp_esp_open(uldp_esp_udp_t *esp, const char *server_ip, uint16_t server_port) {
    if (!esp || !server_ip) {
        return -1;
    }

    memset(esp, 0, sizeof(*esp));
    esp->fd = lwip_socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (esp->fd < 0) {
        return -1;
    }

    int flags = lwip_fcntl(esp->fd, F_GETFL, 0);
    if (flags < 0 || lwip_fcntl(esp->fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        lwip_close(esp->fd);
        esp->fd = -1;
        return -1;
    }

    /* Prioritize Wi-Fi WMM queue (AC_VI / low-delay) */
    int tos = IPTOS_LOWDELAY;
    (void)lwip_setsockopt(esp->fd, IPPROTO_IP, IP_TOS, &tos, sizeof(tos));

    memset(&esp->server_addr, 0, sizeof(esp->server_addr));
    esp->server_addr.sin_family = AF_INET;
    esp->server_addr.sin_port   = htons(server_port);
    if (inet_pton(AF_INET, server_ip, &esp->server_addr.sin_addr) != 1) {
        lwip_close(esp->fd);
        esp->fd = -1;
        return -1;
    }

    /* Connect UDP socket to server so lwIP filters stray packets and caches route */
    if (lwip_connect(esp->fd, (struct sockaddr *)&esp->server_addr,
                     sizeof(esp->server_addr)) < 0) {
        lwip_close(esp->fd);
        esp->fd = -1;
        return -1;
    }

    esp->has_server = true;
    return 0;
}

void uldp_esp_close(uldp_esp_udp_t *esp) {
    if (esp && esp->fd >= 0) {
        lwip_close(esp->fd);
        esp->fd = -1;
        esp->has_server = false;
    }
}

int uldp_esp_send_cb(void *user_ctx, const uint8_t *data, size_t len) {
    uldp_esp_udp_t *esp = (uldp_esp_udp_t *)user_ctx;
    if (!esp || esp->fd < 0 || !esp->has_server) {
        return -1;
    }

    ssize_t n = lwip_send(esp->fd, data, len, 0);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == ENOMEM) {
            /* Transient lwIP pbuf/TX-queue exhaustion: treat as drop, ULDP recovers */
            return 0;
        }
        return -1;
    }
    return 0;
}

int uldp_esp_drain_rx(uldp_esp_udp_t *esp, uldp_conn_t *conn, int max_packets, uint32_t now_us) {
    if (!esp || !conn || esp->fd < 0) {
        return -1;
    }

    int count = 0;
    while (max_packets <= 0 || count < max_packets) {
        ssize_t n = lwip_recv(esp->fd, esp->rx_scratch, sizeof(esp->rx_scratch), 0);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
                break;
            }
            return -1;
        }
        if (n > 0) {
            (void)uldp_input(conn, esp->rx_scratch, (size_t)n, now_us);
            count++;
        }
    }
    return count;
}

uldp_err_t uldp_esp_step(uldp_esp_udp_t *esp, uldp_conn_t *conn, uint32_t max_wait_us) {
    if (!esp || !conn || esp->fd < 0) {
        return ULDP_ERR_INVALID_ARG;
    }

    uint32_t now = uldp_esp_now_us();
    uint32_t next_us = uldp_next_tick_us(conn, now);
    uint32_t wait_us = (next_us < max_wait_us) ? next_us : max_wait_us;

    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(esp->fd, &rfds);

    struct timeval tv;
    tv.tv_sec  = (long)(wait_us / 1000000u);
    tv.tv_usec = (long)(wait_us % 1000000u);

    int r = lwip_select(esp->fd + 1, &rfds, NULL, NULL, &tv);
    now = uldp_esp_now_us();
    if (r > 0 && FD_ISSET(esp->fd, &rfds)) {
        if (uldp_esp_drain_rx(esp, conn, 16, now) < 0) {
            return ULDP_ERR_IO;
        }
    }

    return uldp_tick(conn, now);
}
