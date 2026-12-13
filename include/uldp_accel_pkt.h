/**
 * @file uldp_accel_pkt.h
 * @brief Compact, endian-safe binary packet codec for 100 Hz ESP32 3-axis accelerometer
 *        + arbitrary extra binary metadata (ESP32 -> Server) and control commands (Server -> ESP32).
 *
 * Uplink Payload Wire Format (Big Endian, 20-byte fixed header + variable binary extra):
 *   Offset  0..3  : seq_no       (uint32) Monotonic sample sequence number
 *   Offset  4..7  : esp_ts_us    (uint32) ESP32 esp_timer_get_time() timestamp in us
 *   Offset  8..9  : accel_x_mg   (int16)  X-axis acceleration (e.g. milli-g, +/-32.7g)
 *   Offset 10..11 : accel_y_mg   (int16)  Y-axis acceleration
 *   Offset 12..13 : accel_z_mg   (int16)  Z-axis acceleration
 *   Offset 14..15 : vbat_mv      (uint16) Battery/rail voltage in mV (or custom u16)
 *   Offset 16..17 : status_flags (uint16) Sensor status / GPIO / event bitmask
 *   Offset 18..19 : extra_len    (uint16) Length of trailing arbitrary binary payload
 *   Offset 20..   : extra_data   (bytes)  Optional custom binary data (0 .. ULDP_TX_MAX_PAYLOAD-20)
 *
 * Downlink Command Wire Format (Big Endian, 8-byte fixed):
 *   Offset  0     : cmd_type     (uint8)  1=SET_RATE_HZ, 2=CALIBRATE, 3=SET_GPIO, 4=CUSTOM
 *   Offset  1     : param_u8     (uint8)  Pin / sub-command
 *   Offset  2..3  : param_u16    (uint16) Rate in Hz / value
 *   Offset  4..7  : param_u32    (uint32) Extra argument
 */

#ifndef ULDP_ACCEL_PKT_H
#define ULDP_ACCEL_PKT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define ULDP_ACCEL_HDR_SIZE 20u
#define ULDP_CMD_PKT_SIZE    8u

typedef enum {
    ULDP_CMD_SET_RATE_HZ = 1u,
    ULDP_CMD_CALIBRATE   = 2u,
    ULDP_CMD_SET_GPIO    = 3u,
    ULDP_CMD_CUSTOM      = 4u
} uldp_cmd_type_t;

typedef struct {
    uint32_t seq_no;
    uint32_t esp_ts_us;
    int16_t  accel_mg[3];  /* [0]=X, [1]=Y, [2]=Z */
    uint16_t vbat_mv;
    uint16_t status_flags;
    uint16_t extra_len;
} uldp_accel_hdr_t;

typedef struct {
    uint8_t  cmd_type;
    uint8_t  param_u8;
    uint16_t param_u16;
    uint32_t param_u32;
} uldp_cmd_pkt_t;

static inline void uldp_pkt_w16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v >> 8);
    p[1] = (uint8_t)(v & 0xFFu);
}

static inline void uldp_pkt_w32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)((v >> 16) & 0xFFu);
    p[2] = (uint8_t)((v >> 8) & 0xFFu);
    p[3] = (uint8_t)(v & 0xFFu);
}

static inline uint16_t uldp_pkt_r16(const uint8_t *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | (uint16_t)p[1]);
}

static inline uint32_t uldp_pkt_r32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) |
           ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8)  |
           ((uint32_t)p[3]);
}

/**
 * Encode 3-axis accelerometer header + optional binary extra directly into a
 * zero-copy ULDP TX buffer (dst from uldp_tx_alloc()).
 * Returns total encoded bytes, or 0 if buf_cap is insufficient.
 */
