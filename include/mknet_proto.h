/**
 * @file mknet_proto.h
 * @brief MK-Net strong-motion seismic telemetry binary protocol (C99, zero-malloc, endian-safe).
 *
 * Transport-agnostic 32-byte fixed header + optional 0..224 B extra binary payload.
 * Runs identically over:
 *   1. WebSocket Binary (WSS via Cloudflare Tunnel — no port forwarding required)
 *   2. ULDP over UDP (direct low-latency UDP for VPS / WireGuard / LAN)
 *
 * Wire layout (Big Endian, 32 bytes fixed header):
 *   Offset  0     : magic (0x4D = 'M')
 *   Offset  1     : [ver:4 (1)][msg_type:4]
 *   Offset  2     : flags (bit0 = REPLAY, bit1 = ACK_REQ, bit2 = TRIGGERED)
 *   Offset  3     : extra_len (0..224 bytes)
 *   Offset  4..7  : station_id (uint32)
 *   Offset  8..9  : session_id (uint16, randomized per ESP32 boot)
 *   Offset 10..11 : status_flags (uint16, sensor health / ADC / GPIO bits)
 *   Offset 12..15 : seq_no (uint32, strictly monotonic 100 Hz sample index)
 *   Offset 16..19 : esp_ts_us (uint32, ESP32 esp_timer_get_time() in us)
 *   Offset 20..23 : accel_x_ug (int32, micro-g; 1,000,000 ug = 1 G = 980.665 Gal)
 *   Offset 24..27 : accel_y_ug (int32, micro-g)
 *   Offset 28..31 : accel_z_ug (int32, micro-g)
 *   Offset 32..   : extra_data[extra_len] (arbitrary binary metadata)
 */

#ifndef MKNET_PROTO_H
#define MKNET_PROTO_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define MKNET_MAGIC          0x4Du
#define MKNET_VERSION        1u
#define MKNET_HDR_SIZE       32u
#define MKNET_MAX_EXTRA      224u
#define MKNET_MAX_FRAME_SIZE (MKNET_HDR_SIZE + MKNET_MAX_EXTRA)

typedef enum {
    MKNET_MSG_SAMPLE         = 1u, /* 100 Hz 3-axis accel + extra binary           */
    MKNET_MSG_TIME_SYNC_REQ  = 2u, /* ESP32 -> Server clock offset probe           */
    MKNET_MSG_TIME_SYNC_RESP = 3u, /* Server -> ESP32 UTC microsecond echo         */
    MKNET_MSG_CMD            = 4u, /* Server -> ESP32 control command              */
    MKNET_MSG_ACK            = 5u, /* Server -> ESP32 app-level ACK (for failover) */
    MKNET_MSG_PEER_FRAME     = 6u, /* Server <-> Server multi-hop replicated frame */
    MKNET_MSG_PEER_GOSSIP    = 7u, /* Server <-> Server cluster membership gossip  */
    MKNET_MSG_CLUSTER_LIST   = 8u  /* Server -> ESP32 live healthy server URLs     */
} mknet_msg_type_t;

#define MKNET_FLAG_NONE      0x00u
#define MKNET_FLAG_REPLAY    0x01u /* Replayed from ESP32 ring buffer on failover  */
#define MKNET_FLAG_ACK_REQ   0x02u /* Request immediate server ACK + UTC timestamp */
#define MKNET_FLAG_TRIGGERED 0x04u /* Local STA/LTA or PGA threshold triggered     */

typedef struct {
    uint8_t  msg_type;
    uint8_t  flags;
    uint8_t  extra_len;
    uint32_t station_id;
    uint16_t session_id;
    uint16_t status_flags;
    uint32_t seq_no;
    uint32_t esp_ts_us;
    int32_t  accel_ug[3]; /* [0]=X, [1]=Y, [2]=Z in micro-g (never clips!) */
} mknet_frame_t;

typedef struct {
    uint32_t station_id;
    uint16_t session_id;
    uint32_t acked_seq_no;
    uint32_t echo_esp_ts_us;
    int64_t  server_utc_us;
} mknet_ack_t;

static inline void mknet_put_be16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v >> 8);
    p[1] = (uint8_t)(v & 0xFFu);
}

