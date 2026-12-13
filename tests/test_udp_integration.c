/**
 * @file test_udp_integration.c
 * @brief Real POSIX/Linux UDP loopback integration test for ULDP.
 */

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "uldp.h"
#include "uldp_udp.h"

int main(void) {
    printf("=== ULDP Real Linux UDP Integration Test ===\n");

    uldp_udp_t srv_udp, cli_udp;
    assert(uldp_udp_open_bind(&srv_udp, "127.0.0.1", 0u) == 0);
    uint16_t srv_port = uldp_udp_local_port(&srv_udp);
    assert(srv_port != 0u);
    assert(uldp_udp_open_client(&cli_udp, "127.0.0.1", srv_port) == 0);

    uldp_config_t cfg;
    uldp_config_low_latency(&cfg);

    uldp_conn_t server, client;
    assert(uldp_init(&server, &cfg, uldp_udp_send_cb, &srv_udp) == ULDP_OK);
    assert(uldp_init(&client, &cfg, uldp_udp_send_cb, &cli_udp) == ULDP_OK);

    assert(uldp_listen(&server, 1000u) == ULDP_OK);
    assert(uldp_connect(&client, 0x4242u, 2000u, uldp_now_us()) == ULDP_OK);

    /* 1-RTT handshake over real UDP */
    for (int i = 0; i < 200; i++) {
        uint32_t now = uldp_now_us();
        (void)uldp_udp_drain_rx(&srv_udp, &server, 32, now);
        (void)uldp_tick(&server, now);
        (void)uldp_udp_drain_rx(&cli_udp, &client, 32, now);
        (void)uldp_tick(&client, now);
        if (uldp_get_state(&client) == ULDP_STATE_ESTABLISHED &&
            uldp_get_state(&server) == ULDP_STATE_ESTABLISHED) {
            break;
        }
        (void)uldp_udp_step(&srv_udp, &server, 1000u);
    }

    assert(uldp_get_state(&client) == ULDP_STATE_ESTABLISHED);
    assert(uldp_get_state(&server) == ULDP_STATE_ESTABLISHED);
    printf("[OK] 1-RTT UDP handshake complete (port=%u, srtt=%u us)\n",
           srv_port, uldp_get_rtt_us(&client));

    /* Bidirectional transfer of 2,000 messages over real UDP sockets */
    const uint32_t total = 2000u;
    uint32_t c_sent = 0u, s_recvd = 0u;
    uint32_t s_sent = 0u, c_recvd = 0u;
    uint8_t  rx[ULDP_MAX_PAYLOAD];

    uint32_t start_us = uldp_now_us();
    while (s_recvd < total || c_recvd < total) {
        uint32_t now = uldp_now_us();

        /* Client sends using zero-copy TX API */
        while (c_sent < total && uldp_tx_available(&client) > 0u) {
            uint16_t cap = 0u;
            uint8_t *p = uldp_tx_alloc(&client, 256u, &cap);
            if (!p) break;
            uint16_t plen = (uint16_t)(16u + (c_sent % 240u));
            p[0] = (uint8_t)(c_sent & 0xFFu);
            p[1] = (uint8_t)((c_sent >> 8) & 0xFFu);
            for (uint16_t k = 2u; k < plen; k++) {
                p[k] = (uint8_t)((c_sent + k) & 0xFFu);
            }
            assert(uldp_tx_commit(&client, plen, ULDP_FLAG_FAST, now) == ULDP_OK);
            c_sent++;
        }

        /* Server receives and echoes back */
        (void)uldp_udp_drain_rx(&srv_udp, &server, 64, now);
        (void)uldp_tick(&server, now);

        uint16_t rlen = 0u;
        while (uldp_rx_available(&server) > 0u && uldp_tx_available(&server) > 0u) {
            const uint8_t *rp = uldp_rx_peek(&server, &rlen, NULL);
            assert(rp != NULL);
            uint32_t id = (uint32_t)rp[0] | ((uint32_t)rp[1] << 8);
            assert(id == s_recvd);
            assert(uldp_send(&server, rp, rlen, ULDP_FLAG_FAST, now) == ULDP_OK);
            uldp_rx_consume(&server);
            s_recvd++;
            s_sent++;
        }

        /* Client receives echoes */
        (void)uldp_udp_drain_rx(&cli_udp, &client, 64, now);
        (void)uldp_tick(&client, now);

        while (uldp_recv(&client, rx, sizeof(rx), &rlen, NULL) == ULDP_OK) {
            uint32_t id = (uint32_t)rx[0] | ((uint32_t)rx[1] << 8);
            uint16_t exp_len = (uint16_t)(16u + (c_recvd % 240u));
            assert(id == c_recvd);
            assert(rlen == exp_len);
            for (uint16_t k = 2u; k < rlen; k++) {
                assert(rx[k] == (uint8_t)((c_recvd + k) & 0xFFu));
            }
            c_recvd++;
        }

        /* Guard against hang (5 second timeout) */
        assert((uint32_t)(uldp_now_us() - start_us) < 5000000u);
    }

    uint32_t elapsed_us = uldp_now_us() - start_us;
    uldp_stats_t cs, ss;
    uldp_get_stats(&client, &cs);
    uldp_get_stats(&server, &ss);

    printf("[OK] Exchanged %u round-trip messages in %u us (srtt=%u us, tx_pkts=%u, retx=%u)\n",
           total, elapsed_us, uldp_get_rtt_us(&client), cs.tx_packets,
           cs.tx_fast_retx + cs.tx_rto_retx);

    /* Graceful FIN close */
    assert(uldp_close(&client, uldp_now_us()) == ULDP_OK);
    for (int i = 0; i < 200; i++) {
        uint32_t now = uldp_now_us();
        (void)uldp_udp_drain_rx(&srv_udp, &server, 32, now);
        (void)uldp_tick(&server, now);
        if (uldp_get_state(&server) == ULDP_STATE_CLOSE_WAIT) {
            (void)uldp_close(&server, now);
        }
        (void)uldp_udp_drain_rx(&cli_udp, &client, 32, now);
        (void)uldp_tick(&client, now);
        if (uldp_get_state(&client) == ULDP_STATE_CLOSED &&
            uldp_get_state(&server) == ULDP_STATE_CLOSED) {
            break;
        }
    }

    assert(uldp_get_state(&client) == ULDP_STATE_CLOSED);
    assert(uldp_get_state(&server) == ULDP_STATE_CLOSED);

    uldp_udp_close(&cli_udp);
    uldp_udp_close(&srv_udp);

    printf("UDP INTEGRATION TEST PASSED!\n");
    return 0;
}
