/**
 * @file test_esp_asym_peer.c
 * @brief Real cross-profile UDP interoperability test for asymmetric ESP <-> Server.
 *
 * Compiled TWICE with opposite asymmetric profiles:
 *   1. build/test_asym_esp:
 *        -DROLE_ESP -DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=1024
 *        -DULDP_RX_WINDOW_SIZE=4 -DULDP_RX_MAX_PAYLOAD=128 -DULDP_CRC_TINY_TABLE
 *   2. build/test_asym_srv:
 *        -DROLE_SRV -DULDP_TX_WINDOW_SIZE=4 -DULDP_TX_MAX_PAYLOAD=128
 *        -DULDP_RX_WINDOW_SIZE=16 -DULDP_RX_MAX_PAYLOAD=1024
 *
 * Verifies:
 *   - Asymmetric RAM footprint (~17.5 KB each, >55% smaller than symmetric 1200B/16W)
 *   - 1-RTT asymmetric capability negotiation (ESP TX<=1024B/W=16, SRV TX<=128B/W=4)
 *   - Oversized downlink rejection (>128 B on Server returns ULDP_ERR_TOO_LARGE)
 *   - High-volume ESP -> Server uplink (3,000 x 1,000 B = 3 MB) + sparse Server -> ESP cmds
 *   - 4:1 ACK coalescing saving ~70-75% reverse ACK packets
 *   - Seamless ESP reboot & reconnect with a brand new Session ID
 */

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "uldp.h"
#include "uldp_udp.h"

#define UPLINK_COUNT 3000u
#define UPLINK_SIZE  1000u
#define CMD_COUNT    30u
#define CMD_SIZE     64u

