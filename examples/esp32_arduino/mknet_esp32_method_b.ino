/**
 * @file mknet_esp32_method_b.ino
 * @brief Arduino-ESP32 (original) 100 Hz MK-Net client — Method B (Single Entry URL +
 *        Live Dynamic N-Server Discovery + Preferences/NVS Persistence + Replay Buffer).
 *
 * Dependencies:
 *   - Built-in WiFi.h & Preferences.h (ESP32 Arduino Core)
 *   - Links2004/arduinoWebSockets (WebSocketsClient.h)
 *   - Copy include/mknet_proto.h into this sketch folder
 */

#include <Preferences.h>
#include <WebSocketsClient.h>
#include <WiFi.h>

extern "C" {
#include "mknet_proto.h"
}

static const char    *WIFI_SSID        = "YOUR_SSID";
static const char    *WIFI_PASS        = "YOUR_PASSWORD";
static const uint32_t MKNET_STATION_ID = 0x4D4B0001u;

// ONLY ONE entry URL is required! All backup servers are auto-discovered and persisted in NVS.
static const char *MKNET_ENTRY_URL = "wss://node1.mk-net.example.com/v1/mknet";

static Preferences      g_prefs;
static WebSocketsClient g_ws;

static const int MAX_ENDPOINTS = 6;
static String    g_endpoints[MAX_ENDPOINTS];
static int       g_endpoint_count = 0;
static int       g_ep_idx         = 0;
static String    g_saved_blob     = "";

// 32-slot static replay buffer (320 ms @ 100 Hz, zero heap allocation)
static const uint32_t REPLAY_SLOTS = 32u;
static const uint32_t REPLAY_MASK  = REPLAY_SLOTS - 1u;
struct ReplaySlot {
    uint32_t seq_no;
    uint16_t len;
    uint8_t  data[64];
};
static ReplaySlot g_replay[REPLAY_SLOTS];
static uint32_t   g_seq_no       = 0;
static uint32_t   g_acked_seq_no = 0;
static uint16_t   g_session_id   = 1;
static bool       g_connected    = false;
static bool       g_need_replay  = false;
static uint32_t   g_disc_since   = 0;
static uint32_t   g_next_tx_us   = 0;

static void parseEndpoints(const String &blob, bool persist) {
    String tmp[MAX_ENDPOINTS];
    int count = 0;
    int start = 0;
    while (start < (int)blob.length() && count < MAX_ENDPOINTS) {
        int nl = blob.indexOf('\n', start);
        if (nl < 0) nl = blob.length();
        String u = blob.substring(start, nl);
        u.trim();
        if (u.startsWith("ws://") || u.startsWith("wss://")) {
            bool dup = false;
            for (int k = 0; k < count; k++) {
                if (tmp[k] == u) dup = true;
            }
            if (!dup) tmp[count++] = u;
        }
        start = nl + 1;
    }

    // Keep permanent entry URL as fallback anchor
    bool hasEntry = false;
    for (int i = 0; i < count; i++) {
        if (tmp[i] == MKNET_ENTRY_URL) hasEntry = true;
    }
    if (!hasEntry && count < MAX_ENDPOINTS) {
        tmp[count++] = MKNET_ENTRY_URL;
    }

    if (count > 0) {
        for (int i = 0; i < count; i++) g_endpoints[i] = tmp[i];
        g_endpoint_count = count;
        if (persist && blob != g_saved_blob) {
            g_saved_blob = blob;
            g_prefs.putString("urls", g_saved_blob);
            Serial.printf("[MK-Net] Persisted %d healthy server URLs to NVS\n", count);
        }
    }
}

static void connectCurrentEndpoint() {
    if (g_ep_idx >= g_endpoint_count) g_ep_idx = 0;
    String url = g_endpoints[g_ep_idx];
    bool useSSL = url.startsWith("wss://");
    String rest = url.substring(useSSL ? 6 : 5);
    int slash = rest.indexOf('/');
    String hostPort = (slash >= 0) ? rest.substring(0, slash) : rest;
    String path     = (slash >= 0) ? rest.substring(slash) : "/v1/mknet";
    int colon = hostPort.indexOf(':');
    String host = (colon >= 0) ? hostPort.substring(0, colon) : hostPort;
    uint16_t port = (colon >= 0) ? (uint16_t)hostPort.substring(colon + 1).toInt()
                                 : (useSSL ? 443 : 80);

    Serial.printf("[MK-Net] Connecting [%d/%d] %s\n", g_ep_idx + 1, g_endpoint_count, url.c_str());
    g_ws.disconnect();
    if (useSSL) {
        g_ws.beginSSL(host.c_str(), port, path.c_str());
    } else {
        g_ws.begin(host.c_str(), port, path.c_str());
    }
    g_ws.setReconnectInterval(1000);
    g_ws.enableHeartbeat(10000, 3000, 2);
    g_disc_since = (uint32_t)esp_timer_get_time();
}

