/**
 * @file uldp.h
 * @brief ULDP (Ultra-Low-Latency Datagram Protocol) core freestanding C99 API.
 *
 * Features:
 *   - Zero dynamic allocation (malloc-free), deterministic O(1) ring slots
 *   - Fixed 16-byte aligned wire header with embedded 32-bit SACK bitmap & CRC-16-CCITT
 *   - Strict in-order message delivery preserving message boundaries
 *   - Selective retransmission (1-RTT SACK fast-retransmit + adaptive integer-only RTO)
 *   - Lightweight receiver flow control (Rwnd + Zero-Window Probing) & optional AIMD cwnd
 *   - Zero-copy TX reservation (uldp_tx_alloc/commit) and RX peek/consume APIs
 *   - Transport-agnostic core with zero OS/floating-point dependencies
 */

#ifndef ULDP_H
#define ULDP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "uldp_config.h"

#ifdef __cplusplus
extern "C" {
#endif

/* --------------------------------------------------------------------------
 * Packet Types (3-bit wire field)
 * -------------------------------------------------------------------------- */
typedef enum {
    ULDP_PKT_DATA    = 0u, /* Reliable in-order data (can piggyback ACK/SACK) */
    ULDP_PKT_ACK     = 1u, /* Pure cumulative ACK + 32-bit SACK + Rwnd        */
    ULDP_PKT_SYN     = 2u, /* Handshake initiation + capability negotiation   */
    ULDP_PKT_SYN_ACK = 3u, /* Handshake response (1-RTT establishment)        */
    ULDP_PKT_FIN     = 4u, /* Graceful connection teardown                    */
    ULDP_PKT_PING    = 5u, /* Keepalive / RTT probe / Zero-Window Probe       */
    ULDP_PKT_PONG    = 6u, /* Probe echo carrying fresh Rwnd & ACK/SACK       */
    ULDP_PKT_RST     = 7u  /* Immediate connection reset                      */
} uldp_pkt_type_t;

/* --------------------------------------------------------------------------
 * Wire Header Flags (3-bit wire field)
 * -------------------------------------------------------------------------- */
#define ULDP_FLAG_NONE 0x00u
#define ULDP_FLAG_ACK  0x01u /* ack, sack_mask, and rwnd fields are valid     */
#define ULDP_FLAG_FAST 0x02u /* Request immediate ACK (bypass delayed ACK)    */
#define ULDP_FLAG_MORE 0x04u /* Optional app-level fragmentation continuation */

/* --------------------------------------------------------------------------
 * Error / Return Codes
 * -------------------------------------------------------------------------- */
typedef enum {
    ULDP_OK              =  0,
    ULDP_ERR_INVALID_ARG = -1,
    ULDP_ERR_STATE       = -2, /* Invalid connection state for operation      */
    ULDP_ERR_FULL        = -3, /* TX ring buffer is full (backpressure)       */
    ULDP_ERR_EMPTY       = -4, /* No in-order RX message ready                */
    ULDP_ERR_TOO_LARGE   = -5, /* Payload exceeds negotiated max payload      */
    ULDP_ERR_BUF_SMALL   = -6, /* Caller buffer too small for RX message      */
    ULDP_ERR_BAD_PACKET  = -7, /* Malformed header, wrong version, or bad CRC */
    ULDP_ERR_SESSION     = -8, /* Mismatched session ID                       */
    ULDP_ERR_IO          = -9, /* Underlying transport callback failed        */
    ULDP_ERR_TIMEOUT     = -10 /* Max retries or idle timeout exceeded        */
} uldp_err_t;

/* --------------------------------------------------------------------------
 * Connection States
 * -------------------------------------------------------------------------- */
typedef enum {
    ULDP_STATE_CLOSED      = 0,
    ULDP_STATE_LISTEN      = 1,
    ULDP_STATE_SYN_SENT    = 2,
    ULDP_STATE_SYN_RCVD    = 3,
    ULDP_STATE_ESTABLISHED = 4,
    ULDP_STATE_FIN_WAIT    = 5,
    ULDP_STATE_CLOSE_WAIT  = 6
} uldp_state_t;

/* --------------------------------------------------------------------------
 * Decoded Wire Header (for inspection / diagnostics)
 * -------------------------------------------------------------------------- */
typedef struct {
    uint8_t  version;
    uint8_t  type;
    uint8_t  flags;
    uint8_t  rwnd;
    uint16_t session_id;
    uint16_t seq;
    uint16_t ack;
    uint32_t sack_mask;
    uint16_t payload_len;
    uint16_t crc16;
} uldp_header_t;

/* --------------------------------------------------------------------------
 * Transport Output Callback
 * -------------------------------------------------------------------------- */

/**
 * Callback invoked by ULDP whenever a complete wire frame should be sent
 * over the underlying datagram transport (e.g. UDP sendto).
 *
 * @param user_ctx  Opaque pointer passed in uldp_init().
 * @param data      Pointer to the complete wire frame (header + payload).
 * @param len       Total frame length in bytes (ULDP_HEADER_SIZE .. ULDP_MAX_FRAME_SIZE).
 * @return          0 on success, negative value on transport error.
 */
typedef int (*uldp_send_fn)(void *user_ctx, const uint8_t *data, size_t len);

/* --------------------------------------------------------------------------
 * Runtime Configuration
 * -------------------------------------------------------------------------- */
typedef struct {
    uint32_t initial_rto_us;   /* Initial RTO before RTT measurement (default: 20000 us)   */
    uint32_t min_rto_us;       /* Minimum RTO floor (default: 5000 us; LAN: 1000 us)       */
    uint32_t max_rto_us;       /* Maximum RTO cap (default: 500000 us)                     */
    uint32_t ack_delay_us;     /* Delayed ACK timer (0 = immediate ACK, ultra-low latency) */
    uint32_t keepalive_us;     /* Send PING after this idle time (0 = disabled)            */
    uint32_t idle_timeout_us;  /* Close connection if peer silent this long (0 = disabled) */
    uint8_t  ack_every_n;      /* Coalesce in-order ACKs every N packets (1 = every pkt)   */
    uint8_t  fast_retx_thresh; /* SACKed packets after gap to trigger fast retx (1 or 2)   */
    uint8_t  max_retries;      /* Max transmissions per packet before timeout (def: 12)    */
    bool     nodelay;          /* 1.5x gentler RTO backoff + immediate ACK on FAST/OOO     */
    bool     congestion_ctrl;  /* Enable lightweight integer AIMD congestion window        */
    bool     allow_reconnect;  /* Allow LISTEN/ESTABLISHED server to accept new SYN        */
} uldp_config_t;

/* --------------------------------------------------------------------------
 * Runtime Statistics & Telemetry
 * -------------------------------------------------------------------------- */
typedef struct {
    uint32_t tx_packets;       /* Total wire frames transmitted (incl. control/retx) */
    uint32_t tx_data_packets;  /* Original DATA packets sent                         */
    uint32_t tx_fast_retx;     /* Selective fast retransmissions triggered by SACK   */
    uint32_t tx_rto_retx;      /* Timeout-driven selective retransmissions           */
    uint32_t tx_acks;          /* Pure ACK frames sent                               */
    uint32_t rx_packets;       /* Valid wire frames received                         */
    uint32_t rx_data_packets;  /* Unique DATA packets accepted                       */
    uint32_t rx_duplicates;    /* Duplicate DATA packets discarded                   */
    uint32_t rx_out_of_order;  /* Out-of-order DATA packets buffered                 */
    uint32_t rx_bad_crc;       /* Frames rejected due to CRC-16 mismatch             */
    uint32_t rx_dropped_win;   /* Frames dropped because outside receive window      */
    uint32_t zwp_sent;         /* Zero-window probes transmitted                     */
} uldp_stats_t;

/* --------------------------------------------------------------------------
 * Internal Slot Structures (exposed so uldp_conn_t can be statically sized)
 * -------------------------------------------------------------------------- */
typedef struct {
    uint8_t  frame[ULDP_TX_MAX_FRAME];
    uint16_t seq;
    uint16_t payload_len;
    uint32_t first_tx_us;
    uint32_t last_tx_us;
    uint32_t rto_us;
    uint8_t  flags;
    uint8_t  tx_count;
    uint8_t  state;
} uldp_tx_slot_t;

typedef struct {
    uint8_t  payload[ULDP_RX_MAX_PAYLOAD];
    uint16_t seq;
    uint16_t payload_len;
    uint8_t  flags;
    uint8_t  occupied;
} uldp_rx_slot_t;

/* --------------------------------------------------------------------------
 * Connection Context (Zero-malloc, fixed-size flat struct)
 * -------------------------------------------------------------------------- */
typedef struct {
    /* Configuration and I/O callback */
    uldp_config_t cfg;
    uldp_send_fn  send_cb;
    void         *user_ctx;

    /* Session & state */
    uldp_state_t state;
    uint16_t     session_id;
    uint16_t     peer_max_payload;
    uint8_t      peer_max_window;

    /* TX sliding window state */
    uint16_t snd_una;
    uint16_t snd_nxt;
    uint16_t snd_alloc;
    uint8_t  peer_rwnd;
    bool     tx_reserved;
    uint16_t tx_reserved_cap;

    /* RX sliding window state */
    uint16_t rcv_read;
    uint16_t rcv_nxt;

    /* Integer-only RTT / RTO estimator (microseconds, RFC 6298) */
    bool     rtt_valid;
    uint32_t srtt_us;
    uint32_t rttvar_us;
    uint32_t rto_us;

    /* Lightweight AIMD congestion control (scaled by 256 for fixed-point) */
    uint16_t cwnd_q8;          /* cwnd in packets * 256                          */
    uint16_t ssthresh;         /* Slow-start threshold in packets                */
    uint16_t recovery_seq;     /* High-water seq for once-per-RTT fast recovery  */
    bool     in_recovery;

    /* Timers & control state */
    uint32_t last_rx_us;
    uint32_t last_tx_us;
    uint32_t ctrl_tx_us;       /* Last SYN / SYN_ACK / FIN transmission time     */
    uint32_t ctrl_rto_us;
    uint8_t  ctrl_retries;
    uint16_t fin_seq;
    bool     fin_acked;
    bool     fin_rcvd;

    bool     ack_pending;
    bool     ack_immediate;
    uint8_t  rx_unacked_cnt;
    uint32_t ack_deadline_us;

    uint32_t zwp_last_us;
    uint32_t zwp_interval_us;

    /* Diagnostics */
    uldp_stats_t stats;

    /* Fixed-size statically allocated ring buffers (independent TX/RX sizing) */
    uldp_tx_slot_t tx_slots[ULDP_TX_WINDOW_SIZE];
    uldp_rx_slot_t rx_slots[ULDP_RX_WINDOW_SIZE];
} uldp_conn_t;

/* --------------------------------------------------------------------------
 * Configuration Presets & Lifecycle
 * -------------------------------------------------------------------------- */

/** Balanced high-reliability + low-latency defaults (Wi-Fi / IoT / general UDP). */
void uldp_config_default(uldp_config_t *cfg);

/** Ultra-low-latency preset (wired LAN / robotics / 1kHz control loops). */
void uldp_config_low_latency(uldp_config_t *cfg);

/** ESP32 Wi-Fi uplink-heavy sender preset (ESP -> Server high volume, immediate cmd ACK). */
void uldp_config_esp_uplink(uldp_config_t *cfg);

/** Server preset for receiving high-volume ESP Wi-Fi uplinks (coalesced ACKs, auto-reconnect). */
void uldp_config_server_uplink_rx(uldp_config_t *cfg);

/** ESP32 (original) 100 Hz real-time sensor preset (immediate ACK + 1-gap SACK fast retx). */
void uldp_config_esp32_100hz(uldp_config_t *cfg);

/** Server preset paired with ESP32 100 Hz real-time sensors (0-delay ACK + auto-reconnect). */
void uldp_config_server_100hz(uldp_config_t *cfg);

/** Initialize a connection context (zeroes internal rings; no heap allocation). */
uldp_err_t uldp_init(uldp_conn_t *conn, const uldp_config_t *cfg,
                     uldp_send_fn send_cb, void *user_ctx);

/** Initiate 1-RTT client handshake (CLOSED -> SYN_SENT). */
uldp_err_t uldp_connect(uldp_conn_t *conn, uint16_t session_id,
                        uint16_t initial_seq, uint32_t now_us);

/** Prepare server to accept an incoming SYN (CLOSED -> LISTEN). */
uldp_err_t uldp_listen(uldp_conn_t *conn, uint16_t initial_seq);

/**
 * 0-RTT pre-shared session open (CLOSED -> ESTABLISHED immediately).
 * Ideal for dedicated embedded/robotics links with known session_id.
 */
uldp_err_t uldp_open_static(uldp_conn_t *conn, uint16_t session_id, uint32_t now_us);

/** Initiate graceful close (ESTABLISHED -> FIN_WAIT). */
uldp_err_t uldp_close(uldp_conn_t *conn, uint32_t now_us);

/** Immediately abort connection by sending RST and transitioning to CLOSED. */
void uldp_abort(uldp_conn_t *conn);

/* --------------------------------------------------------------------------
 * Transmit API (Standard & Zero-Copy)
 * -------------------------------------------------------------------------- */

/** Queue and immediately attempt to send a reliable in-order message. */
uldp_err_t uldp_send(uldp_conn_t *conn, const uint8_t *payload, uint16_t len,
                     uint8_t flags, uint32_t now_us);

/**
 * Zero-copy TX step 1: reserve the next TX slot payload buffer directly.
 * Caller writes payload directly into the returned pointer, then calls
 * uldp_tx_commit() (or uldp_tx_abort()).
 */
uint8_t *uldp_tx_alloc(uldp_conn_t *conn, uint16_t max_len, uint16_t *out_cap);

/** Zero-copy TX step 2: commit the written payload and transmit if window allows. */
uldp_err_t uldp_tx_commit(uldp_conn_t *conn, uint16_t actual_len,
                          uint8_t flags, uint32_t now_us);

/** Cancel an active zero-copy TX reservation from uldp_tx_alloc(). */
void uldp_tx_abort(uldp_conn_t *conn);

/** Number of free TX queue slots currently available for sending. */
uint16_t uldp_tx_available(const uldp_conn_t *conn);

/** Number of packets currently queued or unacknowledged in flight. */
uint16_t uldp_tx_in_flight(const uldp_conn_t *conn);

/* --------------------------------------------------------------------------
 * Receive API (Standard & Zero-Copy)
 * -------------------------------------------------------------------------- */

/** Copy the next in-order message into caller buffer and free its RX slot. */
uldp_err_t uldp_recv(uldp_conn_t *conn, uint8_t *buf, uint16_t buf_cap,
                     uint16_t *out_len, uint8_t *out_flags);

/**
 * Zero-copy RX step 1: peek pointer to the next in-order message payload.
 * Returns NULL if no contiguous in-order message is ready.
 */
const uint8_t *uldp_rx_peek(const uldp_conn_t *conn, uint16_t *out_len,
                            uint8_t *out_flags);

/** Zero-copy RX step 2: release the peeked slot and open receiver window. */
void uldp_rx_consume(uldp_conn_t *conn);

/** Number of contiguous in-order messages ready for immediate reading. */
uint16_t uldp_rx_available(const uldp_conn_t *conn);

/* --------------------------------------------------------------------------
 * Event-Loop / Engine Driving
 * -------------------------------------------------------------------------- */

/** Feed one received wire datagram (e.g. from UDP recvfrom) into ULDP. */
uldp_err_t uldp_input(uldp_conn_t *conn, const uint8_t *frame, size_t len,
                      uint32_t now_us);

/**
 * Advance protocol timers (RTO retransmission, delayed ACK, ZWP, keepalive).
 * Call periodically or after sleeping for uldp_next_tick_us().
 */
uldp_err_t uldp_tick(uldp_conn_t *conn, uint32_t now_us);

/** Force-flush any pending ACK and queued TX packets permitted by the window. */
uldp_err_t uldp_flush(uldp_conn_t *conn, uint32_t now_us);

/**
 * Compute exact microseconds until the next protocol timer event.
 * Returns 0 if uldp_tick() should run immediately, or a large value if idle.
 * Ideal for Linux poll()/epoll_wait() timeouts and MCU sleep timers.
 */
uint32_t uldp_next_tick_us(const uldp_conn_t *conn, uint32_t now_us);

/* --------------------------------------------------------------------------
 * State & Diagnostics
 * -------------------------------------------------------------------------- */

uldp_state_t uldp_get_state(const uldp_conn_t *conn);
void         uldp_get_stats(const uldp_conn_t *conn, uldp_stats_t *out_stats);
uint32_t     uldp_get_rtt_us(const uldp_conn_t *conn);
uint32_t     uldp_get_rto_us(const uldp_conn_t *conn);
uint16_t     uldp_get_max_payload(const uldp_conn_t *conn);

/** Exposed CRC-16-CCITT utility (poly 0x1021, init 0xFFFF) for diagnostics/tests. */
uint16_t uldp_crc16(const uint8_t *data, size_t len);

/** Decode and verify a wire frame header (does not mutate connection state). */
uldp_err_t uldp_decode_frame(const uint8_t *frame, size_t len, uldp_header_t *out_hdr);

#ifdef __cplusplus
}
#endif

#endif /* ULDP_H */
