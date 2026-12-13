/**
 * @file uldp_udp.c
 * @brief POSIX/Linux non-blocking UDP transport adapter for ULDP.
 */

#define _POSIX_C_SOURCE 200809L

#include "uldp_udp.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/ip.h>
#include <poll.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

uint32_t uldp_now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    uint64_t us = (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)ts.tv_nsec / 1000ull;
    return (uint32_t)us;
}

static int uldp_udp_configure_socket(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        return -1;
    }

    int reuse = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));

    /* Request low-delay IP TOS / DSCP for Wi-Fi WMM and router prioritization */
    int tos = IPTOS_LOWDELAY;
    (void)setsockopt(fd, IPPROTO_IP, IP_TOS, &tos, sizeof(tos));

    return 0;
}

int uldp_udp_open_bind(uldp_udp_t *udp, const char *bind_ip, uint16_t port) {
    if (!udp) {
        return -1;
    }
    memset(udp, 0, sizeof(*udp));
    udp->fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (udp->fd < 0) {
        return -1;
    }

    if (uldp_udp_configure_socket(udp->fd) < 0) {
        close(udp->fd);
        udp->fd = -1;
        return -1;
    }

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port   = htons(port);
    if (bind_ip && bind_ip[0] != '\0') {
        if (inet_pton(AF_INET, bind_ip, &addr.sin_addr) != 1) {
            close(udp->fd);
            udp->fd = -1;
            return -1;
        }
    } else {
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
    }

    if (bind(udp->fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(udp->fd);
        udp->fd = -1;
        return -1;
    }

    return 0;
}

int uldp_udp_open_client(uldp_udp_t *udp, const char *remote_ip, uint16_t remote_port) {
    if (!udp || !remote_ip) {
        return -1;
    }
    if (uldp_udp_open_bind(udp, NULL, 0u) < 0) {
        return -1;
    }
    if (uldp_udp_set_peer(udp, remote_ip, remote_port, true) < 0) {
        uldp_udp_close(udp);
        return -1;
    }
    return 0;
}

int uldp_udp_set_peer(uldp_udp_t *udp, const char *remote_ip, uint16_t remote_port,
                      bool lock_peer) {
    if (!udp || !remote_ip) {
        return -1;
    }
    memset(&udp->peer_addr, 0, sizeof(udp->peer_addr));
    udp->peer_addr.sin_family = AF_INET;
    udp->peer_addr.sin_port   = htons(remote_port);
    if (inet_pton(AF_INET, remote_ip, &udp->peer_addr.sin_addr) != 1) {
        return -1;
    }
    udp->has_peer    = true;
    udp->peer_locked = lock_peer;
    return 0;
}

uint16_t uldp_udp_local_port(const uldp_udp_t *udp) {
    if (!udp || udp->fd < 0) {
        return 0u;
    }
    struct sockaddr_in addr;
    socklen_t len = sizeof(addr);
    if (getsockname(udp->fd, (struct sockaddr *)&addr, &len) < 0) {
        return 0u;
    }
    return ntohs(addr.sin_port);
}

void uldp_udp_close(uldp_udp_t *udp) {
    if (udp && udp->fd >= 0) {
        close(udp->fd);
        udp->fd = -1;
    }
}

int uldp_udp_send_cb(void *user_ctx, const uint8_t *data, size_t len) {
    uldp_udp_t *udp = (uldp_udp_t *)user_ctx;
    if (!udp || udp->fd < 0 || !udp->has_peer) {
        return -1;
    }

    ssize_t n = sendto(udp->fd, data, len, 0,
                       (const struct sockaddr *)&udp->peer_addr,
                       sizeof(udp->peer_addr));
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            /* Treat transient kernel TX queue drop like network packet loss;
               ULDP reliability layer will selectively retransmit. */
            return 0;
        }
        return -1;
    }
    return 0;
}

int uldp_udp_drain_rx(uldp_udp_t *udp, uldp_conn_t *conn, int max_packets, uint32_t now_us) {
    if (!udp || !conn || udp->fd < 0) {
        return -1;
    }

    int count = 0;
    while (max_packets <= 0 || count < max_packets) {
        struct sockaddr_in src;
        socklen_t src_len = sizeof(src);
        ssize_t n = recvfrom(udp->fd, udp->rx_scratch, sizeof(udp->rx_scratch), 0,
                             (struct sockaddr *)&src, &src_len);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
                break;
            }
            return -1;
        }

        if (udp->peer_locked && udp->has_peer) {
            if (src.sin_addr.s_addr != udp->peer_addr.sin_addr.s_addr ||
                src.sin_port != udp->peer_addr.sin_port) {
                continue;
            }
        } else {
            /* Learn/update peer address when listening or roaming */
            uldp_header_t peek_hdr;
            if (uldp_decode_frame(udp->rx_scratch, (size_t)n, &peek_hdr) == ULDP_OK) {
                if (!udp->has_peer || peek_hdr.type == ULDP_PKT_SYN) {
                    udp->peer_addr = src;
                    udp->has_peer  = true;
                }
            }
        }

        (void)uldp_input(conn, udp->rx_scratch, (size_t)n, now_us);
        count++;
    }

    return count;
}

uldp_err_t uldp_udp_step(uldp_udp_t *udp, uldp_conn_t *conn, uint32_t max_wait_us) {
    if (!udp || !conn || udp->fd < 0) {
        return ULDP_ERR_INVALID_ARG;
    }

    uint32_t now = uldp_now_us();
    uint32_t next_us = uldp_next_tick_us(conn, now);
    uint32_t wait_us = (next_us < max_wait_us) ? next_us : max_wait_us;

    struct pollfd pfd;
    pfd.fd      = udp->fd;
    pfd.events  = POLLIN;
    pfd.revents = 0;

    int timeout_ms = (wait_us == 0u) ? 0 : (int)((wait_us + 999u) / 1000u);
    int pr = poll(&pfd, 1, timeout_ms);

    now = uldp_now_us();
    if (pr > 0 && (pfd.revents & POLLIN)) {
        if (uldp_udp_drain_rx(udp, conn, 64, now) < 0) {
            return ULDP_ERR_IO;
        }
    }

    return uldp_tick(conn, now);
}
