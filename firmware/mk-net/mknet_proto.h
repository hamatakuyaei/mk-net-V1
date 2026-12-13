/**
 * @file mknet_proto.h
 * @brief MK-Net v2 strong-motion seismic telemetry binary protocol (C99, zero-malloc, endian-safe).
 *
 * Wire-compatible with protocol-v2/include/mknet_proto.h and server/mknet-v2.js.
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
    MKNET_MSG_SAMPLE         = 1u,
    MKNET_MSG_TIME_SYNC_REQ  = 2u,
    MKNET_MSG_TIME_SYNC_RESP = 3u,
    MKNET_MSG_CMD            = 4u,
    MKNET_MSG_ACK            = 5u,
    MKNET_MSG_PEER_FRAME     = 6u,
    MKNET_MSG_PEER_GOSSIP    = 7u,
    MKNET_MSG_CLUSTER_LIST   = 8u
} mknet_msg_type_t;

#define MKNET_FLAG_NONE      0x00u
#define MKNET_FLAG_REPLAY    0x01u
#define MKNET_FLAG_ACK_REQ   0x02u
#define MKNET_FLAG_TRIGGERED 0x04u

typedef struct {
    uint8_t  msg_type;
    uint8_t  flags;
    uint8_t  extra_len;
    uint32_t station_id;
    uint16_t session_id;
    uint16_t status_flags;
    uint32_t seq_no;
    uint32_t esp_ts_us;
    int32_t  accel_ug[3]; /* [0]=X, [1]=Y, [2]=Z in micro-g */
} mknet_frame_t;

typedef struct {
    uint32_t station_id;
    uint16_t session_id;
    uint32_t acked_seq_no;
    uint32_t echo_esp_ts_us;
    int64_t  server_utc_us;
} mknet_ack_t;

typedef struct {
    bool     online;
    bool     ready;
    bool     clipped;
    bool     has_intensity;
    uint8_t  class_code;     /* 0..9: 0,1,2,3,4,5-,5+,6-,6+,7; 0xFF=none */
    int16_t  intensity_x100; /* -32768 if invalid */
    uint16_t pga_x100;       /* gal * 100 */
} mknet_shindo_t;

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

static inline bool mknet_decode_ack_with_shindo(const uint8_t *src, size_t len,
                                                mknet_ack_t *out,
                                                mknet_shindo_t *out_shindo,
                                                bool *has_shindo) {
    mknet_frame_t f;
    const uint8_t *extra = NULL;
    if (has_shindo) *has_shindo = false;
    if (!out || !mknet_decode(src, len, &f, &extra)) {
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

    if (out_shindo && extra && f.extra_len >= 10u && extra[0] == 0x53u && extra[1] == 0x48u) {
        uint8_t fl = extra[2];
        out_shindo->online         = (fl & 0x01u) != 0u;
        out_shindo->ready          = (fl & 0x02u) != 0u;
        out_shindo->clipped        = (fl & 0x04u) != 0u;
        out_shindo->has_intensity  = (fl & 0x08u) != 0u;
        out_shindo->class_code     = extra[3];
        out_shindo->intensity_x100 = (int16_t)mknet_get_be16(extra + 4);
        out_shindo->pga_x100       = mknet_get_be16(extra + 6);
        if (has_shindo) *has_shindo = true;
    }
    return true;
}

#endif /* MKNET_PROTO_H */