static void onWsEvent(WStype_t type, uint8_t *payload, size_t length) {
    switch (type) {
        case WStype_CONNECTED:
            g_connected   = true;
            g_need_replay = true;
            Serial.printf("[MK-Net] Connected (acked_seq=%u)\n", (unsigned)g_acked_seq_no);
            break;

        case WStype_DISCONNECTED:
            g_connected = false;
            break;

        case WStype_BIN:
            if (length >= 4 && payload[0] == MKNET_MAGIC && ((payload[1] >> 4) == MKNET_VERSION)) {
                uint8_t mtype = payload[1] & 0x0Fu;
                if (mtype == MKNET_MSG_CLUSTER_LIST) {
                    uint16_t blen = mknet_get_be16(payload + 2);
                    if ((size_t)blen + 4u == length) {
                        String listStr((const char *)(payload + 4), blen);
                        parseEndpoints(listStr, true);
                    }
                } else if (mtype == MKNET_MSG_ACK || mtype == MKNET_MSG_TIME_SYNC_RESP) {
                    mknet_ack_t ack;
                    if (mknet_decode_ack(payload, length, &ack)) {
                        if (ack.acked_seq_no > g_acked_seq_no) {
                            g_acked_seq_no = ack.acked_seq_no;
                        }
                    }
                }
            }
            break;

        default:
            break;
    }
}

void setup() {
    Serial.begin(115200);
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    while (WiFi.status() != WL_CONNECTED) delay(200);
    WiFi.setSleep(false); // CRITICAL on ESP32 (original)

    g_prefs.begin("mknet_ha", false);
    g_saved_blob = g_prefs.getString("urls", "");
    g_endpoints[0] = MKNET_ENTRY_URL;
    g_endpoint_count = 1;
    if (g_saved_blob.length() > 0) {
        parseEndpoints(g_saved_blob, false);
        Serial.printf("[MK-Net] Restored %d server URLs from NVS\n", g_endpoint_count);
    }

    g_session_id = (uint16_t)(esp_random() & 0xFFFFu);
    if (g_session_id == 0) g_session_id = 1;

    g_ws.onEvent(onWsEvent);
    connectCurrentEndpoint();
    g_next_tx_us = (uint32_t)esp_timer_get_time();
}

void loop() {
    g_ws.loop();
    uint32_t now = (uint32_t)esp_timer_get_time();

    // Rotate to next discovered healthy server if disconnected > 3 seconds
    if (!g_connected) {
        if ((uint32_t)(now - g_disc_since) > 3000000u) {
            g_ep_idx = (g_ep_idx + 1) % g_endpoint_count;
            connectCurrentEndpoint();
        }
    } else {
        g_disc_since = now;
    }

    // Replay unacked samples right after failover
    if (g_connected && g_need_replay) {
        g_need_replay = false;
        uint32_t start_seq = g_acked_seq_no + 1u;
        if (g_seq_no > REPLAY_SLOTS && start_seq < g_seq_no - REPLAY_SLOTS + 1u) {
            start_seq = g_seq_no - REPLAY_SLOTS + 1u;
        }
        for (uint32_t s = start_seq; s <= g_seq_no; s++) {
            ReplaySlot &rs = g_replay[s & REPLAY_MASK];
            if (rs.seq_no == s && rs.len > 0) {
                rs.data[2] |= MKNET_FLAG_REPLAY;
                g_ws.sendBIN(rs.data, rs.len);
            }
        }
    }

    // Exact 100 Hz (10,000 us) 3-axis accel + extra binary transmission
    if ((int32_t)(now - g_next_tx_us) >= 0) {
        if ((int32_t)(now - g_next_tx_us) > 20000) g_next_tx_us = now + 10000u;
        else g_next_tx_us += 10000u;

        mknet_frame_t f;
        memset(&f, 0, sizeof(f));
        f.msg_type     = MKNET_MSG_SAMPLE;
        f.station_id   = MKNET_STATION_ID;
        f.session_id   = g_session_id;
        f.status_flags = 0x0001u;
        f.seq_no       = ++g_seq_no;
        f.esp_ts_us    = now;
        // Replace with your MPU6050 / ICM-42688 / ADXL355 reading in micro-g:
        f.accel_ug[0]  = 1200;
        f.accel_ug[1]  = -800;
        f.accel_ug[2]  = 1000000;
        uint8_t extra[2] = { 0x01, 0x00 };
        f.extra_len = sizeof(extra);

        ReplaySlot &rs = g_replay[f.seq_no & REPLAY_MASK];
        rs.seq_no = f.seq_no;
        rs.len    = mknet_encode(rs.data, sizeof(rs.data), &f, extra);

        if (g_connected && rs.len > 0) {
            g_ws.sendBIN(rs.data, rs.len);
        }
    }
}