static inline uint16_t uldp_accel_encode(uint8_t *dst, uint16_t buf_cap,
                                         const uldp_accel_hdr_t *hdr,
                                         const uint8_t *extra_data) {
    if (!dst || !hdr) {
        return 0u;
    }
    uint32_t total = (uint32_t)ULDP_ACCEL_HDR_SIZE + (uint32_t)hdr->extra_len;
    if (total > (uint32_t)buf_cap || (hdr->extra_len > 0u && !extra_data)) {
        return 0u;
    }

    uldp_pkt_w32(dst + 0,  hdr->seq_no);
    uldp_pkt_w32(dst + 4,  hdr->esp_ts_us);
    uldp_pkt_w16(dst + 8,  (uint16_t)hdr->accel_mg[0]);
    uldp_pkt_w16(dst + 10, (uint16_t)hdr->accel_mg[1]);
    uldp_pkt_w16(dst + 12, (uint16_t)hdr->accel_mg[2]);
    uldp_pkt_w16(dst + 14, hdr->vbat_mv);
    uldp_pkt_w16(dst + 16, hdr->status_flags);
    uldp_pkt_w16(dst + 18, hdr->extra_len);

    if (hdr->extra_len > 0u) {
        memcpy(dst + ULDP_ACCEL_HDR_SIZE, extra_data, hdr->extra_len);
    }
    return (uint16_t)total;
}

/**
 * Decode 3-axis accelerometer header zero-copy from a ULDP RX payload pointer.
 * Sets *out_extra to point directly at the trailing binary data (or NULL if extra_len == 0).
 */
static inline bool uldp_accel_decode(const uint8_t *src, uint16_t len,
                                     uldp_accel_hdr_t *out_hdr,
                                     const uint8_t **out_extra) {
    if (!src || !out_hdr || len < ULDP_ACCEL_HDR_SIZE) {
        return false;
    }

    uint16_t extra_len = uldp_pkt_r16(src + 18);
    if ((uint32_t)ULDP_ACCEL_HDR_SIZE + (uint32_t)extra_len != (uint32_t)len) {
        return false;
    }

    out_hdr->seq_no       = uldp_pkt_r32(src + 0);
    out_hdr->esp_ts_us    = uldp_pkt_r32(src + 4);
    out_hdr->accel_mg[0]  = (int16_t)uldp_pkt_r16(src + 8);
    out_hdr->accel_mg[1]  = (int16_t)uldp_pkt_r16(src + 10);
    out_hdr->accel_mg[2]  = (int16_t)uldp_pkt_r16(src + 12);
    out_hdr->vbat_mv      = uldp_pkt_r16(src + 14);
    out_hdr->status_flags = uldp_pkt_r16(src + 16);
    out_hdr->extra_len    = extra_len;

    if (out_extra) {
        *out_extra = (extra_len > 0u) ? (src + ULDP_ACCEL_HDR_SIZE) : NULL;
    }
    return true;
}

static inline uint16_t uldp_cmd_encode(uint8_t *dst, uint16_t buf_cap,
                                       const uldp_cmd_pkt_t *cmd) {
    if (!dst || !cmd || buf_cap < ULDP_CMD_PKT_SIZE) {
        return 0u;
    }
    dst[0] = cmd->cmd_type;
    dst[1] = cmd->param_u8;
    uldp_pkt_w16(dst + 2, cmd->param_u16);
    uldp_pkt_w32(dst + 4, cmd->param_u32);
    return ULDP_CMD_PKT_SIZE;
}

static inline bool uldp_cmd_decode(const uint8_t *src, uint16_t len,
                                   uldp_cmd_pkt_t *out_cmd) {
    if (!src || !out_cmd || len != ULDP_CMD_PKT_SIZE) {
        return false;
    }
    out_cmd->cmd_type  = src[0];
    out_cmd->param_u8  = src[1];
    out_cmd->param_u16 = uldp_pkt_r16(src + 2);
    out_cmd->param_u32 = uldp_pkt_r32(src + 4);
    return true;
}

#endif /* ULDP_ACCEL_PKT_H */
