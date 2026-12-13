/**
 * @file uldp_udp.h
 * @brief POSIX/Linux non-blocking UDP transport adapter for ULDP.
 *
 * Keeps OS/socket dependencies completely separate from core uldp.c so
 * microcontrollers (lwIP, Wi-Fi SDK, bare-metal) only link uldp.c.
 */

#ifndef ULDP_UDP_H
#define ULDP_UDP_H

#include <netinet/in.h>
#include <stdbool.h>
#include <stdint.h>

#include "uldp.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    int                fd;
    struct sockaddr_in peer_addr;
    bool               has_peer;
    bool               peer_locked; /* If true, ignore datagrams from other sources */
    uint8_t            rx_scratch[ULDP_RX_MAX_FRAME];
} uldp_udp_t;

/** Monotonic microsecond timestamp (wraps cleanly in 32-bit unsigned arithmetic). */
uint32_t uldp_now_us(void);

/**
 * Open a non-blocking UDP socket bound to bind_ip:port (bind_ip NULL => INADDR_ANY).
 * Suitable for server/listener or symmetric peer.
 */
int uldp_udp_open_bind(uldp_udp_t *udp, const char *bind_ip, uint16_t port);

/**
 * Open a non-blocking UDP socket targeting remote_ip:remote_port.
 * Local port is ephemeral (0).
 */
int uldp_udp_open_client(uldp_udp_t *udp, const char *remote_ip, uint16_t remote_port);

/** Configure or update peer address manually (e.g., for static 0-RTT peers). */
int uldp_udp_set_peer(uldp_udp_t *udp, const char *remote_ip, uint16_t remote_port,
                      bool lock_peer);

/** Get local bound port (useful when bound to port 0). */
uint16_t uldp_udp_local_port(const uldp_udp_t *udp);

/** Close UDP socket. */
void uldp_udp_close(uldp_udp_t *udp);

/** uldp_send_fn callback to pass into uldp_init(conn, cfg, uldp_udp_send_cb, &udp). */
int uldp_udp_send_cb(void *user_ctx, const uint8_t *data, size_t len);

/**
 * Drain up to max_packets non-blocking UDP datagrams and feed into uldp_input().
 * Returns number of datagrams processed (>= 0), or -1 on fatal socket error.
 */
int uldp_udp_drain_rx(uldp_udp_t *udp, uldp_conn_t *conn, int max_packets, uint32_t now_us);

/**
 * Event-driven step: waits up to min(max_wait_us, uldp_next_tick_us()) for socket
 * readability via poll(), drains incoming packets, and advances protocol timers.
 */
uldp_err_t uldp_udp_step(uldp_udp_t *udp, uldp_conn_t *conn, uint32_t max_wait_us);

#ifdef __cplusplus
}
#endif

#endif /* ULDP_UDP_H */
