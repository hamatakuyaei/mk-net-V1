/**
 * @file uldp_config.h
 * @brief Compile-time configuration for ULDP (Ultra-Low-Latency Datagram Protocol).
 *
 * All memory used by a ULDP connection is statically bounded at compile time.
 * Supports both symmetric sizing (ULDP_WINDOW_SIZE / ULDP_MAX_PAYLOAD) and
 * asymmetric TX/RX sizing (ULDP_TX_* / ULDP_RX_*) — ideal for ESP32 <-> Server
 * links where ESP -> Server uplink traffic is much heavier than Server -> ESP downlink.
 *
 * Example ESP32 uplink-heavy build flags (~17.5 KB RAM/conn):
 *   -DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=1024
 *   -DULDP_RX_WINDOW_SIZE=4  -DULDP_RX_MAX_PAYLOAD=128
 *   -DULDP_CRC_TINY_TABLE
 *
 * Example Server receiving heavy ESP uplink (~17.5 KB RAM/client):
 *   -DULDP_TX_WINDOW_SIZE=4  -DULDP_TX_MAX_PAYLOAD=128
 *   -DULDP_RX_WINDOW_SIZE=16 -DULDP_RX_MAX_PAYLOAD=1024
 */

#ifndef ULDP_CONFIG_H
#define ULDP_CONFIG_H

/* Default symmetric fallbacks */
#ifndef ULDP_WINDOW_SIZE
#define ULDP_WINDOW_SIZE 16u
#endif

#ifndef ULDP_MAX_PAYLOAD
#define ULDP_MAX_PAYLOAD 1200u
#endif

/* Independent TX/RX sliding window sizes (must each be a power of 2 in [4, 32]) */
#ifndef ULDP_TX_WINDOW_SIZE
#define ULDP_TX_WINDOW_SIZE ULDP_WINDOW_SIZE
#endif

#ifndef ULDP_RX_WINDOW_SIZE
#define ULDP_RX_WINDOW_SIZE ULDP_WINDOW_SIZE
#endif

/* Independent TX/RX maximum payload sizes in bytes ([16, 65500]) */
#ifndef ULDP_TX_MAX_PAYLOAD
#define ULDP_TX_MAX_PAYLOAD ULDP_MAX_PAYLOAD
#endif

#ifndef ULDP_RX_MAX_PAYLOAD
#define ULDP_RX_MAX_PAYLOAD ULDP_MAX_PAYLOAD
#endif

/**
 * Define ULDP_CRC_TINY_TABLE to use a 32-byte nibble lookup table instead of
 * a 512-byte byte lookup table for CRC-16-CCITT (useful for flash-constrained MCUs).
 */
/* #define ULDP_CRC_TINY_TABLE */

/* Fixed protocol wire constants */
#define ULDP_PROTOCOL_VERSION 1u
#define ULDP_HEADER_SIZE      16u
#define ULDP_TX_WINDOW_MASK   (ULDP_TX_WINDOW_SIZE - 1u)
#define ULDP_RX_WINDOW_MASK   (ULDP_RX_WINDOW_SIZE - 1u)
#define ULDP_TX_MAX_FRAME     (ULDP_HEADER_SIZE + ULDP_TX_MAX_PAYLOAD)
#define ULDP_RX_MAX_FRAME     (ULDP_HEADER_SIZE + ULDP_RX_MAX_PAYLOAD)
#define ULDP_MAX_FRAME_SIZE   ((ULDP_TX_MAX_FRAME > ULDP_RX_MAX_FRAME) ? ULDP_TX_MAX_FRAME : ULDP_RX_MAX_FRAME)

/* Legacy alias kept for compatibility */
#define ULDP_WINDOW_MASK      ULDP_TX_WINDOW_MASK

/* Compile-time validation (C99 compatible) */
#if (ULDP_TX_WINDOW_SIZE < 4u) || (ULDP_TX_WINDOW_SIZE > 32u)
#error "ULDP_TX_WINDOW_SIZE must be between 4 and 32"
#endif

#if (ULDP_TX_WINDOW_SIZE & (ULDP_TX_WINDOW_SIZE - 1u)) != 0u
#error "ULDP_TX_WINDOW_SIZE must be a power of two (4, 8, 16, or 32)"
#endif

#if (ULDP_RX_WINDOW_SIZE < 4u) || (ULDP_RX_WINDOW_SIZE > 32u)
#error "ULDP_RX_WINDOW_SIZE must be between 4 and 32"
#endif

#if (ULDP_RX_WINDOW_SIZE & (ULDP_RX_WINDOW_SIZE - 1u)) != 0u
#error "ULDP_RX_WINDOW_SIZE must be a power of two (4, 8, 16, or 32)"
#endif

#if (ULDP_TX_MAX_PAYLOAD < 16u) || (ULDP_TX_MAX_PAYLOAD > 65500u)
#error "ULDP_TX_MAX_PAYLOAD must be between 16 and 65500 bytes"
#endif

#if (ULDP_RX_MAX_PAYLOAD < 16u) || (ULDP_RX_MAX_PAYLOAD > 65500u)
#error "ULDP_RX_MAX_PAYLOAD must be between 16 and 65500 bytes"
#endif

#endif /* ULDP_CONFIG_H */
