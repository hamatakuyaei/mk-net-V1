/**
 * @file uldp.c
 * @brief ULDP (Ultra-Low-Latency Datagram Protocol) core freestanding C99 engine.
 *
 * Zero dynamic allocation, zero OS dependencies, zero floating-point arithmetic.
 */

#include "uldp.h"
#include "uldp_crc.h"
#include "uldp_wire.h"

#include <string.h>

/* --------------------------------------------------------------------------
 * Internal Constants & Helpers
 * -------------------------------------------------------------------------- */
#define ULDP_TX_EMPTY     0u
#define ULDP_TX_QUEUED    1u
#define ULDP_TX_IN_FLIGHT 2u
#define ULDP_TX_SACKED    3u

#define ULDP_CAP_PAYLOAD_LEN 4u
#define ULDP_IDLE_POLL_US    1000000u /* 1 second fallback when fully idle */

/* RFC 1982 16-bit serial number arithmetic */
static inline int16_t uldp_seq_diff(uint16_t a, uint16_t b) {
    return (int16_t)(uint16_t)(a - b);
}

static inline bool uldp_seq_lt(uint16_t a, uint16_t b) {
    return uldp_seq_diff(a, b) < 0;
}

static inline bool uldp_seq_gt(uint16_t a, uint16_t b) {
    return uldp_seq_diff(a, b) > 0;
}

static inline bool uldp_seq_ge(uint16_t a, uint16_t b) {
    return uldp_seq_diff(a, b) >= 0;
}

/* 32-bit wrapping-safe microsecond timestamp arithmetic */
static inline int32_t uldp_time_diff(uint32_t a, uint32_t b) {
    return (int32_t)(uint32_t)(a - b);
}

static inline bool uldp_time_reached(uint32_t now, uint32_t target) {
    return uldp_time_diff(now, target) >= 0;
}

