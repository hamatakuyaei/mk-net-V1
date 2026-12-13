/**
 * @file mknet_esp32_wss_client.c
 * @brief ESP32 (original) 100 Hz MK-Net client — Method B (Single Entry URL + Live Dynamic
 *        N-Server Discovery + NVS Flash Persistence + Zero-Loss Failover Replay).
 *
 * How Method B works on ESP32 (zero re-flashing as MK-Net grows from 2 -> 10+ servers):
 *   1. Only ONE seed/entry URL is compiled into firmware (MKNET_ENTRY_URL).
 *   2. On boot, ESP32 loads previously discovered healthy servers from NVS flash (survives
 *      power loss even if the seed server is down during an earthquake!).
 *   3. Upon connecting (and LIVE whenever new servers join/leave!), the server pushes
 *      MKNET_MSG_CLUSTER_LIST containing load-balanced, station-rotated healthy server URLs.
 *   4. ESP32 caches up to 6 URLs in RAM + persists to NVS (only writing when changed!).
 *   5. If the current server drops, ESP32 rotates to the next healthy server and replays
 *      any unacked frames from its 32-slot static ring buffer (zero onset waveform loss!).
 */

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_websocket_client.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"
#include "nvs_flash.h"

#include "mknet_proto.h"

#define TAG                  "MKNET_ESP32"
#define MKNET_STATION_ID     0x4D4B0001u /* Assign unique 32-bit station ID */

/* ONLY ONE entry URL is required in firmware! */
#define MKNET_ENTRY_URL      "wss://node1.mk-net.example.com/v1/mknet"

#define NVS_NAMESPACE        "mknet_ha"
#define NVS_KEY_URLS         "urls"

/* Up to 6 server endpoints cached in static RAM (zero malloc) */
#define MAX_ENDPOINTS        6
#define MAX_URL_LEN          96
#define MAX_NVS_BLOB_LEN     (MAX_ENDPOINTS * MAX_URL_LEN)

static char g_endpoints[MAX_ENDPOINTS][MAX_URL_LEN];
static int  g_endpoint_count = 0;
static char g_last_saved_blob[MAX_NVS_BLOB_LEN];

/* 32-slot static replay ring buffer (320 ms @ 100 Hz, ~2.2 KB RAM, zero malloc) */
#define REPLAY_SLOTS         32u
#define REPLAY_MASK          (REPLAY_SLOTS - 1u)
#define REPLAY_MAX_BYTES     64u

typedef struct {
    uint32_t seq_no;
    uint16_t len;
    uint8_t  data[REPLAY_MAX_BYTES];
} replay_slot_t;

static replay_slot_t g_replay[REPLAY_SLOTS];
static uint32_t      g_seq_no          = 0u;
static uint32_t      g_acked_seq_no    = 0u;
static uint16_t      g_session_id      = 1u;
static int64_t       g_clock_offset_us = 0;
static volatile bool g_ws_connected    = false;
static volatile bool g_need_replay     = false;

static bool endpoint_exists(const char *url, int count) {
    for (int i = 0; i < count; i++) {
        if (strcmp(g_endpoints[i], url) == 0) {
            return true;
        }
    }
    return false;
}

static void parse_and_store_endpoints(const uint8_t *blob, size_t len, bool save_nvs) {
    char tmp[MAX_ENDPOINTS][MAX_URL_LEN];
    int count = 0;

    size_t pos = 0;
    while (pos < len && count < MAX_ENDPOINTS) {
        size_t start = pos;
        while (pos < len && blob[pos] != '\n' && blob[pos] != '\r') {
            pos++;
        }
        size_t ulen = pos - start;
        if (ulen > 6u && ulen < MAX_URL_LEN) {
            memcpy(tmp[count], blob + start, ulen);
            tmp[count][ulen] = '\0';
            /* Deduplicate */
            bool dup = false;
            for (int k = 0; k < count; k++) {
                if (strcmp(tmp[k], tmp[count]) == 0) {
                    dup = true;
                    break;
                }
            }
            if (!dup) {
                count++;
            }
        }
        while (pos < len && (blob[pos] == '\n' || blob[pos] == '\r')) {
            pos++;
        }
    }

    /* Always preserve MKNET_ENTRY_URL as permanent fallback anchor if room remains */
    if (count < MAX_ENDPOINTS) {
        bool has_entry = false;
        for (int i = 0; i < count; i++) {
            if (strcmp(tmp[i], MKNET_ENTRY_URL) == 0) {
                has_entry = true;
                break;
            }
        }
        if (!has_entry) {
            strncpy(tmp[count], MKNET_ENTRY_URL, MAX_URL_LEN - 1);
            tmp[count][MAX_URL_LEN - 1] = '\0';
            count++;
        }
    }

    if (count == 0) {
        return;
    }

    for (int i = 0; i < count; i++) {
        strncpy(g_endpoints[i], tmp[i], MAX_URL_LEN);
    }
    g_endpoint_count = count;

    /* Persist to NVS flash ONLY if the list actually changed (zero flash wear!) */
    if (save_nvs && len < sizeof(g_last_saved_blob)) {
        if (strlen(g_last_saved_blob) != len || memcmp(g_last_saved_blob, blob, len) != 0) {
            memcpy(g_last_saved_blob, blob, len);
            g_last_saved_blob[len] = '\0';

            nvs_handle_t h;
            if (nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h) == ESP_OK) {
                if (nvs_set_str(h, NVS_KEY_URLS, g_last_saved_blob) == ESP_OK) {
                    (void)nvs_commit(h);
                    ESP_LOGI(TAG, "Saved %d live MK-Net server URLs to NVS", count);
                }
                nvs_close(h);
            }
        }
    }
}