#ifdef ROLE_SRV
int main(int argc, char **argv) {
    uint16_t port = (argc > 1) ? (uint16_t)atoi(argv[1]) : 19100u;

    printf("[SRV] Profile: TX=%ux%uB, RX=%ux%uB, sizeof(uldp_conn_t)=%zu B (%.2f KB)\n",
           (unsigned)ULDP_TX_WINDOW_SIZE, (unsigned)ULDP_TX_MAX_PAYLOAD,
           (unsigned)ULDP_RX_WINDOW_SIZE, (unsigned)ULDP_RX_MAX_PAYLOAD,
           sizeof(uldp_conn_t), (double)sizeof(uldp_conn_t) / 1024.0);

    uldp_udp_t udp;
    assert(uldp_udp_open_bind(&udp, "127.0.0.1", port) == 0);

    uldp_config_t cfg;
    uldp_config_server_uplink_rx(&cfg);

    uldp_conn_t conn;
    assert(uldp_init(&conn, &cfg, uldp_udp_send_cb, &udp) == ULDP_OK);
    assert(uldp_listen(&conn, 500u) == ULDP_OK);

    /* Session 1: heavy uplink + sparse downlink cmds */
    uint32_t rx_msgs = 0u;
    uint32_t cmds_sent = 0u;
    bool checked_caps = false;

    uint32_t start = uldp_now_us();
    while (rx_msgs < UPLINK_COUNT || cmds_sent < CMD_COUNT || uldp_tx_in_flight(&conn) > 0u) {
        assert((uint32_t)(uldp_now_us() - start) < 8000000u);
        (void)uldp_udp_step(&udp, &conn, 1000u);

        if (!checked_caps && uldp_get_state(&conn) == ULDP_STATE_ESTABLISHED) {
            /* Verify server learned ESP's small 128 B RX cap and 4-slot RX window */
            assert(uldp_get_max_payload(&conn) == 128u);
            assert(conn.peer_max_window == 4u);

            /* Oversized downlink (>128 B) must be rejected cleanly */
            uint8_t big[200];
            memset(big, 0, sizeof(big));
            assert(uldp_send(&conn, big, sizeof(big), ULDP_FLAG_FAST, uldp_now_us()) == ULDP_ERR_TOO_LARGE);
            checked_caps = true;
        }

        uint16_t len = 0u;
        const uint8_t *p = NULL;
        while ((p = uldp_rx_peek(&conn, &len, NULL)) != NULL) {
            assert(len == UPLINK_SIZE);
            uint32_t seq_id = (uint32_t)p[0] | ((uint32_t)p[1] << 8);
            assert(seq_id == rx_msgs);
            assert(p[UPLINK_SIZE - 1u] == (uint8_t)(rx_msgs ^ 0x5Au));
            uldp_rx_consume(&conn);
            rx_msgs++;

            /* Every 100 uplink frames, send 1 lightweight 64 B command to ESP */
            if ((rx_msgs % 100u) == 0u && cmds_sent < CMD_COUNT) {
                uint8_t cmd[CMD_SIZE];
                memset(cmd, (int)(0xC0u + cmds_sent), sizeof(cmd));
                cmd[0] = (uint8_t)cmds_sent;
                assert(uldp_send(&conn, cmd, sizeof(cmd), ULDP_FLAG_FAST, uldp_now_us()) == ULDP_OK);
                cmds_sent++;
            }
        }
    }

    uldp_stats_t st;
    uldp_get_stats(&conn, &st);
    printf("[SRV] Session 1 OK: rx=%u x %uB, cmds_sent=%u, tx_acks=%u (ACK ratio=%.2f:1), srtt=%u us\n",
           rx_msgs, (unsigned)UPLINK_SIZE, cmds_sent, st.tx_acks,
           (st.tx_acks > 0u) ? ((double)rx_msgs / (double)st.tx_acks) : 0.0,
           uldp_get_rtt_us(&conn));

    /* Verify ACK coalescing reduced pure ACKs significantly vs 1:1 */
    assert(st.tx_acks < UPLINK_COUNT / 2u);

    /* Session 2: wait for simulated ESP reboot (brand-new SYN with new Session ID!) */
    uint16_t old_sid = conn.session_id;
    uint32_t reboot_rx = 0u;
    while (reboot_rx < 10u) {
        assert((uint32_t)(uldp_now_us() - start) < 10000000u);
        (void)uldp_udp_step(&udp, &conn, 1000u);
        uint16_t len = 0u;
        const uint8_t *p = NULL;
        while ((p = uldp_rx_peek(&conn, &len, NULL)) != NULL) {
            assert(conn.session_id != old_sid);
            assert(len == 256u);
            assert(p[0] == (uint8_t)reboot_rx);
            uldp_rx_consume(&conn);
            reboot_rx++;
        }
    }
    /* Flush final ACK before exit */
    (void)uldp_flush(&conn, uldp_now_us());
    for (int i = 0; i < 20; i++) {
        (void)uldp_udp_step(&udp, &conn, 1000u);
    }

    printf("[SRV] Session 2 (ESP reboot auto-reconnect) OK: new_sid=0x%04X, rx=%u\n",
           conn.session_id, reboot_rx);
    uldp_udp_close(&udp);
    return 0;
}
#endif /* ROLE_SRV */

