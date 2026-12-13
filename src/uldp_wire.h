/**
 * @file uldp_wire.h
 * @brief Endian-safe, strict-alignment-safe 16-byte wire header codec for ULDP.
 *
 * Wire layout (Network Byte Order / Big Endian, 16 bytes):
 *   Offset  0: [Ver:2][Type:3][Flags:3]
 *   Offset  1: [Rwnd:8]
 *   Offset  2: [Session ID:16]
 *   Offset  4: [Seq:16]
 *   Offset  6: [Ack:16]
 *   Offset  8: [SACK Mask:32]
 *   Offset 12: [Payload Len:16]
 *   Offset 14: [CRC-16-CCITT:16] (computed over bytes 0..13 + payload bytes 16..)
 */

#ifndef ULDP_WIRE_H
#define ULDP_WIRE_H

#include <stddef.h>
#include <stdint.h>

#include "uldp.h"
#include "uldp_crc.h"

static inline void uldp_put_be16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v >> 8);
    p[1] = (uint8_t)(v & 0xFFu);
}

static inline void uldp_put_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)((v >> 16) & 0xFFu);
    p[2] = (uint8_t)((v >> 8) & 0xFFu);
    p[3] = (uint8_t)(v & 0xFFu);
}

static inline uint16_t uldp_get_be16(const uint8_t *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | (uint16_t)p[1]);
}

static inline uint32_t uldp_get_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) |
           ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8)  |
           ((uint32_t)p[3]);
}

/**
 * Compute ULDP frame CRC-16-CCITT over header bytes [0..13] and payload [16..16+payload_len).
 * Skips the CRC field itself at bytes [14..15] without requiring buffer mutation.
 */
static inline uint16_t uldp_frame_crc16(const uint8_t *frame, uint16_t payload_len) {
    uint16_t crc = uldp_crc16_update(0xFFFFu, frame, 14u);
    if (payload_len > 0u) {
        crc = uldp_crc16_update(crc, frame + ULDP_HEADER_SIZE, payload_len);
    }
    return crc;
}

/**
 * Encode header in-place into frame[0..15] and write CRC-16 covering
 * header[0..13] + payload[16..16+hdr->payload_len).
 * Payload must already reside at frame + ULDP_HEADER_SIZE (zero-copy).
 */
static inline void uldp_wire_encode_inplace(uint8_t *frame, const uldp_header_t *hdr) {
    frame[0] = (uint8_t)(((hdr->version & 0x03u) << 6) |
                         ((hdr->type    & 0x07u) << 3) |
                         (hdr->flags    & 0x07u));
    frame[1] = hdr->rwnd;
    uldp_put_be16(frame + 2, hdr->session_id);
    uldp_put_be16(frame + 4, hdr->seq);
    uldp_put_be16(frame + 6, hdr->ack);
    uldp_put_be32(frame + 8, hdr->sack_mask);
    uldp_put_be16(frame + 12, hdr->payload_len);

    uint16_t crc = uldp_frame_crc16(frame, hdr->payload_len);
    uldp_put_be16(frame + 14, crc);
}

/**
 * Decode and validate a wire frame (version, length, and CRC-16-CCITT).
 */
static inline uldp_err_t uldp_wire_decode(const uint8_t *frame, size_t frame_len,
                                          uldp_header_t *out_hdr) {
    if (!frame || !out_hdr || frame_len < ULDP_HEADER_SIZE) {
        return ULDP_ERR_BAD_PACKET;
    }

    uint8_t b0 = frame[0];
    uint8_t version = (uint8_t)((b0 >> 6) & 0x03u);
    if (version != ULDP_PROTOCOL_VERSION) {
        return ULDP_ERR_BAD_PACKET;
    }

    uint16_t payload_len = uldp_get_be16(frame + 12);
    if ((size_t)payload_len + ULDP_HEADER_SIZE != frame_len) {
        return ULDP_ERR_BAD_PACKET;
    }

    uint16_t wire_crc = uldp_get_be16(frame + 14);
    uint16_t calc_crc = uldp_frame_crc16(frame, payload_len);
    if (wire_crc != calc_crc) {
        return ULDP_ERR_BAD_PACKET;
    }

    out_hdr->version     = version;
    out_hdr->type        = (uint8_t)((b0 >> 3) & 0x07u);
    out_hdr->flags       = (uint8_t)(b0 & 0x07u);
    out_hdr->rwnd        = frame[1];
    out_hdr->session_id  = uldp_get_be16(frame + 2);
    out_hdr->seq         = uldp_get_be16(frame + 4);
    out_hdr->ack         = uldp_get_be16(frame + 6);
    out_hdr->sack_mask   = uldp_get_be32(frame + 8);
    out_hdr->payload_len = payload_len;
    out_hdr->crc16       = wire_crc;

    return ULDP_OK;
}

#endif /* ULDP_WIRE_H */
