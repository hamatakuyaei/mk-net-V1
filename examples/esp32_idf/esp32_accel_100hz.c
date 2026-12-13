/**
 * @file esp32_accel_100hz.c
 * @brief ESP32 (original, dual-core) 100 Hz real-time 3-axis accelerometer + custom binary sender.
 *
 * Architecture for ultra-low jitter on ESP32 (original):
 *   - Core 0: Wi-Fi + lwIP (Espressif default)
 *   - Core 1: Pinned 100 Hz sensor sampling + ULDP task (zero Wi-Fi ISR jitter!)
 *   - esp_wifi_set_ps(WIFI_PS_NONE): disables 100-300 ms DTIM modem sleep
 *   - Static uldp_conn_t: ~5.2 KB RAM total (TX=16x256B, RX=4x64B), zero malloc
 *   - Zero-copy TX: uldp_tx_alloc() -> uldp_accel_encode() -> uldp_tx_commit(ULDP_FLAG_FAST)
 */

#include <stdint.h>
#include <string.h>

#include "esp_log.h"
#include "esp_random.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "uldp.h"
#include "uldp_accel_pkt.h"
#include "uldp_esp.h"

#define TAG         "ESP32_ACCEL"
#define SERVER_IP   "192.168.1.100"
#define SERVER_PORT 9000u

/* Static allocation (~5.2 KB RAM total, zero heap allocation) */
static uldp_esp_udp_t g_esp_udp;
static uldp_conn_t    g_conn;

/* Replace this stub with your actual I2C/SPI accelerometer driver (MPU6050/ICM42688/ADXL345/LIS3DH) */
static void read_accel_sensor(int16_t accel_mg[3], uint16_t *vbat_mv, uint16_t *status,
                              uint8_t *extra_buf, uint16_t *extra_len) {
    static uint32_t sample_cnt = 0u;
    sample_cnt++;

    /* Simulated 3-axis reading in milli-g (X, Y, Z) */
    accel_mg[0] = (int16_t)((sample_cnt % 40u) - 20);
    accel_mg[1] = (int16_t)(((sample_cnt * 3u) % 30u) - 15);
    accel_mg[2] = 981; /* ~1.0 G */
    *vbat_mv    = 3850u;
    *status     = 0x0001u; /* bit0 = sensor OK */

    /* Example extra binary metadata (e.g. gyro/RSSI/temperature/custom bytes) */
    extra_buf[0] = 0xAAu;
    extra_buf[1] = (uint8_t)(sample_cnt & 0xFFu);
    extra_buf[2] = 0x01u;
    extra_buf[3] = 0x00u;
    *extra_len   = 4u; /* Can be 0 .. (ULDP_TX_MAX_PAYLOAD - 20) */
}