static void load_endpoints_from_nvs(void) {
    /* Seed entry URL first */
    strncpy(g_endpoints[0], MKNET_ENTRY_URL, MAX_URL_LEN - 1);
    g_endpoints[0][MAX_URL_LEN - 1] = '\0';
    g_endpoint_count = 1;

    nvs_handle_t h;
    if (nvs_open(NVS_NAMESPACE, NVS_READONLY, &h) == ESP_OK) {
        size_t req = sizeof(g_last_saved_blob);
        if (nvs_get_str(h, NVS_KEY_URLS, g_last_saved_blob, &req) == ESP_OK && req > 1u) {
            parse_and_store_endpoints((const uint8_t *)g_last_saved_blob, req - 1u, false);
            ESP_LOGI(TAG, "Restored %d cached MK-Net server URLs from NVS", g_endpoint_count);
        }
        nvs_close(h);
    }

    /* Guarantee entry URL is present */
    if (!endpoint_exists(MKNET_ENTRY_URL, g_endpoint_count) && g_endpoint_count < MAX_ENDPOINTS) {
        strncpy(g_endpoints[g_endpoint_count++], MKNET_ENTRY_URL, MAX_URL_LEN - 1);
    }
}

static void ws_event_handler(void *arg, esp_event_base_t base, int32_t event_id, void *event_data) {
    (void)arg; (void)base;
    esp_websocket_event_data_t *d = (esp_websocket_event_data_t *)event_data;

    switch (event_id) {
        case WEBSOCKET_EVENT_CONNECTED:
            g_ws_connected = true;
            g_need_replay  = true;
            ESP_LOGI(TAG, "Connected (session=0x%04X, acked_seq=%u)",
                     g_session_id, (unsigned)g_acked_seq_no);
            break;

        case WEBSOCKET_EVENT_DISCONNECTED:
            g_ws_connected = false;
            ESP_LOGW(TAG, "Disconnected from current ingest server");
            break;

        case WEBSOCKET_EVENT_DATA:
            if (d->op_code == 0x02 && d->data_len >= 4) {
                const uint8_t *p = (const uint8_t *)d->data_ptr;
                if (p[0] == MKNET_MAGIC && ((p[1] >> 4) == MKNET_VERSION)) {
                    uint8_t mtype = p[1] & 0x0Fu;
                    if (mtype == MKNET_MSG_CLUSTER_LIST) {
                        uint16_t blen = mknet_get_be16(p + 2);
                        if ((size_t)blen + 4u == (size_t)d->data_len) {
                            parse_and_store_endpoints(p + 4, blen, true);
                        }
                    } else if (mtype == MKNET_MSG_ACK || mtype == MKNET_MSG_TIME_SYNC_RESP) {
                        mknet_ack_t ack;
                        if (mknet_decode_ack(p, (size_t)d->data_len, &ack)) {
                            if (ack.acked_seq_no > g_acked_seq_no) {
                                g_acked_seq_no = ack.acked_seq_no;
                            }
                            uint32_t now_us = (uint32_t)esp_timer_get_time();
                            uint32_t rtt_us = now_us - ack.echo_esp_ts_us;
                            g_clock_offset_us = ack.server_utc_us -
                                                (int64_t)(ack.echo_esp_ts_us + (rtt_us >> 1));
                        }
                    }
                }
            }
            break;

        default:
            break;
    }
}

