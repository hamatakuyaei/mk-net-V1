/**
 * @file uldp_esp32_accel_100hz.ino
 * @brief Arduino-ESP32 (original) 100 Hz 3-axis accelerometer + extra binary sender via ULDP.
 *
 * Recommended build flags (or top of uldp_config.h) for ~5.2 KB RAM footprint:
 *   -DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=256
 *   -DULDP_RX_WINDOW_SIZE=4  -DULDP_RX_MAX_PAYLOAD=64
 *   -DULDP_CRC_TINY_TABLE
 */

#include <WiFi.h>

extern "C" {
#include "uldp.h"
#include "uldp_accel_pkt.h"
#include "uldp_esp.h"
}

static const char    *WIFI_SSID   = "YOUR_SSID";
static const char    *WIFI_PASS   = "YOUR_PASSWORD";
static const char    *SERVER_IP   = "192.168.1.100";
static const uint16_t SERVER_PORT = 9000;

static uldp_esp_udp_t g_udp;
static uldp_conn_t    g_conn;
static uint32_t       g_seq_no = 0;
static uint32_t       g_period_us = 10000; // 100 Hz (10 ms)
static uint32_t       g_next_tx_us = 0;

void setup() {
    Serial.begin(115200);
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    while (WiFi.status() != WL_CONNECTED) {
        delay(200);
    }

    // CRITICAL on ESP32 (original): disable modem sleep to eliminate 100-300 ms latency spikes
    WiFi.setSleep(false);

    Serial.printf("[ULDP] Wi-Fi connected (%s), conn RAM=%u B\n",
                  WiFi.localIP().toString().c_str(), (unsigned)sizeof(g_conn));

    uldp_esp_open(&g_udp, SERVER_IP, SERVER_PORT);

    uldp_config_t cfg;
    uldp_config_esp32_100hz(&cfg);
    uldp_init(&g_conn, &cfg, uldp_esp_send_cb, &g_udp);

    uint16_t sid = (uint16_t)(esp_random() & 0xFFFFu);
    if (sid == 0) sid = 1;
    uldp_connect(&g_conn, sid, (uint16_t)esp_random(), uldp_esp_now_us());
    g_next_tx_us = uldp_esp_now_us();
}

void loop() {
    uint32_t now = uldp_esp_now_us();

    // Auto-reconnect if link timed out
    if (uldp_get_state(&g_conn) == ULDP_STATE_CLOSED) {
        uint16_t sid = (uint16_t)(esp_random() & 0xFFFFu);
        if (sid == 0) sid = 1;
        uldp_connect(&g_conn, sid, (uint16_t)esp_random(), now);
    }

    // Exact 100 Hz drift-free sampling & zero-copy ULDP send
    if (uldp_get_state(&g_conn) == ULDP_STATE_ESTABLISHED &&
        (int32_t)(now - g_next_tx_us) >= 0) {
        if ((int32_t)(now - g_next_tx_us) > (int32_t)(g_period_us * 2u)) {
            g_next_tx_us = now + g_period_us;
        } else {
            g_next_tx_us += g_period_us;
        }

        uint16_t cap = 0;
        uint8_t *slot = uldp_tx_alloc(&g_conn, ULDP_TX_MAX_PAYLOAD, &cap);
        if (slot) {
            uldp_accel_hdr_t ah;
            ah.seq_no       = ++g_seq_no;
            ah.esp_ts_us    = now;
            // Replace with your MPU6050 / ADXL345 / ICM42688 / LIS3DH reading (milli-g):
            ah.accel_mg[0]  = 12;
            ah.accel_mg[1]  = -5;
            ah.accel_mg[2]  = 981;
            ah.vbat_mv      = 3850;
            ah.status_flags = 0x0001;

            // Optional custom binary data appended right after the 20-byte accel header
            uint8_t extra[8] = { 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08 };
            ah.extra_len = sizeof(extra);

            uint16_t n = uldp_accel_encode(slot, cap, &ah, extra);
            if (n > 0) {
                uldp_tx_commit(&g_conn, n, ULDP_FLAG_FAST, now);
            } else {
                uldp_tx_abort(&g_conn);
            }
        }
    }

    // Drive RX & protocol timers (yields up to 1 ms via lwIP select)
    uldp_esp_step(&g_udp, &g_conn, 1000);

    // Receive lightweight Server -> ESP32 commands (zero-copy)
    uint16_t rx_len = 0;
    const uint8_t *rx = uldp_rx_peek(&g_conn, &rx_len, NULL);
    while (rx) {
        uldp_cmd_pkt_t cmd;
        if (uldp_cmd_decode(rx, rx_len, &cmd)) {
            if (cmd.cmd_type == ULDP_CMD_SET_RATE_HZ &&
                cmd.param_u16 >= 10 && cmd.param_u16 <= 500) {
                g_period_us = 1000000u / cmd.param_u16;
                Serial.printf("[ULDP] Rate updated to %u Hz\n", cmd.param_u16);
            }
        }
        uldp_rx_consume(&g_conn);
        rx = uldp_rx_peek(&g_conn, &rx_len, NULL);
    }
}