static inline void mknet_put_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)((v >> 16) & 0xFFu);
    p[2] = (uint8_t)((v >> 8) & 0xFFu);
    p[3] = (uint8_t)(v & 0xFFu);
}

static inline uint16_t mknet_get_be16(const uint8_t *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | (uint16_t)p[1]);
}

static inline uint32_t mknet_get_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) |
           ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8)  |
           ((uint32_t)p[3]);
}

static inline uint16_t mknet_encode(uint8_t *dst, size_t dst_cap,
                                    const mknet_frame_t *f,
                                    const uint8_t *extra_data) {
    if (!dst || !f || f->extra_len > MKNET_MAX_EXTRA) {
        return 0u;
    }
    size_t total = (size_t)MKNET_HDR_SIZE + f->extra_len;
    if (total > dst_cap || (f->extra_len > 0u && !extra_data)) {
        return 0u;
    }

    dst[0] = MKNET_MAGIC;
    dst[1] = (uint8_t)(((MKNET_VERSION & 0x0Fu) << 4) | (f->msg_type & 0x0Fu));
    dst[2] = f->flags;
    dst[3] = f->extra_len;
    mknet_put_be32(dst + 4,  f->station_id);
    mknet_put_be16(dst + 8,  f->session_id);
    mknet_put_be16(dst + 10, f->status_flags);
    mknet_put_be32(dst + 12, f->seq_no);
    mknet_put_be32(dst + 16, f->esp_ts_us);
    mknet_put_be32(dst + 20, (uint32_t)f->accel_ug[0]);
    mknet_put_be32(dst + 24, (uint32_t)f->accel_ug[1]);
    mknet_put_be32(dst + 28, (uint32_t)f->accel_ug[2]);

    if (f->extra_len > 0u) {
        memcpy(dst + MKNET_HDR_SIZE, extra_data, f->extra_len);
    }
    return (uint16_t)total;
}

static inline bool mknet_decode(const uint8_t *src, size_t len,
                                mknet_frame_t *out, const uint8_t **out_extra) {
    if (!src || !out || len < MKNET_HDR_SIZE) {
        return false;
    }
    if (src[0] != MKNET_MAGIC || ((src[1] >> 4) & 0x0Fu) != MKNET_VERSION) {
        return false;
    }
    uint8_t extra_len = src[3];
    if ((size_t)MKNET_HDR_SIZE + extra_len != len) {
        return false;
    }

    out->msg_type     = (uint8_t)(src[1] & 0x0Fu);
    out->flags        = src[2];
    out->extra_len    = extra_len;
    out->station_id   = mknet_get_be32(src + 4);
    out->session_id   = mknet_get_be16(src + 8);
    out->status_flags = mknet_get_be16(src + 10);
    out->seq_no       = mknet_get_be32(src + 12);
    out->esp_ts_us    = mknet_get_be32(src + 16);
    out->accel_ug[0]  = (int32_t)mknet_get_be32(src + 20);
    out->accel_ug[1]  = (int32_t)mknet_get_be32(src + 24);
    out->accel_ug[2]  = (int32_t)mknet_get_be32(src + 28);

    if (out_extra) {
        *out_extra = (extra_len > 0u) ? (src + MKNET_HDR_SIZE) : NULL;
    }
    return true;
}

/** Decode server ACK / TIME_SYNC_RESP carrying 64-bit Unix UTC microseconds in accel[0..1]. */
static inline bool mknet_decode_ack(const uint8_t *src, size_t len, mknet_ack_t *out) {
    mknet_frame_t f;
    if (!out || !mknet_decode(src, len, &f, NULL)) {
        return false;
    }
    if (f.msg_type != MKNET_MSG_ACK && f.msg_type != MKNET_MSG_TIME_SYNC_RESP) {
        return false;
    }
    uint64_t hi = (uint64_t)(uint32_t)f.accel_ug[0];
    uint64_t lo = (uint64_t)(uint32_t)f.accel_ug[1];
    out->station_id     = f.station_id;
    out->session_id     = f.session_id;
    out->acked_seq_no   = f.seq_no;
    out->echo_esp_ts_us = f.esp_ts_us;
    out->server_utc_us  = (int64_t)((hi << 32) | lo);
    return true;
}

#endif /* MKNET_PROTO_H */
