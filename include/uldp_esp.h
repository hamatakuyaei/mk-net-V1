/**
 * @file uldp_esp.h
 * @brief ESP32 (ESP-IDF / Arduino-ESP32) lwIP non-blocking UDP adapter for ULDP.
 *
 * Uses esp_timer_get_time() (1 us hardware monotonic clock) and lwIP BSD sockets.
 * Pair with esp_wifi_set_ps(WIFI_PS_NONE) (or WiFi.setSleep(false)) to eliminate
 * 100-300 ms 802.11 DTIM modem-sleep latency spikes.
 */

#ifndef ULDP_ESP_H
#define ULDP_ESP_H

#include <stdbool.h>
#include <stdint.h>

#include "lwip/sockets.h"
#include "uldp.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    int                fd;
    struct sockaddr_in server_addr;
    bool               has_server;
    uint8_t            rx_scratch[ULDP_RX_MAX_FRAME];
} uldp_esp_udp_t;

/** 1 us resolution monotonic hardware timestamp from esp_timer_get_time(). */
uint32_t uldp_esp_now_us(void);

/**
 * Open a non-blocking lwIP UDP socket targeting server_ip:server_port.
 * Sets IP_TOS = IPTOS_LOWDELAY for Wi-Fi WMM low-latency prioritization.
 * Returns 0 on success, -1 on error.
 */
int uldp_esp_open(uldp_esp_udp_t *esp, const char *server_ip, uint16_t server_port);

/** Close the lwIP UDP socket. */
void uldp_esp_close(uldp_esp_udp_t *esp);

/** uldp_send_fn callback for uldp_init(&conn, &cfg, uldp_esp_send_cb, &esp). */
int uldp_esp_send_cb(void *user_ctx, const uint8_t *data, size_t len);

/** Drain up to max_packets received UDP frames into uldp_input(). */
int uldp_esp_drain_rx(uldp_esp_udp_t *esp, uldp_conn_t *conn, int max_packets, uint32_t now_us);

/**
 * FreeRTOS-friendly event step: waits via lwIP select() for up to
 * min(max_wait_us, uldp_next_tick_us()), drains RX, and runs uldp_tick().
 */
uldp_err_t uldp_esp_step(uldp_esp_udp_t *esp, uldp_conn_t *conn, uint32_t max_wait_us);

#ifdef __cplusplus
}
#endif

#endif /* ULDP_ESP_H */