static void esp32_accel_task(void *arg) {
    (void)arg;

    /* CRITICAL on ESP32: disable Wi-Fi modem sleep to prevent 100-300 ms latency spikes */
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    ESP_LOGI(TAG, "Starting 100 Hz ULDP accel task on Core %d (RAM=%u B, TX=%ux%uB, RX=%ux%uB)",
             xPortGetCoreID(), (unsigned)sizeof(g_conn),
             (unsigned)ULDP_TX_WINDOW_SIZE, (unsigned)ULDP_TX_MAX_PAYLOAD,
             (unsigned)ULDP_RX_WINDOW_SIZE, (unsigned)ULDP_RX_MAX_PAYLOAD);

    if (uldp_esp_open(&g_esp_udp, SERVER_IP, SERVER_PORT) != 0) {
        ESP_LOGE(TAG, "Failed to open UDP socket");
        vTaskDelete(NULL);
        return;
    }

    uldp_config_t cfg;
    uldp_config_esp32_100hz(&cfg);

    uint32_t period_us = 10000u; /* 100 Hz = 10,000 us */
    uint32_t seq_no    = 0u;
    int16_t  cal_offset[3] = { 0, 0, 0 };

    for (;;) {
        uint16_t sid = (uint16_t)(esp_random() & 0xFFFFu);
        if (sid == 0u) sid = 1u;

        uldp_init(&g_conn, &cfg, uldp_esp_send_cb, &g_esp_udp);
        uldp_connect(&g_conn, sid, (uint16_t)esp_random(), uldp_esp_now_us());
        ESP_LOGI(TAG, "Connecting to %s:%u (session=0x%04X)...", SERVER_IP, SERVER_PORT, sid);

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

        ESP_LOGI(TAG, "Connected! srtt=%u us, max_tx=%u B",
                 uldp_get_rtt_us(&g_conn), uldp_get_max_payload(&g_conn));

        /* Drift-free 100 Hz schedule anchor */
        uint32_t next_sample_us = uldp_esp_now_us();

        while (uldp_get_state(&g_conn) == ULDP_STATE_ESTABLISHED) {
            uint32_t now = uldp_esp_now_us();

            /* 1. Sample and send at exact 100 Hz (zero-copy TX) */
            if ((int32_t)(now - next_sample_us) >= 0) {
                /* Catch up cleanly if delayed > 2 periods */
                if ((int32_t)(now - next_sample_us) > (int32_t)(period_us * 2u)) {
                    next_sample_us = now + period_us;
                } else {
                    next_sample_us += period_us;
                }

                uint16_t cap = 0u;
                uint8_t *slot = uldp_tx_alloc(&g_conn, ULDP_TX_MAX_PAYLOAD, &cap);
                if (slot) {
                    uldp_accel_hdr_t ah;
                    uint8_t extra[64];
                    uint16_t extra_len = 0u;

                    read_accel_sensor(ah.accel_mg, &ah.vbat_mv, &ah.status_flags,
                                      extra, &extra_len);
                    ah.accel_mg[0] = (int16_t)(ah.accel_mg[0] - cal_offset[0]);
                    ah.accel_mg[1] = (int16_t)(ah.accel_mg[1] - cal_offset[1]);
                    ah.accel_mg[2] = (int16_t)(ah.accel_mg[2] - cal_offset[2]);
                    ah.seq_no      = ++seq_no;
                    ah.esp_ts_us   = now;
                    ah.extra_len   = extra_len;

                    uint16_t encoded = uldp_accel_encode(slot, cap, &ah, extra);
                    if (encoded > 0u) {
                        /* ULDP_FLAG_FAST requests 0-delay ACK from server for minimum RTT */
                        (void)uldp_tx_commit(&g_conn, encoded, ULDP_FLAG_FAST, now);
                    } else {
                        uldp_tx_abort(&g_conn);
                    }
                }
            }

            /* 2. Sleep via lwIP select() only until next packet or next 100 Hz tick */
            now = uldp_esp_now_us();
            int32_t rem_sample = (int32_t)(next_sample_us - now);
            uint32_t wait_us = (rem_sample > 0) ? (uint32_t)rem_sample : 0u;
            if (wait_us > 2000u) wait_us = 2000u; /* Responsive RX & timer checks */

            if (uldp_esp_step(&g_esp_udp, &g_conn, wait_us) == ULDP_ERR_TIMEOUT) {
                ESP_LOGW(TAG, "Server link timed out, reconnecting...");
                break;
            }

            /* 3. Handle lightweight Server -> ESP32 commands (zero-copy RX) */
            uint16_t rx_len = 0u;
            const uint8_t *rx = NULL;
            while ((rx = uldp_rx_peek(&g_conn, &rx_len, NULL)) != NULL) {
                uldp_cmd_pkt_t cmd;
                if (uldp_cmd_decode(rx, rx_len, &cmd)) {
                    if (cmd.cmd_type == ULDP_CMD_SET_RATE_HZ &&
                        cmd.param_u16 >= 10u && cmd.param_u16 <= 500u) {
                        period_us = 1000000u / cmd.param_u16;
                        ESP_LOGI(TAG, "Server cmd: rate -> %u Hz (%u us)",
                                 cmd.param_u16, (unsigned)period_us);
                    } else if (cmd.cmd_type == ULDP_CMD_CALIBRATE) {
                        cal_offset[0] = 0; cal_offset[1] = 0; cal_offset[2] = 0;
                        ESP_LOGI(TAG, "Server cmd: calibration reset");
                    }
                }
                uldp_rx_consume(&g_conn);
            }
        }
    }
}

void start_uldp_accel_100hz_task(void) {
    /* Pin to Core 1 so Core 0 Wi-Fi/lwIP interrupts don't jitter 100 Hz sampling */
    xTaskCreatePinnedToCore(esp32_accel_task, "uldp_accel_100hz", 4096, NULL, 5, NULL, 1);
}