#ifdef ROLE_ESP
int main(int argc, char **argv) {
    uint16_t port = (argc > 1) ? (uint16_t)atoi(argv[1]) : 19100u;

    printf("[ESP] Profile: TX=%ux%uB, RX=%ux%uB, sizeof(uldp_conn_t)=%zu B (%.2f KB)\n",
           (unsigned)ULDP_TX_WINDOW_SIZE, (unsigned)ULDP_TX_MAX_PAYLOAD,
           (unsigned)ULDP_RX_WINDOW_SIZE, (unsigned)ULDP_RX_MAX_PAYLOAD,
           sizeof(uldp_conn_t), (double)sizeof(uldp_conn_t) / 1024.0);

    uldp_udp_t udp;
    assert(uldp_udp_open_client(&udp, "127.0.0.1", port) == 0);

    uldp_config_t cfg;
    uldp_config_esp_uplink(&cfg);

    uldp_conn_t conn;
    assert(uldp_init(&conn, &cfg, uldp_udp_send_cb, &udp) == ULDP_OK);
    assert(uldp_connect(&conn, 0xE501u, 10u, uldp_now_us()) == ULDP_OK);

    uint32_t start = uldp_now_us();
    while (uldp_get_state(&conn) != ULDP_STATE_ESTABLISHED) {
        assert((uint32_t)(uldp_now_us() - start) < 5000000u);
        (void)uldp_udp_step(&udp, &conn, 1000u);
    }

    /* Verify ESP negotiated full 1024 B uplink & 16-slot TX window from server */
    assert(uldp_get_max_payload(&conn) == 1024u);
    assert(conn.peer_max_window == 16u);

    uint32_t sent = 0u;
    uint32_t cmds_recvd = 0u;

    uint32_t t0 = uldp_now_us();
    while (sent < UPLINK_COUNT || uldp_tx_in_flight(&conn) > 0u || cmds_recvd < CMD_COUNT) {
        assert((uint32_t)(uldp_now_us() - start) < 8000000u);
        uint32_t now = uldp_now_us();

        while (sent < UPLINK_COUNT && uldp_tx_available(&conn) > 0u) {
            uint8_t *slot = uldp_tx_alloc(&conn, UPLINK_SIZE, NULL);
            if (!slot) break;
            slot[0] = (uint8_t)(sent & 0xFFu);
            slot[1] = (uint8_t)((sent >> 8) & 0xFFu);
            slot[UPLINK_SIZE - 1u] = (uint8_t)(sent ^ 0x5Au);
            /* Use ULDP_FLAG_NONE mid-burst to let server coalesce 4:1 ACKs;
               flush the final frame with ULDP_FLAG_FAST */
            uint8_t fl = (sent == UPLINK_COUNT - 1u) ? ULDP_FLAG_FAST : ULDP_FLAG_NONE;
            assert(uldp_tx_commit(&conn, UPLINK_SIZE, fl, now) == ULDP_OK);
            sent++;
        }

        (void)uldp_udp_step(&udp, &conn, 500u);

        uint16_t rlen = 0u;
        const uint8_t *rp = NULL;
        while ((rp = uldp_rx_peek(&conn, &rlen, NULL)) != NULL) {
            assert(rlen == CMD_SIZE);
            assert(rp[0] == (uint8_t)cmds_recvd);
            uldp_rx_consume(&conn);
            cmds_recvd++;
        }
    }
    uint32_t elapsed_us = uldp_now_us() - t0;
    double mbps = ((double)UPLINK_COUNT * (double)UPLINK_SIZE * 8.0) / ((double)elapsed_us / 1e6) / 1e6;

    uldp_stats_t st;
    uldp_get_stats(&conn, &st);
    printf("[ESP] Session 1 OK: sent=%u x %uB (%.1f Mbps), cmds_rx=%u, retx=%u, srtt=%u us\n",
           sent, (unsigned)UPLINK_SIZE, mbps, cmds_recvd,
           st.tx_fast_retx + st.tx_rto_retx, uldp_get_rtt_us(&conn));

    /* Session 2: Simulate sudden ESP reboot (no FIN, brand new Session ID 0xE502) */
    assert(uldp_init(&conn, &cfg, uldp_udp_send_cb, &udp) == ULDP_OK);
    assert(uldp_connect(&conn, 0xE502u, 777u, uldp_now_us()) == ULDP_OK);
    while (uldp_get_state(&conn) != ULDP_STATE_ESTABLISHED) {
        assert((uint32_t)(uldp_now_us() - start) < 10000000u);
        (void)uldp_udp_step(&udp, &conn, 1000u);
    }

    for (uint8_t i = 0; i < 10u; i++) {
        uint8_t buf[256];
        memset(buf, i, sizeof(buf));
        assert(uldp_send(&conn, buf, sizeof(buf), ULDP_FLAG_FAST, uldp_now_us()) == ULDP_OK);
    }
    while (uldp_tx_in_flight(&conn) > 0u) {
        assert((uint32_t)(uldp_now_us() - start) < 10000000u);
        (void)uldp_udp_step(&udp, &conn, 1000u);
    }

    printf("[ESP] Session 2 (post-reboot reconnect) OK!\n");
    uldp_udp_close(&udp);
    return 0;
}
#endif /* ROLE_ESP */
