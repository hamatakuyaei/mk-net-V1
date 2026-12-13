/**
 * @file esp_uplink_client.c
 * @brief ESP-IDF high-volume uplink (ESP -> Server) + lightweight command downlink example.
 *
 * Key ESP32 ultra-low-latency practices demonstrated here:
 *   1. esp_wifi_set_ps(WIFI_PS_NONE) to disable 802.11 modem sleep (removes 100-300 ms spikes)
 *   2. Static uldp_conn_t allocation (~17.5 KB RAM, zero malloc)
 *   3. Asymmetric buffers: TX=16x1024B (uplink), RX=4x128B (server commands)
 *   4. Zero-copy TX (uldp_tx_alloc/commit) with 4:1 ACK coalescing mid-burst
 *   5. Automatic reconnect on link timeout
 */

#include <stdint.h>
#include <string.h>

#include "esp_log.h"
#include "esp_random.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "uldp.h"
#include "uldp_esp.h"

#define TAG          "ULDP_ESP"
#define SERVER_IP    "192.168.1.100"
#define SERVER_PORT  9000u

/* Static allocation: zero heap fragmentation, deterministic RAM */
static uldp_esp_udp_t g_esp_udp;
static uldp_conn_t    g_conn;

/* Example uplink sensor burst payload (512 bytes) */
typedef struct {
    uint32_t frame_id;
    uint32_t esp_ts_us;
    uint16_t sample_count;
    uint16_t flags;
    int16_t  samples[250]; /* 500 bytes of sensor / ADC / IMU / audio data */
} __attribute__((packed)) esp_uplink_pkt_t;

/* Example lightweight downlink control command from server */
typedef struct {
    uint8_t  cmd_type;      /* 1 = set_interval_us, 2 = set_gpio */
    uint8_t  reserved;
    uint16_t param1;
    uint32_t param2;
} __attribute__((packed)) srv_cmd_pkt_t;

void uldp_esp_uplink_task(void *arg) {
    (void)arg;

    /* CRITICAL: Disable Wi-Fi power-save to eliminate beacon-interval latency jitter */
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    ESP_LOGI(TAG, "ULDP ESP client starting (conn RAM=%u B, TX=%ux%uB, RX=%ux%uB)",
             (unsigned)sizeof(g_conn),
             (unsigned)ULDP_TX_WINDOW_SIZE, (unsigned)ULDP_TX_MAX_PAYLOAD,
             (unsigned)ULDP_RX_WINDOW_SIZE, (unsigned)ULDP_RX_MAX_PAYLOAD);

    if (uldp_esp_open(&g_esp_udp, SERVER_IP, SERVER_PORT) != 0) {
        ESP_LOGE(TAG, "Failed to open lwIP UDP socket");
        vTaskDelete(NULL);
        return;
    }

    uldp_config_t cfg;
    uldp_config_esp_uplink(&cfg);

    uint32_t send_interval_us = 2000u; /* 500 Hz x 512 B ~= 256 KB/s (~2 Mbps) */
    uint32_t frame_id = 0u;

    for (;;) {
        uint16_t session_id = (uint16_t)(esp_random() & 0xFFFFu);
        if (session_id == 0u) session_id = 1u;
        uint16_t iss = (uint16_t)(esp_random() & 0xFFFFu);

        uldp_init(&g_conn, &cfg, uldp_esp_send_cb, &g_esp_udp);
        uldp_connect(&g_conn, session_id, iss, uldp_esp_now_us());
        ESP_LOGI(TAG, "Connecting to %s:%u (session=0x%04X)...", SERVER_IP, SERVER_PORT, session_id);

        while (uldp_get_state(&g_conn) == ULDP_STATE_SYN_SENT) {
            if (uldp_esp_step(&g_esp_udp, &g_conn, 5000u) == ULDP_ERR_TIMEOUT) {
                ESP_LOGW(TAG, "Handshake timeout, retrying...");
                vTaskDelay(pdMS_TO_TICKS(500));
                break;
            }
        }

        if (uldp_get_state(&g_conn) != ULDP_STATE_ESTABLISHED) {
            continue;
        }

        ESP_LOGI(TAG, "Connected! negotiated max_payload=%u B, srtt=%u us",
                 uldp_get_max_payload(&g_conn), uldp_get_rtt_us(&g_conn));

        uint32_t next_tx_us = uldp_esp_now_us();

        while (uldp_get_state(&g_conn) == ULDP_STATE_ESTABLISHED) {
            uint32_t now = uldp_esp_now_us();

            /* 1. High-volume ESP -> Server zero-copy uplink */
            if ((int32_t)(now - next_tx_us) >= 0 && uldp_tx_available(&g_conn) > 0u) {
                uint8_t *buf = uldp_tx_alloc(&g_conn, sizeof(esp_uplink_pkt_t), NULL);
                if (buf) {
                    esp_uplink_pkt_t *pkt = (esp_uplink_pkt_t *)buf;
                    pkt->frame_id     = ++frame_id;
                    pkt->esp_ts_us    = now;
                    pkt->sample_count = 250u;
                    pkt->flags        = 0u;
                    for (int i = 0; i < 250; i++) {
                        pkt->samples[i] = (int16_t)((frame_id + (uint32_t)i) & 0x0FFFu);
                    }

                    /* Use ULDP_FLAG_NONE for 4:1 ACK coalescing on Wi-Fi;
                       set ULDP_FLAG_FAST on urgent events for 0-delay ACK. */
                    uint8_t flags = ((frame_id & 0x0Fu) == 0u) ? ULDP_FLAG_FAST : ULDP_FLAG_NONE;
                    (void)uldp_tx_commit(&g_conn, sizeof(esp_uplink_pkt_t), flags, now);
                    next_tx_us = now + send_interval_us;
                }
            }

            /* 2. Drive UDP RX & protocol timers (yields cleanly to FreeRTOS) */
            uldp_err_t err = uldp_esp_step(&g_esp_udp, &g_conn, 1000u);
            if (err == ULDP_ERR_TIMEOUT) {
                ESP_LOGW(TAG, "Server link timed out, reconnecting...");
                break;
            }

            /* 3. Process lightweight Server -> ESP control commands (zero-copy RX) */
            uint16_t rx_len = 0u;
            const uint8_t *rx_buf = NULL;
            while ((rx_buf = uldp_rx_peek(&g_conn, &rx_len, NULL)) != NULL) {
                if (rx_len == sizeof(srv_cmd_pkt_t)) {
                    srv_cmd_pkt_t cmd;
                    memcpy(&cmd, rx_buf, sizeof(cmd));
                    if (cmd.cmd_type == 1u && cmd.param2 >= 500u && cmd.param2 <= 1000000u) {
                        send_interval_us = cmd.param2;
                        ESP_LOGI(TAG, "Server cmd: updated uplink interval to %u us",
                                 (unsigned)send_interval_us);
                    }
                }
                uldp_rx_consume(&g_conn);
            }
        }
    }
}