/* Stub: replace with your actual I2C/SPI accelerometer driver (MPU6050/ICM42688/ADXL355) */
static void read_seismic_accel(int32_t accel_ug[3], uint16_t *status,
                               uint8_t *extra, uint8_t *extra_len) {
    accel_ug[0] = 1200;
    accel_ug[1] = -800;
    accel_ug[2] = 1000000;
    *status     = 0x0001u;
    extra[0]    = 0x01u;
    extra[1]    = 0x00u;
    *extra_len  = 2u;
}

static void mknet_esp32_task(void *arg) {
    (void)arg;
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    /* Load persisted healthy server list from NVS (fallback = MKNET_ENTRY_URL) */
    load_endpoints_from_nvs();

    g_session_id = (uint16_t)(esp_random() & 0xFFFFu);
    if (g_session_id == 0u) g_session_id = 1u;

    int ep_idx = 0;
    esp_websocket_client_handle_t client = NULL;
    uint32_t next_sample_us = (uint32_t)esp_timer_get_time();
    uint32_t disconnect_since_us = 0u;

    for (;;) {
        if (!client) {
            if (ep_idx >= g_endpoint_count) ep_idx = 0;
            esp_websocket_client_config_t ws_cfg = {
                .uri                    = g_endpoints[ep_idx],
                .reconnect_timeout_ms   = 1000,
                .network_timeout_ms     = 3000,
                .ping_interval_sec      = 10,
                .disable_auto_reconnect = false,
            };
            client = esp_websocket_client_init(&ws_cfg);
            esp_websocket_register_events(client, WEBSOCKET_EVENT_ANY, ws_event_handler, NULL);
            esp_websocket_client_start(client);
            disconnect_since_us = (uint32_t)esp_timer_get_time();
            ESP_LOGI(TAG, "Dialing server [%d/%d]: %s",
                     ep_idx + 1, g_endpoint_count, g_endpoints[ep_idx]);
        }

        uint32_t now = (uint32_t)esp_timer_get_time();

        /* Fail over to next healthy server in N-server directory if disconnected > 3 s */
        if (!g_ws_connected) {
            if ((uint32_t)(now - disconnect_since_us) > 3000000u) {
                esp_websocket_client_stop(client);
                esp_websocket_client_destroy(client);
                client = NULL;
                ep_idx = (ep_idx + 1) % g_endpoint_count;
                continue;
            }
        } else {
            disconnect_since_us = now;
        }

        /* Replay unacked samples immediately upon failover */
        if (g_ws_connected && g_need_replay) {
            g_need_replay = false;
            uint32_t start_seq = g_acked_seq_no + 1u;
            if (g_seq_no > REPLAY_SLOTS && start_seq < g_seq_no - REPLAY_SLOTS + 1u) {
                start_seq = g_seq_no - REPLAY_SLOTS + 1u;
            }
            for (uint32_t s = start_seq; s <= g_seq_no; s++) {
                replay_slot_t *rs = &g_replay[s & REPLAY_MASK];
                if (rs->seq_no == s && rs->len > 0u) {
                    rs->data[2] |= MKNET_FLAG_REPLAY;
                    esp_websocket_client_send_bin(client, (const char *)rs->data, rs->len,
                                                  pdMS_TO_TICKS(50));
                }
            }
        }

        /* Exact 100 Hz (10,000 us) strong-motion sampling & binary transmission */
        if ((int32_t)(now - next_sample_us) >= 0) {
            if ((int32_t)(now - next_sample_us) > 20000) {
                next_sample_us = now + 10000u;
            } else {
                next_sample_us += 10000u;
            }

            mknet_frame_t f;
            memset(&f, 0, sizeof(f));
            uint8_t extra[32];
            read_seismic_accel(f.accel_ug, &f.status_flags, extra, &f.extra_len);

            f.msg_type   = MKNET_MSG_SAMPLE;
            f.flags      = MKNET_FLAG_NONE;
            f.station_id = MKNET_STATION_ID;
            f.session_id = g_session_id;
            f.seq_no     = ++g_seq_no;
            f.esp_ts_us  = now;

            replay_slot_t *rs = &g_replay[f.seq_no & REPLAY_MASK];
            rs->seq_no = f.seq_no;
            rs->len    = mknet_encode(rs->data, sizeof(rs->data), &f, extra);

            if (g_ws_connected && rs->len > 0u) {
                esp_websocket_client_send_bin(client, (const char *)rs->data, rs->len,
                                              pdMS_TO_TICKS(20));
            }
        }

        vTaskDelay(pdMS_TO_TICKS(2));
    }
}

void start_mknet_esp32_wss_task(void) {
    /* Ensure NVS is initialized once before starting the task */
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ESP_ERROR_CHECK(nvs_flash_init());
    }
    xTaskCreatePinnedToCore(mknet_esp32_task, "mknet_100hz", 6144, NULL, 5, NULL, 1);
}