static inline uint32_t uldp_clamp_u32(uint32_t v, uint32_t lo, uint32_t hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static inline uint8_t uldp_local_rwnd(const uldp_conn_t *conn) {
    uint16_t unread = (uint16_t)(conn->rcv_nxt - conn->rcv_read);
    if (unread >= ULDP_RX_WINDOW_SIZE) {
        return 0u;
    }
    return (uint8_t)(ULDP_RX_WINDOW_SIZE - unread);
}

static uint32_t uldp_build_sack_mask(const uldp_conn_t *conn) {
    uint32_t mask = 0u;
    uint16_t rwnd = uldp_local_rwnd(conn);
    for (uint16_t offset = 1u; offset < rwnd && offset <= 32u; offset++) {
        uint16_t s = (uint16_t)(conn->rcv_nxt + offset);
        const uldp_rx_slot_t *slot = &conn->rx_slots[s & ULDP_RX_WINDOW_MASK];
        if (slot->occupied && slot->seq == s) {
            mask |= ((uint32_t)1u << (offset - 1u));
        }
    }
    return mask;
}

static uint16_t uldp_effective_window(const uldp_conn_t *conn) {
    uint16_t win = conn->peer_rwnd;
    if (win > ULDP_TX_WINDOW_SIZE) {
        win = ULDP_TX_WINDOW_SIZE;
    }
    if (win > conn->peer_max_window) {
        win = conn->peer_max_window;
    }
    if (conn->cfg.congestion_ctrl) {
        uint16_t cwnd = (uint16_t)(conn->cwnd_q8 >> 8);
        if (cwnd < 1u) {
            cwnd = 1u;
        }
        if (cwnd < win) {
            win = cwnd;
        }
    }
    return win;
}

/* --------------------------------------------------------------------------
 * Integer-Only RFC 6298 RTT / RTO Estimator
 * -------------------------------------------------------------------------- */
static void uldp_update_rtt(uldp_conn_t *conn, uint32_t sample_us) {
    /* Guard against zero or absurdly huge wrap/clock spikes */
    if (sample_us == 0u) {
        sample_us = 1u;
    }
    if (sample_us > 10000000u) {
        sample_us = 10000000u;
    }

    if (!conn->rtt_valid) {
        conn->srtt_us   = sample_us;
        conn->rttvar_us = sample_us >> 1;
        conn->rtt_valid = true;
    } else {
        uint32_t err = (sample_us > conn->srtt_us)
                           ? (sample_us - conn->srtt_us)
                           : (conn->srtt_us - sample_us);
        /* RTTVAR = (3/4)*RTTVAR + (1/4)*|SRTT - R| */
        conn->rttvar_us = conn->rttvar_us - (conn->rttvar_us >> 2) + (err >> 2);
        /* SRTT   = (7/8)*SRTT   + (1/8)*R */
        conn->srtt_us   = conn->srtt_us - (conn->srtt_us >> 3) + (sample_us >> 3);
    }

    uint32_t rto = conn->srtt_us + (conn->rttvar_us << 2);
    conn->rto_us = uldp_clamp_u32(rto, conn->cfg.min_rto_us, conn->cfg.max_rto_us);
}

static uint32_t uldp_backoff_rto(const uldp_conn_t *conn, uint32_t cur_rto) {
    uint32_t next;
    if (conn->cfg.nodelay) {
        /* 1.5x gentler backoff for ultra-low tail latency */
        next = cur_rto + (cur_rto >> 1);
    } else {
        /* Standard 2.0x exponential backoff */
        next = cur_rto << 1;
    }
    if (next <= cur_rto) {
        next = conn->cfg.max_rto_us;
    }
    return uldp_clamp_u32(next, conn->cfg.min_rto_us, conn->cfg.max_rto_us);
}

/* --------------------------------------------------------------------------
 * Lightweight Integer AIMD Congestion Control
 * -------------------------------------------------------------------------- */
static void uldp_cc_on_ack(uldp_conn_t *conn, uint16_t acked_pkts) {
    if (!conn->cfg.congestion_ctrl || acked_pkts == 0u) {
        return;
    }

    if (conn->in_recovery && uldp_seq_ge(conn->snd_una, conn->recovery_seq)) {
        conn->in_recovery = false;
    }

    uint16_t max_cwnd_q8 = (uint16_t)((uint16_t)ULDP_TX_WINDOW_SIZE << 8);
    uint16_t cwnd_pkts = (uint16_t)(conn->cwnd_q8 >> 8);
    if (cwnd_pkts < 1u) {
        cwnd_pkts = 1u;
    }

    if (cwnd_pkts < conn->ssthresh) {
        /* Slow start: +1 packet per ACKed packet */
        uint32_t grown = (uint32_t)conn->cwnd_q8 + ((uint32_t)acked_pkts << 8);
        conn->cwnd_q8 = (grown > max_cwnd_q8) ? max_cwnd_q8 : (uint16_t)grown;
    } else {
        /* Congestion avoidance: +1/cwnd per ACKed packet */
        uint32_t inc = ((uint32_t)acked_pkts << 8) / cwnd_pkts;
        if (inc == 0u) {
            inc = 1u;
        }
        uint32_t grown = (uint32_t)conn->cwnd_q8 + inc;
        conn->cwnd_q8 = (grown > max_cwnd_q8) ? max_cwnd_q8 : (uint16_t)grown;
    }
}

static void uldp_cc_on_fast_retx(uldp_conn_t *conn) {
    if (!conn->cfg.congestion_ctrl || conn->in_recovery) {
        return;
    }
    conn->in_recovery  = true;
    conn->recovery_seq = conn->snd_nxt;

    /* Gentle 0.75x reduction (wireless/IoT friendly) with floor of 2 packets */
    uint16_t cwnd_pkts = (uint16_t)(conn->cwnd_q8 >> 8);
    uint16_t reduced = (uint16_t)((cwnd_pkts * 3u) >> 2);
    if (reduced < 2u) {
        reduced = 2u;
    }
    conn->ssthresh = reduced;
    conn->cwnd_q8  = (uint16_t)(reduced << 8);
}

static void uldp_cc_on_timeout(uldp_conn_t *conn) {
    if (!conn->cfg.congestion_ctrl) {
        return;
    }
    conn->in_recovery = false;
    uint16_t cwnd_pkts = (uint16_t)(conn->cwnd_q8 >> 8);
    uint16_t reduced = (uint16_t)(cwnd_pkts >> 1);
    if (reduced < 2u) {
        reduced = 2u;
    }
    conn->ssthresh = reduced;
    conn->cwnd_q8  = (uint16_t)(reduced << 8);
}

/* --------------------------------------------------------------------------
 * Low-Level Frame Transmission Helpers
 * -------------------------------------------------------------------------- */
static uldp_err_t uldp_send_ctrl(uldp_conn_t *conn, uldp_pkt_type_t type,
                                 uint8_t flags, uint16_t seq,
                                 const uint8_t *payload, uint16_t payload_len,
                                 uint32_t now_us) {
    uint8_t buf[ULDP_HEADER_SIZE + ULDP_CAP_PAYLOAD_LEN];
    if (payload_len > ULDP_CAP_PAYLOAD_LEN) {
        return ULDP_ERR_INVALID_ARG;
    }

    uldp_header_t hdr;
    hdr.version     = ULDP_PROTOCOL_VERSION;
    hdr.type        = (uint8_t)type;
    hdr.flags       = flags;
    hdr.rwnd        = uldp_local_rwnd(conn);
    hdr.session_id  = conn->session_id;
    hdr.seq         = seq;
    hdr.ack         = conn->rcv_nxt;
    hdr.sack_mask   = (flags & ULDP_FLAG_ACK) ? uldp_build_sack_mask(conn) : 0u;
    hdr.payload_len = payload_len;
    hdr.crc16       = 0u;

    if (payload_len > 0u && payload) {
        memcpy(buf + ULDP_HEADER_SIZE, payload, payload_len);
    }

    uldp_wire_encode_inplace(buf, &hdr);

    int rc = conn->send_cb(conn->user_ctx, buf, (size_t)ULDP_HEADER_SIZE + payload_len);
    if (rc < 0) {
        return ULDP_ERR_IO;
    }

    conn->stats.tx_packets++;
    conn->last_tx_us = now_us;
    if (flags & ULDP_FLAG_ACK) {
        conn->ack_pending    = false;
        conn->ack_immediate  = false;
        conn->rx_unacked_cnt = 0u;
    }
    return ULDP_OK;
}

static uldp_err_t uldp_send_ack_now(uldp_conn_t *conn, uint32_t now_us) {
    uldp_err_t err = uldp_send_ctrl(conn, ULDP_PKT_ACK, ULDP_FLAG_ACK,
                                    conn->snd_nxt, NULL, 0u, now_us);
    if (err == ULDP_OK) {
        conn->stats.tx_acks++;
    }
    return err;
}

static uldp_err_t uldp_send_cap_frame(uldp_conn_t *conn, uldp_pkt_type_t type,
                                      uint8_t flags, uint16_t seq, uint32_t now_us) {
    /* Advertise our LOCAL RECEIVE capacity so peer bounds its TX accordingly */
    uint8_t cap[ULDP_CAP_PAYLOAD_LEN];
    uldp_put_be16(cap, (uint16_t)ULDP_RX_MAX_PAYLOAD);
    cap[2] = (uint8_t)ULDP_RX_WINDOW_SIZE;
    cap[3] = 0u;
    return uldp_send_ctrl(conn, type, flags, seq, cap, ULDP_CAP_PAYLOAD_LEN, now_us);
}

static void uldp_parse_cap_payload(uldp_conn_t *conn, const uint8_t *payload, uint16_t len) {
    if (len >= ULDP_CAP_PAYLOAD_LEN) {
        uint16_t peer_rx_mp  = uldp_get_be16(payload);
        uint8_t  peer_rx_win = payload[2];
        if (peer_rx_mp >= 16u && peer_rx_mp < conn->peer_max_payload) {
            conn->peer_max_payload = peer_rx_mp;
        }
        if (peer_rx_win >= 4u && peer_rx_win <= 32u && peer_rx_win < conn->peer_max_window) {
            conn->peer_max_window = peer_rx_win;
        }
    }
}

static uldp_err_t uldp_transmit_data_slot(uldp_conn_t *conn, uldp_tx_slot_t *slot,
                                          uint32_t now_us) {
    uldp_header_t hdr;
    hdr.version     = ULDP_PROTOCOL_VERSION;
    hdr.type        = (uint8_t)ULDP_PKT_DATA;
    hdr.flags       = (uint8_t)((slot->flags & (ULDP_FLAG_FAST | ULDP_FLAG_MORE)) | ULDP_FLAG_ACK);
    hdr.rwnd        = uldp_local_rwnd(conn);
    hdr.session_id  = conn->session_id;
    hdr.seq         = slot->seq;
    hdr.ack         = conn->rcv_nxt;
    hdr.sack_mask   = uldp_build_sack_mask(conn);
    hdr.payload_len = slot->payload_len;
    hdr.crc16       = 0u;

    /* Encode header in-place directly before payload (zero copy) */
    uldp_wire_encode_inplace(slot->frame, &hdr);

    int rc = conn->send_cb(conn->user_ctx, slot->frame,
                           (size_t)ULDP_HEADER_SIZE + slot->payload_len);
    if (rc < 0) {
        return ULDP_ERR_IO;
    }

    conn->stats.tx_packets++;
    conn->last_tx_us     = now_us;
    conn->ack_pending    = false;
    conn->ack_immediate  = false;
    conn->rx_unacked_cnt = 0u;
    return ULDP_OK;
}

static uldp_err_t uldp_flush_tx_queue(uldp_conn_t *conn, uint32_t now_us) {
    if (conn->state != ULDP_STATE_ESTABLISHED &&
        conn->state != ULDP_STATE_FIN_WAIT &&
        conn->state != ULDP_STATE_CLOSE_WAIT) {
        return ULDP_OK;
    }

    uint16_t eff_win = uldp_effective_window(conn);

    while (uldp_seq_lt(conn->snd_nxt, conn->snd_alloc)) {
        uint16_t in_flight = (uint16_t)(conn->snd_nxt - conn->snd_una);
        if (in_flight >= eff_win) {
            break;
        }

        uldp_tx_slot_t *slot = &conn->tx_slots[conn->snd_nxt & ULDP_TX_WINDOW_MASK];
        if (slot->state != ULDP_TX_QUEUED) {
            break;
        }

        uldp_err_t err = uldp_transmit_data_slot(conn, slot, now_us);
        if (err != ULDP_OK) {
            return err;
        }

        slot->state       = ULDP_TX_IN_FLIGHT;
        slot->first_tx_us = now_us;
        slot->last_tx_us  = now_us;
        slot->rto_us      = conn->rto_us;
        slot->tx_count    = 1u;
        conn->stats.tx_data_packets++;
        conn->snd_nxt     = (uint16_t)(conn->snd_nxt + 1u);
    }

    return ULDP_OK;
}

static void uldp_schedule_ack(uldp_conn_t *conn, bool immediate, uint32_t now_us) {
    bool was_pending = conn->ack_pending;
    conn->ack_pending = true;
    if (immediate) {
        conn->ack_immediate   = true;
        conn->ack_deadline_us = now_us;
    } else if (!was_pending && !conn->ack_immediate) {
        uint32_t delay = conn->cfg.ack_delay_us;
        if (delay == 0u) {
            delay = conn->cfg.min_rto_us >> 2;
            if (delay < 500u) delay = 500u;
        }
        conn->ack_deadline_us = now_us + delay;
    }
}

/* --------------------------------------------------------------------------
 * ACK / SACK Processing & Selective Fast Retransmit
 * -------------------------------------------------------------------------- */
static uldp_err_t uldp_process_ack(uldp_conn_t *conn, const uldp_header_t *hdr,
                                   uint32_t now_us) {
    /* Ignore out-of-range / stale ACKs */
    if (uldp_seq_lt(hdr->ack, conn->snd_una) || uldp_seq_gt(hdr->ack, conn->snd_nxt)) {
        return ULDP_OK;
    }

    uint16_t newly_acked = 0u;

    /* 1. Process cumulative ACK: free all slots strictly before hdr->ack */
    while (uldp_seq_lt(conn->snd_una, hdr->ack)) {
        uldp_tx_slot_t *slot = &conn->tx_slots[conn->snd_una & ULDP_TX_WINDOW_MASK];
        if (slot->state == ULDP_TX_IN_FLIGHT && slot->tx_count == 1u) {
            /* Karn's algorithm: only measure RTT on non-retransmitted packets */
            uint32_t sample = (uint32_t)uldp_time_diff(now_us, slot->first_tx_us);
            uldp_update_rtt(conn, sample);
        }
        slot->state = ULDP_TX_EMPTY;
        conn->snd_una = (uint16_t)(conn->snd_una + 1u);
        newly_acked++;
    }

    /* 2. Process 32-bit SACK bitmap */
    bool     has_higher_sack = false;
    uint16_t highest_sacked  = hdr->ack;

    if (hdr->sack_mask != 0u) {
        for (uint16_t bit = 0u; bit < 32u; bit++) {
            if ((hdr->sack_mask & ((uint32_t)1u << bit)) == 0u) {
                continue;
            }
            uint16_t s = (uint16_t)(hdr->ack + 1u + bit);
            if (!uldp_seq_lt(s, conn->snd_nxt)) {
                break;
            }
            uldp_tx_slot_t *slot = &conn->tx_slots[s & ULDP_TX_WINDOW_MASK];
            if (slot->state == ULDP_TX_IN_FLIGHT) {
                if (slot->tx_count == 1u) {
                    uint32_t sample = (uint32_t)uldp_time_diff(now_us, slot->first_tx_us);
                    uldp_update_rtt(conn, sample);
                }
                slot->state = ULDP_TX_SACKED;
                newly_acked++;
            }
            if (slot->state == ULDP_TX_SACKED) {
                highest_sacked  = s;
                has_higher_sack = true;
            }
        }
    }

    /* 3. Update peer receiver window & reset ZWP timer/backoff */
    uint8_t prev_peer_rwnd = conn->peer_rwnd;
    conn->peer_rwnd = hdr->rwnd;
    if (conn->peer_rwnd > 0u) {
        conn->zwp_interval_us = conn->cfg.min_rto_us;
    } else if (prev_peer_rwnd > 0u) {
        conn->zwp_last_us     = now_us;
        conn->zwp_interval_us = conn->cfg.min_rto_us;
    }

    /* 4. Congestion control window growth */
    if (newly_acked > 0u) {
        uldp_cc_on_ack(conn, newly_acked);
    }

    /* 5. SACK-driven Selective Fast Retransmit */
    if (has_higher_sack && uldp_seq_lt(conn->snd_una, highest_sacked)) {
        uint8_t thresh = conn->cfg.fast_retx_thresh;
        if (thresh < 1u) {
            thresh = 1u;
        }

        /* Minimum cooldown between consecutive fast-retransmits of the SAME packet */
        uint32_t retx_gap_us = conn->rtt_valid ? conn->srtt_us : (conn->rto_us >> 1);
        if (retx_gap_us < (conn->cfg.min_rto_us >> 1)) {
            retx_gap_us = conn->cfg.min_rto_us >> 1;
        }

        bool triggered_cc = false;
        for (uint16_t s = conn->snd_una; uldp_seq_lt(s, highest_sacked); s = (uint16_t)(s + 1u)) {
            uldp_tx_slot_t *slot = &conn->tx_slots[s & ULDP_TX_WINDOW_MASK];
            if (slot->state != ULDP_TX_IN_FLIGHT) {
                continue;
            }

            /* Count how many packets strictly after s are already SACKed */
            uint16_t sacked_after = 0u;
            for (uint16_t t = (uint16_t)(s + 1u); uldp_seq_lt(t, conn->snd_nxt); t = (uint16_t)(t + 1u)) {
                if (conn->tx_slots[t & ULDP_TX_WINDOW_MASK].state == ULDP_TX_SACKED) {
                    sacked_after++;
                    if (sacked_after >= thresh) {
                        break;
                    }
                }
            }

            if (sacked_after >= thresh) {
                bool allowed = (slot->tx_count == 1u) ||
                               (uldp_time_diff(now_us, slot->last_tx_us) >= (int32_t)retx_gap_us);
                if (allowed) {
                    if (slot->tx_count >= conn->cfg.max_retries) {
                        conn->state = ULDP_STATE_CLOSED;
                        return ULDP_ERR_TIMEOUT;
                    }
                    uldp_err_t err = uldp_transmit_data_slot(conn, slot, now_us);
                    if (err != ULDP_OK) {
                        return err;
                    }
                    slot->last_tx_us = now_us;
                    slot->tx_count++;
                    conn->stats.tx_fast_retx++;
                    if (!triggered_cc) {
                        uldp_cc_on_fast_retx(conn);
                        triggered_cc = true;
                    }
                }
            }
        }
    }

    /* 6. Transmit any newly unblocked queued packets */
    return uldp_flush_tx_queue(conn, now_us);
}

/* --------------------------------------------------------------------------
 * DATA Frame Reception & In-Order Reassembly
 * -------------------------------------------------------------------------- */
static uldp_err_t uldp_process_data(uldp_conn_t *conn, const uldp_header_t *hdr,
                                    const uint8_t *payload, uint32_t now_us) {
    if (hdr->payload_len > ULDP_RX_MAX_PAYLOAD) {
        return ULDP_ERR_TOO_LARGE;
    }

    uint16_t seq = hdr->seq;

    /* Duplicate of already-delivered/in-order sequence */
    if (uldp_seq_lt(seq, conn->rcv_nxt)) {
        conn->stats.rx_duplicates++;
        uldp_schedule_ack(conn, true, now_us);
        return ULDP_OK;
    }

    /* Outside receive window [rcv_nxt, rcv_read + ULDP_RX_WINDOW_SIZE) */
    uint16_t win_end = (uint16_t)(conn->rcv_read + ULDP_RX_WINDOW_SIZE);
    if (uldp_seq_ge(seq, win_end)) {
        conn->stats.rx_dropped_win++;
        uldp_schedule_ack(conn, true, now_us);
        return ULDP_OK;
    }

    uldp_rx_slot_t *slot = &conn->rx_slots[seq & ULDP_RX_WINDOW_MASK];

    /* Duplicate out-of-order packet */
    if (slot->occupied && slot->seq == seq) {
        conn->stats.rx_duplicates++;
        uldp_schedule_ack(conn, true, now_us);
        return ULDP_OK;
    }

    /* Store payload into O(1) indexed RX slot */
    if (hdr->payload_len > 0u) {
        memcpy(slot->payload, payload, hdr->payload_len);
    }
    slot->seq         = seq;
    slot->payload_len = hdr->payload_len;
    slot->flags       = hdr->flags;
    slot->occupied    = 1u;
    conn->stats.rx_data_packets++;

    if (seq == conn->rcv_nxt) {
        /* Advance rcv_nxt across all contiguous buffered packets */
        while (true) {
            uint16_t unread = (uint16_t)(conn->rcv_nxt - conn->rcv_read);
            if (unread >= ULDP_RX_WINDOW_SIZE) {
                break;
            }
            uldp_rx_slot_t *next_slot = &conn->rx_slots[conn->rcv_nxt & ULDP_RX_WINDOW_MASK];
            if (!next_slot->occupied || next_slot->seq != conn->rcv_nxt) {
                break;
            }
            conn->rcv_nxt = (uint16_t)(conn->rcv_nxt + 1u);
        }

        if (conn->rx_unacked_cnt < 255u) {
            conn->rx_unacked_cnt++;
        }

        uint8_t ack_n = (conn->cfg.ack_every_n == 0u) ? 1u : conn->cfg.ack_every_n;
        bool fast = ((hdr->flags & ULDP_FLAG_FAST) != 0u) ||
                    (conn->rx_unacked_cnt >= ack_n &&
                     (ack_n > 1u || conn->cfg.ack_delay_us == 0u));
        uldp_schedule_ack(conn, fast, now_us);
    } else {
        /* Out-of-order packet: ALWAYS trigger immediate SACK for 1-RTT fast recovery */
        conn->stats.rx_out_of_order++;
        uldp_schedule_ack(conn, true, now_us);
    }

    return ULDP_OK;
}

/* --------------------------------------------------------------------------
 * Public Configuration Presets & Initialization
 * -------------------------------------------------------------------------- */
void uldp_config_default(uldp_config_t *cfg) {
    if (!cfg) return;
    memset(cfg, 0, sizeof(*cfg));
    cfg->initial_rto_us   = 20000u;   /* 20 ms initial RTO */
    cfg->min_rto_us       = 5000u;    /* 5 ms minimum RTO */
    cfg->max_rto_us       = 500000u;  /* 500 ms max RTO */
    cfg->ack_delay_us     = 0u;       /* Immediate ACK by default for low latency */
    cfg->keepalive_us     = 1000000u; /* 1 s keepalive */
    cfg->idle_timeout_us  = 5000000u; /* 5 s dead peer detection */
    cfg->ack_every_n      = 1u;       /* ACK every in-order packet */
    cfg->fast_retx_thresh = 2u;       /* 2 SACKed packets (Wi-Fi reordering tolerant) */
    cfg->max_retries      = 12u;
    cfg->nodelay          = true;
    cfg->congestion_ctrl  = true;
    cfg->allow_reconnect  = false;
}

void uldp_config_low_latency(uldp_config_t *cfg) {
    uldp_config_default(cfg);
    if (!cfg) return;
    cfg->initial_rto_us   = 5000u;    /* 5 ms initial RTO */
    cfg->min_rto_us       = 1000u;    /* 1 ms minimum RTO (wired LAN / robotics) */
    cfg->max_rto_us       = 100000u;  /* 100 ms max RTO */
    cfg->ack_delay_us     = 0u;       /* Zero ACK delay */
    cfg->keepalive_us     = 250000u;  /* 250 ms keepalive */
    cfg->idle_timeout_us  = 1500000u; /* 1.5 s dead peer detection */
    cfg->ack_every_n      = 1u;
    cfg->fast_retx_thresh = 1u;       /* Immediate fast retransmit on first gap */
    cfg->max_retries      = 15u;
    cfg->nodelay          = true;
    cfg->congestion_ctrl  = false;    /* Fixed full window for dedicated control links */
}

void uldp_config_esp_uplink(uldp_config_t *cfg) {
    uldp_config_default(cfg);
    if (!cfg) return;
    /* Tuned for ESP32 Wi-Fi (high-volume ESP -> Server, sparse Server -> ESP cmds) */
    cfg->initial_rto_us   = 25000u;   /* 25 ms initial RTO for Wi-Fi jitter */
    cfg->min_rto_us       = 8000u;    /* 8 ms RTO floor (avoids Wi-Fi spurious retx) */
    cfg->max_rto_us       = 300000u;  /* 300 ms max RTO */
    cfg->ack_delay_us     = 0u;       /* Immediately ACK sparse server commands */
    cfg->keepalive_us     = 1000000u; /* 1 s keepalive */
    cfg->idle_timeout_us  = 5000000u; /* 5 s link loss detection */
    cfg->ack_every_n      = 1u;
    cfg->fast_retx_thresh = 2u;       /* Wi-Fi reordering tolerant */
    cfg->max_retries      = 15u;
    cfg->nodelay          = true;     /* 1.5x gentler RTO backoff on Wi-Fi bursts */
    cfg->congestion_ctrl  = true;     /* Gentle 0.75x wireless-friendly AIMD */
    cfg->allow_reconnect  = false;
}

void uldp_config_server_uplink_rx(uldp_config_t *cfg) {
    uldp_config_default(cfg);
    if (!cfg) return;
    /* Tuned for Linux server receiving heavy ESP -> Server Wi-Fi uplinks */
    cfg->initial_rto_us   = 25000u;
    cfg->min_rto_us       = 8000u;
    cfg->max_rto_us       = 300000u;
    cfg->ack_delay_us     = 1500u;    /* 1.5 ms max coalescing window for burst end */
    cfg->keepalive_us     = 1000000u;
    cfg->idle_timeout_us  = 6000000u;
    cfg->ack_every_n      = 4u;       /* 1 ACK per 4 in-order pkts saves 75% Wi-Fi airtime */
    cfg->fast_retx_thresh = 2u;
    cfg->max_retries      = 15u;
    cfg->nodelay          = true;
    cfg->congestion_ctrl  = true;
    cfg->allow_reconnect  = true;     /* Seamlessly accept ESP reboots */
}

void uldp_config_esp32_100hz(uldp_config_t *cfg) {
    uldp_config_default(cfg);
    if (!cfg) return;
    /* Optimized for ESP32 (original) sending 100 Hz (10 ms period) 3-axis accel + binary */
    cfg->initial_rto_us   = 15000u;   /* 15 ms initial RTO (fast recovery on tail loss) */
    cfg->min_rto_us       = 12000u;   /* 12 ms RTO floor (above normal Wi-Fi RTT jitter) */
    cfg->max_rto_us       = 200000u;  /* 200 ms max RTO */
    cfg->ack_delay_us     = 0u;       /* Immediate ACK for server commands */
    cfg->keepalive_us     = 1000000u; /* 1 s keepalive */
    cfg->idle_timeout_us  = 5000000u; /* 5 s link-loss detection */
    cfg->ack_every_n      = 1u;       /* Immediate 1:1 ACK (100 Hz bandwidth is tiny) */
    cfg->fast_retx_thresh = 1u;       /* Retransmit lost frame on very next 10 ms frame! */
    cfg->max_retries      = 15u;
    cfg->nodelay          = true;     /* 1.5x gentler RTO backoff */
    cfg->congestion_ctrl  = false;    /* ~5 KB/s stream never saturates Wi-Fi; keep full window */
    cfg->allow_reconnect  = false;
}

void uldp_config_server_100hz(uldp_config_t *cfg) {
    uldp_config_esp32_100hz(cfg);
    if (!cfg) return;
    cfg->idle_timeout_us  = 6000000u;
    cfg->allow_reconnect  = true;     /* Seamlessly accept ESP32 reboots */
}

static void uldp_reset_runtime(uldp_conn_t *conn) {
    conn->peer_max_payload = ULDP_TX_MAX_PAYLOAD;
    conn->peer_max_window  = (uint8_t)ULDP_TX_WINDOW_SIZE;
    conn->peer_rwnd        = (uint8_t)ULDP_TX_WINDOW_SIZE;

    conn->snd_una         = 0u;
    conn->snd_nxt         = 0u;
    conn->snd_alloc       = 0u;
    conn->tx_reserved     = false;
    conn->tx_reserved_cap = 0u;

    conn->rcv_read        = 0u;
    conn->rcv_nxt         = 0u;

    conn->rtt_valid       = false;
    conn->srtt_us         = 0u;
    conn->rttvar_us       = 0u;
    conn->rto_us          = conn->cfg.initial_rto_us;

    uint16_t init_cwnd = (ULDP_TX_WINDOW_SIZE < 4u) ? (uint16_t)ULDP_TX_WINDOW_SIZE : 4u;
    conn->cwnd_q8      = (uint16_t)(init_cwnd << 8);
    conn->ssthresh     = (uint16_t)ULDP_TX_WINDOW_SIZE;
    conn->recovery_seq = 0u;
    conn->in_recovery  = false;

    conn->ack_pending     = false;
    conn->ack_immediate   = false;
    conn->rx_unacked_cnt  = 0u;
    conn->ack_deadline_us = 0u;

    conn->ctrl_retries    = 0u;
    conn->ctrl_rto_us     = conn->cfg.initial_rto_us;
    conn->fin_acked       = false;
    conn->fin_rcvd        = false;
    conn->zwp_interval_us = conn->cfg.min_rto_us;

    memset(conn->tx_slots, 0, sizeof(conn->tx_slots));
    memset(conn->rx_slots, 0, sizeof(conn->rx_slots));
}

uldp_err_t uldp_init(uldp_conn_t *conn, const uldp_config_t *cfg,
                     uldp_send_fn send_cb, void *user_ctx) {
    if (!conn || !send_cb) {
        return ULDP_ERR_INVALID_ARG;
    }

    memset(conn, 0, sizeof(*conn));
    if (cfg) {
        conn->cfg = *cfg;
    } else {
        uldp_config_default(&conn->cfg);
    }

    /* Sanitize config bounds */
    if (conn->cfg.min_rto_us < 100u) {
        conn->cfg.min_rto_us = 100u;
    }
    if (conn->cfg.max_rto_us < conn->cfg.min_rto_us) {
        conn->cfg.max_rto_us = conn->cfg.min_rto_us;
    }
    conn->cfg.initial_rto_us = uldp_clamp_u32(conn->cfg.initial_rto_us,
                                              conn->cfg.min_rto_us,
                                              conn->cfg.max_rto_us);
    if (conn->cfg.max_retries == 0u) {
        conn->cfg.max_retries = 8u;
    }
    if (conn->cfg.fast_retx_thresh == 0u) {
        conn->cfg.fast_retx_thresh = 1u;
    }

    conn->send_cb  = send_cb;
    conn->user_ctx = user_ctx;
    conn->state    = ULDP_STATE_CLOSED;
    uldp_reset_runtime(conn);
    return ULDP_OK;
}

/* --------------------------------------------------------------------------
 * Connection Lifecycle
 * -------------------------------------------------------------------------- */
uldp_err_t uldp_connect(uldp_conn_t *conn, uint16_t session_id,
                        uint16_t initial_seq, uint32_t now_us) {
    if (!conn) {
        return ULDP_ERR_INVALID_ARG;
    }
    if (conn->state != ULDP_STATE_CLOSED) {
        return ULDP_ERR_STATE;
    }

    uldp_reset_runtime(conn);
    conn->session_id   = session_id;
    conn->snd_una      = initial_seq;
    conn->snd_nxt      = (uint16_t)(initial_seq + 1u);
    conn->snd_alloc    = (uint16_t)(initial_seq + 1u);
    conn->state        = ULDP_STATE_SYN_SENT;
    conn->last_rx_us   = now_us;
    conn->ctrl_tx_us   = now_us;
    conn->ctrl_rto_us  = conn->cfg.initial_rto_us;
    conn->ctrl_retries = 1u;

    return uldp_send_cap_frame(conn, ULDP_PKT_SYN, ULDP_FLAG_FAST, initial_seq, now_us);
}

uldp_err_t uldp_listen(uldp_conn_t *conn, uint16_t initial_seq) {
    if (!conn) {
        return ULDP_ERR_INVALID_ARG;
    }
    if (conn->state != ULDP_STATE_CLOSED) {
        return ULDP_ERR_STATE;
    }

    uldp_reset_runtime(conn);
    conn->snd_una   = initial_seq;
    conn->snd_nxt   = (uint16_t)(initial_seq + 1u);
    conn->snd_alloc = (uint16_t)(initial_seq + 1u);
    conn->state     = ULDP_STATE_LISTEN;
    return ULDP_OK;
}

uldp_err_t uldp_open_static(uldp_conn_t *conn, uint16_t session_id, uint32_t now_us) {
    if (!conn) {
        return ULDP_ERR_INVALID_ARG;
    }
    if (conn->state != ULDP_STATE_CLOSED) {
        return ULDP_ERR_STATE;
    }

    uldp_reset_runtime(conn);
    conn->session_id = session_id;
    conn->last_rx_us = now_us;
    conn->last_tx_us = now_us;
    conn->state      = ULDP_STATE_ESTABLISHED;
    return ULDP_OK;
}

uldp_err_t uldp_close(uldp_conn_t *conn, uint32_t now_us) {
    if (!conn) {
        return ULDP_ERR_INVALID_ARG;
    }

    if (conn->state == ULDP_STATE_CLOSED) {
        return ULDP_OK;
    }

    if (conn->state == ULDP_STATE_LISTEN || conn->state == ULDP_STATE_SYN_SENT) {
        conn->state = ULDP_STATE_CLOSED;
        return ULDP_OK;
    }

    if (conn->state == ULDP_STATE_CLOSE_WAIT) {
        conn->fin_seq      = conn->snd_alloc;
        conn->fin_acked    = false;
        conn->fin_rcvd     = true;
        conn->state        = ULDP_STATE_FIN_WAIT;
        conn->ctrl_tx_us   = now_us;
        conn->ctrl_rto_us  = conn->rto_us;
        conn->ctrl_retries = 0u;
        if (conn->snd_una == conn->snd_alloc) {
            conn->ctrl_retries = 1u;
            return uldp_send_ctrl(conn, ULDP_PKT_FIN, ULDP_FLAG_ACK | ULDP_FLAG_FAST,
                                  conn->fin_seq, NULL, 0u, now_us);
        }
        return uldp_flush_tx_queue(conn, now_us);
    }

    if (conn->state == ULDP_STATE_ESTABLISHED || conn->state == ULDP_STATE_SYN_RCVD) {
        conn->fin_seq      = conn->snd_alloc;
        conn->fin_acked    = false;
        conn->fin_rcvd     = false;
        conn->state        = ULDP_STATE_FIN_WAIT;
        conn->ctrl_tx_us   = now_us;
        conn->ctrl_rto_us  = conn->rto_us;
        conn->ctrl_retries = 0u;
        if (conn->snd_una == conn->snd_alloc) {
            conn->ctrl_retries = 1u;
            return uldp_send_ctrl(conn, ULDP_PKT_FIN, ULDP_FLAG_ACK | ULDP_FLAG_FAST,
                                  conn->fin_seq, NULL, 0u, now_us);
        }
        return uldp_flush_tx_queue(conn, now_us);
    }

    return ULDP_OK;
}

void uldp_abort(uldp_conn_t *conn) {
    if (!conn) {
        return;
    }
    if (conn->state != ULDP_STATE_CLOSED && conn->state != ULDP_STATE_LISTEN) {
        (void)uldp_send_ctrl(conn, ULDP_PKT_RST, ULDP_FLAG_NONE,
                             conn->snd_nxt, NULL, 0u, conn->last_tx_us);
    }
    conn->state = ULDP_STATE_CLOSED;
    conn->tx_reserved = false;
}

/* --------------------------------------------------------------------------
 * Transmit API (Standard & Zero-Copy)
 * -------------------------------------------------------------------------- */
uint16_t uldp_tx_available(const uldp_conn_t *conn) {
    if (!conn) {
        return 0u;
    }
    if (conn->state != ULDP_STATE_ESTABLISHED && conn->state != ULDP_STATE_CLOSE_WAIT) {
        return 0u;
    }
    uint16_t used = (uint16_t)(conn->snd_alloc - conn->snd_una);
    if (used >= ULDP_TX_WINDOW_SIZE) {
        return 0u;
    }
    uint16_t avail = (uint16_t)(ULDP_TX_WINDOW_SIZE - used);
    if (conn->tx_reserved && avail > 0u) {
        avail--;
    }
    return avail;
}

uint16_t uldp_tx_in_flight(const uldp_conn_t *conn) {
    if (!conn) {
        return 0u;
    }
    return (uint16_t)(conn->snd_alloc - conn->snd_una);
}

uint8_t *uldp_tx_alloc(uldp_conn_t *conn, uint16_t max_len, uint16_t *out_cap) {
    if (!conn || conn->tx_reserved) {
        return NULL;
    }
    if (conn->state != ULDP_STATE_ESTABLISHED && conn->state != ULDP_STATE_CLOSE_WAIT) {
        return NULL;
    }
    if (max_len > conn->peer_max_payload) {
        return NULL;
    }

    uint16_t used = (uint16_t)(conn->snd_alloc - conn->snd_una);
    if (used >= ULDP_TX_WINDOW_SIZE) {
        return NULL;
    }

    uldp_tx_slot_t *slot = &conn->tx_slots[conn->snd_alloc & ULDP_TX_WINDOW_MASK];
    if (slot->state != ULDP_TX_EMPTY) {
        return NULL;
    }

    conn->tx_reserved     = true;
    conn->tx_reserved_cap = conn->peer_max_payload;
    if (out_cap) {
        *out_cap = conn->peer_max_payload;
    }
    return slot->frame + ULDP_HEADER_SIZE;
}

uldp_err_t uldp_tx_commit(uldp_conn_t *conn, uint16_t actual_len,
                          uint8_t flags, uint32_t now_us) {
    if (!conn || !conn->tx_reserved) {
        return ULDP_ERR_STATE;
    }
    if (actual_len > conn->tx_reserved_cap) {
        return ULDP_ERR_TOO_LARGE;
    }

    uldp_tx_slot_t *slot = &conn->tx_slots[conn->snd_alloc & ULDP_TX_WINDOW_MASK];
    slot->seq         = conn->snd_alloc;
    slot->payload_len = actual_len;
    slot->flags       = (uint8_t)(flags & (ULDP_FLAG_FAST | ULDP_FLAG_MORE));
    slot->tx_count    = 0u;
    slot->state       = ULDP_TX_QUEUED;

    conn->snd_alloc   = (uint16_t)(conn->snd_alloc + 1u);
    conn->tx_reserved = false;

    return uldp_flush_tx_queue(conn, now_us);
}

void uldp_tx_abort(uldp_conn_t *conn) {
    if (conn) {
        conn->tx_reserved = false;
    }
}

uldp_err_t uldp_send(uldp_conn_t *conn, const uint8_t *payload, uint16_t len,
                     uint8_t flags, uint32_t now_us) {
    if (!conn || (len > 0u && !payload)) {
        return ULDP_ERR_INVALID_ARG;
    }
    if (conn->state != ULDP_STATE_ESTABLISHED && conn->state != ULDP_STATE_CLOSE_WAIT) {
        return ULDP_ERR_STATE;
    }
    if (len > conn->peer_max_payload) {
        return ULDP_ERR_TOO_LARGE;
    }

    uint8_t *dst = uldp_tx_alloc(conn, len, NULL);
    if (!dst) {
        return ULDP_ERR_FULL;
    }

    if (len > 0u) {
        memcpy(dst, payload, len);
    }
    return uldp_tx_commit(conn, len, flags, now_us);
}

/* --------------------------------------------------------------------------
 * Receive API (Standard & Zero-Copy)
 * -------------------------------------------------------------------------- */
uint16_t uldp_rx_available(const uldp_conn_t *conn) {
    if (!conn) {
        return 0u;
    }
    return (uint16_t)(conn->rcv_nxt - conn->rcv_read);
}

const uint8_t *uldp_rx_peek(const uldp_conn_t *conn, uint16_t *out_len,
                            uint8_t *out_flags) {
    if (!conn || conn->rcv_read == conn->rcv_nxt) {
        return NULL;
    }

    const uldp_rx_slot_t *slot = &conn->rx_slots[conn->rcv_read & ULDP_RX_WINDOW_MASK];
    if (!slot->occupied || slot->seq != conn->rcv_read) {
        return NULL;
    }

    if (out_len) {
        *out_len = slot->payload_len;
    }
    if (out_flags) {
        *out_flags = slot->flags;
    }
    return slot->payload;
}

void uldp_rx_consume(uldp_conn_t *conn) {
    if (!conn || conn->rcv_read == conn->rcv_nxt) {
        return;
    }

    uint8_t prev_rwnd = uldp_local_rwnd(conn);

    uldp_rx_slot_t *slot = &conn->rx_slots[conn->rcv_read & ULDP_RX_WINDOW_MASK];
    slot->occupied = 0u;
    conn->rcv_read = (uint16_t)(conn->rcv_read + 1u);

    /* If receive window was closed (0) and just opened, immediately advertise rwnd */
    if (prev_rwnd == 0u && uldp_local_rwnd(conn) > 0u) {
        conn->ack_pending   = true;
        conn->ack_immediate = true;
    }
}

uldp_err_t uldp_recv(uldp_conn_t *conn, uint8_t *buf, uint16_t buf_cap,
                     uint16_t *out_len, uint8_t *out_flags) {
    if (!conn || !out_len) {
        return ULDP_ERR_INVALID_ARG;
    }

    uint16_t msg_len = 0u;
    uint8_t  msg_flags = 0u;
    const uint8_t *src = uldp_rx_peek(conn, &msg_len, &msg_flags);
    if (!src) {
        return ULDP_ERR_EMPTY;
    }

    if (msg_len > buf_cap) {
        *out_len = msg_len;
        return ULDP_ERR_BUF_SMALL;
    }

    if (msg_len > 0u) {
        if (!buf) {
            return ULDP_ERR_INVALID_ARG;
        }
        memcpy(buf, src, msg_len);
    }

    *out_len = msg_len;
    if (out_flags) {
        *out_flags = msg_flags;
    }

    uldp_rx_consume(conn);
    return ULDP_OK;
}

/* --------------------------------------------------------------------------
 * Incoming Frame Processing
 * -------------------------------------------------------------------------- */
uldp_err_t uldp_input(uldp_conn_t *conn, const uint8_t *frame, size_t len,
                      uint32_t now_us) {
    if (!conn || !frame) {
        return ULDP_ERR_INVALID_ARG;
    }

    uldp_header_t hdr;
    uldp_err_t err = uldp_wire_decode(frame, len, &hdr);
    if (err != ULDP_OK) {
        conn->stats.rx_bad_crc++;
        return err;
    }

    const uint8_t *payload = frame + ULDP_HEADER_SIZE;

    /* Handle incoming SYN while listening (or reconnecting if enabled) */
    if (hdr.type == ULDP_PKT_SYN) {
        if (conn->state == ULDP_STATE_LISTEN ||
            (conn->cfg.allow_reconnect && conn->state != ULDP_STATE_CLOSED &&
             hdr.session_id != conn->session_id)) {
            uint16_t server_iss = conn->snd_una;
            uldp_reset_runtime(conn);
            conn->session_id   = hdr.session_id;
            conn->snd_una      = server_iss;
            conn->snd_nxt      = (uint16_t)(server_iss + 1u);
            conn->snd_alloc    = (uint16_t)(server_iss + 1u);
            conn->rcv_read     = (uint16_t)(hdr.seq + 1u);
            conn->rcv_nxt      = (uint16_t)(hdr.seq + 1u);
            conn->peer_rwnd    = hdr.rwnd;
            uldp_parse_cap_payload(conn, payload, hdr.payload_len);

            conn->state        = ULDP_STATE_SYN_RCVD;
            conn->last_rx_us   = now_us;
            conn->ctrl_tx_us   = now_us;
            conn->ctrl_rto_us  = conn->cfg.initial_rto_us;
            conn->ctrl_retries = 1u;
            conn->stats.rx_packets++;

            return uldp_send_cap_frame(conn, ULDP_PKT_SYN_ACK,
                                       ULDP_FLAG_ACK | ULDP_FLAG_FAST,
                                       server_iss, now_us);
        }

        /* Duplicate SYN for active session (SYN_ACK may have been lost) */
        if ((conn->state == ULDP_STATE_SYN_RCVD || conn->state == ULDP_STATE_ESTABLISHED) &&
            hdr.session_id == conn->session_id) {
            conn->last_rx_us = now_us;
            conn->stats.rx_packets++;
            uint16_t server_iss = (conn->state == ULDP_STATE_SYN_RCVD)
                                      ? conn->snd_una
                                      : (uint16_t)(conn->snd_una - 1u);
            return uldp_send_cap_frame(conn, ULDP_PKT_SYN_ACK,
                                       ULDP_FLAG_ACK | ULDP_FLAG_FAST,
                                       server_iss, now_us);
        }

        return ULDP_ERR_STATE;
    }

    if (conn->state == ULDP_STATE_CLOSED || conn->state == ULDP_STATE_LISTEN) {
        return ULDP_ERR_STATE;
    }

    /* Enforce session isolation for all non-SYN frames */
    if (hdr.session_id != conn->session_id) {
        return ULDP_ERR_SESSION;
    }

    conn->last_rx_us = now_us;
    conn->stats.rx_packets++;

    /* Immediate reset */
    if (hdr.type == ULDP_PKT_RST) {
        conn->state = ULDP_STATE_CLOSED;
        conn->tx_reserved = false;
        return ULDP_OK;
    }

    /* Client awaiting SYN_ACK */
    if (conn->state == ULDP_STATE_SYN_SENT) {
        if (hdr.type == ULDP_PKT_SYN_ACK &&
            (hdr.flags & ULDP_FLAG_ACK) != 0u &&
            hdr.ack == conn->snd_nxt) {
            uint32_t sample = (uint32_t)uldp_time_diff(now_us, conn->ctrl_tx_us);
            if (conn->ctrl_retries == 1u) {
                uldp_update_rtt(conn, sample);
            }
            uldp_parse_cap_payload(conn, payload, hdr.payload_len);
            conn->snd_una   = conn->snd_nxt;
            conn->rcv_read  = (uint16_t)(hdr.seq + 1u);
            conn->rcv_nxt   = (uint16_t)(hdr.seq + 1u);
            conn->peer_rwnd = hdr.rwnd;
            conn->state     = ULDP_STATE_ESTABLISHED;
            return uldp_send_ack_now(conn, now_us);
        }
        return ULDP_OK;
    }

    /* Server awaiting handshake completion ACK (or first DATA piggybacking ACK) */
    if (conn->state == ULDP_STATE_SYN_RCVD) {
        if ((hdr.flags & ULDP_FLAG_ACK) != 0u && hdr.ack == conn->snd_nxt) {
            if (conn->ctrl_retries == 1u) {
                uint32_t sample = (uint32_t)uldp_time_diff(now_us, conn->ctrl_tx_us);
                uldp_update_rtt(conn, sample);
            }
            conn->snd_una   = conn->snd_nxt;
            conn->peer_rwnd = hdr.rwnd;
            conn->state     = ULDP_STATE_ESTABLISHED;
            /* Fall through so DATA piggybacking the handshake ACK is also delivered */
        } else {
            return ULDP_OK;
        }
    }

    /* Process piggybacked or pure ACK/SACK */
    if ((hdr.flags & ULDP_FLAG_ACK) != 0u) {
        if (conn->state == ULDP_STATE_FIN_WAIT &&
            conn->snd_una == conn->fin_seq &&
            hdr.ack == (uint16_t)(conn->fin_seq + 1u)) {
            conn->fin_acked = true;
            if (conn->fin_rcvd && hdr.type != ULDP_PKT_FIN) {
                conn->state = ULDP_STATE_CLOSED;
                return ULDP_OK;
            }
        } else {
            err = uldp_process_ack(conn, &hdr, now_us);
            if (err != ULDP_OK) {
                return err;
            }
        }
    }

    /* Dispatch by packet type */
    switch ((uldp_pkt_type_t)hdr.type) {
        case ULDP_PKT_DATA:
            err = uldp_process_data(conn, &hdr, payload, now_us);
            if (err != ULDP_OK) {
                return err;
            }
            break;

        case ULDP_PKT_ACK:
            /* Already processed above */
            break;

        case ULDP_PKT_SYN_ACK:
            /* Duplicate SYN_ACK received in ESTABLISHED: re-send ACK */
            return uldp_send_ack_now(conn, now_us);

        case ULDP_PKT_PING:
            /* Echo PONG carrying fresh rwnd, ACK, SACK, and echo seq */
            return uldp_send_ctrl(conn, ULDP_PKT_PONG, ULDP_FLAG_ACK,
                                  hdr.seq, NULL, 0u, now_us);

        case ULDP_PKT_PONG:
            /* Peer rwnd and ACK already updated above */
            break;

        case ULDP_PKT_FIN:
            if (hdr.seq == conn->rcv_nxt) {
                /* All data prior to FIN received; acknowledge FIN (seq + 1) */
                uint16_t saved_rcv = conn->rcv_nxt;
                conn->rcv_nxt = (uint16_t)(hdr.seq + 1u);
                err = uldp_send_ack_now(conn, now_us);
                conn->rcv_nxt = saved_rcv; /* Keep rcv_nxt consistent for unread queue */
                conn->fin_rcvd = true;
                if (conn->state == ULDP_STATE_FIN_WAIT) {
                    if (conn->fin_acked) {
                        conn->state = ULDP_STATE_CLOSED;
                    }
                } else {
                    conn->state = ULDP_STATE_CLOSE_WAIT;
                }
                return err;
            } else {
                /* Missing DATA before FIN: send SACK immediately */
                return uldp_send_ack_now(conn, now_us);
            }

        default:
            break;
    }

    /* If FIN_WAIT just finished draining all pending DATA, emit FIN now */
    if (conn->state == ULDP_STATE_FIN_WAIT &&
        conn->snd_una == conn->fin_seq &&
        conn->ctrl_retries == 0u) {
        conn->ctrl_tx_us   = now_us;
        conn->ctrl_rto_us  = conn->rto_us;
        conn->ctrl_retries = 1u;
        return uldp_send_ctrl(conn, ULDP_PKT_FIN, ULDP_FLAG_ACK | ULDP_FLAG_FAST,
                              conn->fin_seq, NULL, 0u, now_us);
    }

    /* Send immediate ACK if requested (e.g. out-of-order SACK, dup, or FAST flag) */
    if (conn->ack_pending && conn->ack_immediate) {
        return uldp_send_ack_now(conn, now_us);
    }

    return ULDP_OK;
}

/* --------------------------------------------------------------------------
 * Periodic Timer Engine & Next Wakeup Hint
 * -------------------------------------------------------------------------- */
uldp_err_t uldp_flush(uldp_conn_t *conn, uint32_t now_us) {
    if (!conn) {
        return ULDP_ERR_INVALID_ARG;
    }

    uldp_err_t err = uldp_flush_tx_queue(conn, now_us);
    if (err != ULDP_OK) {
        return err;
    }

    if (conn->ack_pending) {
        err = uldp_send_ack_now(conn, now_us);
    }
    return err;
}

uldp_err_t uldp_tick(uldp_conn_t *conn, uint32_t now_us) {
    if (!conn) {
        return ULDP_ERR_INVALID_ARG;
    }
    if (conn->state == ULDP_STATE_CLOSED || conn->state == ULDP_STATE_LISTEN) {
        return ULDP_OK;
    }

    /* 1. Handshake / FIN control retransmission */
    if (conn->state == ULDP_STATE_SYN_SENT || conn->state == ULDP_STATE_SYN_RCVD) {
        if (uldp_time_diff(now_us, conn->ctrl_tx_us) >= (int32_t)conn->ctrl_rto_us) {
            if (conn->ctrl_retries >= conn->cfg.max_retries) {
                conn->state = ULDP_STATE_CLOSED;
                return ULDP_ERR_TIMEOUT;
            }
            conn->ctrl_tx_us  = now_us;
            conn->ctrl_rto_us = uldp_backoff_rto(conn, conn->ctrl_rto_us);
            conn->ctrl_retries++;
            if (conn->state == ULDP_STATE_SYN_SENT) {
                return uldp_send_cap_frame(conn, ULDP_PKT_SYN, ULDP_FLAG_FAST,
                                           conn->snd_una, now_us);
            } else {
                return uldp_send_cap_frame(conn, ULDP_PKT_SYN_ACK,
                                           ULDP_FLAG_ACK | ULDP_FLAG_FAST,
                                           conn->snd_una, now_us);
            }
        }
        return ULDP_OK;
    }

    /* 2. Idle dead-peer timeout */
    if (conn->cfg.idle_timeout_us > 0u &&
        uldp_time_diff(now_us, conn->last_rx_us) >= (int32_t)conn->cfg.idle_timeout_us) {
        conn->state = ULDP_STATE_CLOSED;
        return ULDP_ERR_TIMEOUT;
    }

    /* 3. Selective RTO retransmission for IN_FLIGHT slots only (skip SACKED!) */
    bool had_timeout = false;
    for (uint16_t s = conn->snd_una; uldp_seq_lt(s, conn->snd_nxt); s = (uint16_t)(s + 1u)) {
        uldp_tx_slot_t *slot = &conn->tx_slots[s & ULDP_TX_WINDOW_MASK];
        if (slot->state != ULDP_TX_IN_FLIGHT) {
            continue;
        }
        if (uldp_time_diff(now_us, slot->last_tx_us) >= (int32_t)slot->rto_us) {
            if (slot->tx_count >= conn->cfg.max_retries) {
                conn->state = ULDP_STATE_CLOSED;
                return ULDP_ERR_TIMEOUT;
            }
            uldp_err_t err = uldp_transmit_data_slot(conn, slot, now_us);
            if (err != ULDP_OK) {
                return err;
            }
            slot->last_tx_us = now_us;
            slot->rto_us     = uldp_backoff_rto(conn, slot->rto_us);
            slot->tx_count++;
            conn->stats.tx_rto_retx++;
            had_timeout = true;
        }
    }

    if (had_timeout) {
        uldp_cc_on_timeout(conn);
    }

    /* 4. FIN retransmission once all DATA has been ACKed (until FIN is ACKed) */
    if (conn->state == ULDP_STATE_FIN_WAIT &&
        conn->snd_una == conn->fin_seq &&
        !conn->fin_acked) {
        if (conn->ctrl_retries == 0u ||
            uldp_time_diff(now_us, conn->ctrl_tx_us) >= (int32_t)conn->ctrl_rto_us) {
            if (conn->ctrl_retries >= conn->cfg.max_retries) {
                conn->state = ULDP_STATE_CLOSED;
                return ULDP_ERR_TIMEOUT;
            }
            conn->ctrl_tx_us  = now_us;
            conn->ctrl_rto_us = (conn->ctrl_retries == 0u)
                                    ? conn->rto_us
                                    : uldp_backoff_rto(conn, conn->ctrl_rto_us);
            conn->ctrl_retries++;
            uldp_err_t err = uldp_send_ctrl(conn, ULDP_PKT_FIN,
                                            ULDP_FLAG_ACK | ULDP_FLAG_FAST,
                                            conn->fin_seq, NULL, 0u, now_us);
            if (err != ULDP_OK) {
                return err;
            }
        }
    }

    /* 5. Zero-Window Probe (ZWP) to prevent receiver-full deadlock */
    if (conn->peer_rwnd == 0u &&
        conn->snd_una == conn->snd_nxt &&
        uldp_seq_lt(conn->snd_nxt, conn->snd_alloc)) {
        if (uldp_time_diff(now_us, conn->zwp_last_us) >= (int32_t)conn->zwp_interval_us) {
            conn->zwp_last_us     = now_us;
            conn->zwp_interval_us = uldp_backoff_rto(conn, conn->zwp_interval_us);
            conn->stats.zwp_sent++;
            uldp_err_t err = uldp_send_ctrl(conn, ULDP_PKT_PING, ULDP_FLAG_ACK,
                                            conn->snd_nxt, NULL, 0u, now_us);
            if (err != ULDP_OK) {
                return err;
            }
        }
    }

    /* 6. Flush queued packets if window permits */
    uldp_err_t err = uldp_flush_tx_queue(conn, now_us);
    if (err != ULDP_OK) {
        return err;
    }

    /* 7. Delayed or window-reopened ACK flush */
    if (conn->ack_pending &&
        (conn->ack_immediate || uldp_time_reached(now_us, conn->ack_deadline_us))) {
        err = uldp_send_ack_now(conn, now_us);
        if (err != ULDP_OK) {
            return err;
        }
    }

    /* 8. Keepalive PING */
    if (conn->state == ULDP_STATE_ESTABLISHED &&
        conn->cfg.keepalive_us > 0u &&
        uldp_time_diff(now_us, conn->last_tx_us) >= (int32_t)conn->cfg.keepalive_us &&
        uldp_time_diff(now_us, conn->last_rx_us) >= (int32_t)conn->cfg.keepalive_us) {
        err = uldp_send_ctrl(conn, ULDP_PKT_PING, ULDP_FLAG_ACK,
                             conn->snd_nxt, NULL, 0u, now_us);
        if (err != ULDP_OK) {
            return err;
        }
    }

    return ULDP_OK;
}

uint32_t uldp_next_tick_us(const uldp_conn_t *conn, uint32_t now_us) {
    if (!conn || conn->state == ULDP_STATE_CLOSED || conn->state == ULDP_STATE_LISTEN) {
        return ULDP_IDLE_POLL_US;
    }

    uint32_t best = ULDP_IDLE_POLL_US;

    /* Helper macro to tighten wakeup deadline */
    #define ULDP_MIN_WAIT(target_us)                                 \
        do {                                                         \
            int32_t rem_ = uldp_time_diff((target_us), now_us);      \
            if (rem_ <= 0) {                                         \
                return 0u;                                           \
            }                                                        \
            if ((uint32_t)rem_ < best) {                             \
                best = (uint32_t)rem_;                               \
            }                                                        \
        } while (0)

    if (conn->state == ULDP_STATE_SYN_SENT || conn->state == ULDP_STATE_SYN_RCVD) {
        ULDP_MIN_WAIT(conn->ctrl_tx_us + conn->ctrl_rto_us);
        return best;
    }

    if (conn->ack_pending) {
        if (conn->ack_immediate) {
            return 0u;
        }
        ULDP_MIN_WAIT(conn->ack_deadline_us);
    }

    for (uint16_t s = conn->snd_una; uldp_seq_lt(s, conn->snd_nxt); s = (uint16_t)(s + 1u)) {
        const uldp_tx_slot_t *slot = &conn->tx_slots[s & ULDP_TX_WINDOW_MASK];
        if (slot->state == ULDP_TX_IN_FLIGHT) {
            ULDP_MIN_WAIT(slot->last_tx_us + slot->rto_us);
        }
    }

    if (conn->state == ULDP_STATE_FIN_WAIT &&
        conn->snd_una == conn->fin_seq &&
        !conn->fin_acked) {
        if (conn->ctrl_retries == 0u) {
            return 0u;
        }
        ULDP_MIN_WAIT(conn->ctrl_tx_us + conn->ctrl_rto_us);
    }

    if (conn->peer_rwnd == 0u &&
        conn->snd_una == conn->snd_nxt &&
        uldp_seq_lt(conn->snd_nxt, conn->snd_alloc)) {
        ULDP_MIN_WAIT(conn->zwp_last_us + conn->zwp_interval_us);
    }

    if (conn->cfg.keepalive_us > 0u && conn->state == ULDP_STATE_ESTABLISHED) {
        uint32_t ka_t = (uldp_time_diff(conn->last_tx_us, conn->last_rx_us) >= 0)
                            ? (conn->last_tx_us + conn->cfg.keepalive_us)
                            : (conn->last_rx_us + conn->cfg.keepalive_us);
        ULDP_MIN_WAIT(ka_t);
    }

    if (conn->cfg.idle_timeout_us > 0u) {
        ULDP_MIN_WAIT(conn->last_rx_us + conn->cfg.idle_timeout_us);
    }

    #undef ULDP_MIN_WAIT
    return best;
}

/* --------------------------------------------------------------------------
 * Inspection & Utilities
 * -------------------------------------------------------------------------- */
uldp_state_t uldp_get_state(const uldp_conn_t *conn) {
    return conn ? conn->state : ULDP_STATE_CLOSED;
}

void uldp_get_stats(const uldp_conn_t *conn, uldp_stats_t *out_stats) {
    if (conn && out_stats) {
        *out_stats = conn->stats;
    }
}

uint32_t uldp_get_rtt_us(const uldp_conn_t *conn) {
    return (conn && conn->rtt_valid) ? conn->srtt_us : 0u;
}

uint32_t uldp_get_rto_us(const uldp_conn_t *conn) {
    return conn ? conn->rto_us : 0u;
}

uint16_t uldp_get_max_payload(const uldp_conn_t *conn) {
    return conn ? conn->peer_max_payload : 0u;
}

uint16_t uldp_crc16(const uint8_t *data, size_t len) {
    if (!data && len > 0u) {
        return 0u;
    }
    return uldp_crc16_calc(data, len);
}

uldp_err_t uldp_decode_frame(const uint8_t *frame, size_t len, uldp_header_t *out_hdr) {
    return uldp_wire_decode(frame, len, out_hdr);
}
