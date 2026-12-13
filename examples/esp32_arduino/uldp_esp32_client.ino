/**
 * @file uldp_esp32_client.ino
 * @brief Arduino-ESP32 high-volume uplink (ESP -> Server) + control downlink sketch.
 *
 * Setup:
 *   Copy include/uldp_config.h, include/uldp.h, src/uldp_crc.h, src/uldp_wire.h,
 *   src/uldp.c, include/uldp_esp.h, src/uldp_esp.c into your Arduino sketch/library
 *   and define asymmetric ESP uplink macros before including uldp.h (or in platform.local.txt):
 *     -DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=1024
 *     -DULDP_RX_WINDOW_SIZE=4  -DULDP_RX_MAX_PAYLOAD=128
 *     -DULDP_CRC_TINY_TABLE
 */

#include <WiFi.h>

extern "C" {
#include "uldp.h"
#include "uldp_esp.h"
}

static const char *WIFI_SSID   = "YOUR_SSID";
static const char *WIFI_PASS   = "YOUR_PASSWORD";
static const char *SERVER_IP   = "192.168.1.100";
static const uint16_t SERVER_PORT = 9000;

static uldp_esp_udp_t g_udp;
static uldp_conn_t    g_conn;
static uint32_t       g_frame_id = 0;
static uint32_t       g_next_tx_us = 0;

void setup() {
    Serial.begin(115200);
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    while (WiFi.status() != WL_CONNECTED) {
        delay(200);
    }

    // CRITICAL: Disable Wi-Fi modem sleep for sub-10ms predictable latency
    WiFi.setSleep(false);

    Serial.printf("[ULDP] Wi-Fi connected: %s, conn RAM=%u B\n",
                  WiFi.localIP().toString().c_str(), (unsigned)sizeof(g_conn));

    uldp_esp_open(&g_udp, SERVER_IP, SERVER_PORT);

    uldp_config_t cfg;
    uldp_config_esp_uplink(&cfg);
    uldp_init(&g_conn, &cfg, uldp_esp_send_cb, &g_udp);

    uint16_t sid = (uint16_t)(esp_random() & 0xFFFFu);
    if (sid == 0) sid = 1;
    uldp_connect(&g_conn, sid, (uint16_t)esp_random(), uldp_esp_now_us());
}

void loop() {
    uint32_t now = uldp_esp_now_us();

    // Reconnect automatically if closed/timed out
    if (uldp_get_state(&g_conn) == ULDP_STATE_CLOSED) {
        uint16_t sid = (uint16_t)(esp_random() & 0xFFFFu);
        if (sid == 0) sid = 1;
        uldp_connect(&g_conn, sid, (uint16_t)esp_random(), now);
    }

    // High-rate ESP -> Server uplink (zero-copy TX)
    if (uldp_get_state(&g_conn) == ULDP_STATE_ESTABLISHED &&
        (int32_t)(now - g_next_tx_us) >= 0 &&
        uldp_tx_available(&g_conn) > 0) {
        uint8_t *slot = uldp_tx_alloc(&g_conn, 512, NULL);
        if (slot) {
            g_frame_id++;
            memcpy(slot, &g_frame_id, sizeof(g_frame_id));
            memcpy(slot + 4, &now, sizeof(now));
            // Fill remaining bytes with sensor/ADC data...
            uint8_t flags = ((g_frame_id & 0x0Fu) == 0) ? ULDP_FLAG_FAST : ULDP_FLAG_NONE;
            uldp_tx_commit(&g_conn, 512, flags, now);
            g_next_tx_us = now + 2000; // 500 Hz
        }
    }

    // Non-blocking poll/select + timer tick
    uldp_esp_step(&g_udp, &g_conn, 1000);

    // Lightweight Server -> ESP commands (zero-copy RX)
    uint16_t rx_len = 0;
    const uint8_t *rx = uldp_rx_peek(&g_conn, &rx_len, NULL);
    while (rx) {
        Serial.printf("[ULDP] Server command (%u B), srtt=%u us\n",
                      rx_len, uldp_get_rtt_us(&g_conn));
        uldp_rx_consume(&g_conn);
        rx = uldp_rx_peek(&g_conn, &rx_len, NULL);
    }
}
