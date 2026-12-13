/**
 * @file test_mknet_c_proto.c
 * @brief Verify C99 mknet_proto.h binary codec, ACK decode, and C99->Go byte compatibility.
 */

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "mknet_proto.h"

int main(void) {
    mknet_frame_t in;
    memset(&in, 0, sizeof(in));
    in.msg_type     = MKNET_MSG_SAMPLE;
    in.flags        = MKNET_FLAG_ACK_REQ | MKNET_FLAG_TRIGGERED;
    in.extra_len    = 4u;
    in.station_id   = 0x4D4B0001u;
    in.session_id   = 0x1234u;
    in.status_flags = 0x0001u;
    in.seq_no       = 98765u;
    in.esp_ts_us    = 12345678u;
    in.accel_ug[0]  = -123456;
    in.accel_ug[1]  = 456789;
    in.accel_ug[2]  = 1000000;

    uint8_t extra[4] = { 0xDEu, 0xADu, 0xBEu, 0xEFu };
    uint8_t wire[MKNET_MAX_FRAME_SIZE];

    uint16_t n = mknet_encode(wire, sizeof(wire), &in, extra);
    assert(n == MKNET_HDR_SIZE + 4u);
    assert(wire[0] == 0x4Du);
    assert(wire[1] == 0x11u);

    mknet_frame_t out;
    const uint8_t *out_extra = NULL;
    assert(mknet_decode(wire, n, &out, &out_extra));
    assert(out.station_id == in.station_id);
    assert(out.session_id == in.session_id);
    assert(out.seq_no == in.seq_no);
    assert(out.accel_ug[0] == -123456);
    assert(out.accel_ug[1] == 456789);
    assert(out.accel_ug[2] == 1000000);
    assert(out_extra != NULL && memcmp(out_extra, extra, 4u) == 0);

    /* Verify 64-bit UTC microsecond ACK decoding */
    mknet_frame_t ack_f;
    memset(&ack_f, 0, sizeof(ack_f));
    int64_t utc_us = 1796726400123456LL;
    ack_f.msg_type   = MKNET_MSG_ACK;
    ack_f.station_id = 0x4D4B0001u;
    ack_f.session_id = 0x1234u;
    ack_f.seq_no     = 98765u;
    ack_f.esp_ts_us  = 12345678u;
    ack_f.accel_ug[0] = (int32_t)((uint64_t)utc_us >> 32);
    ack_f.accel_ug[1] = (int32_t)((uint64_t)utc_us & 0xFFFFFFFFu);

    uint16_t an = mknet_encode(wire, sizeof(wire), &ack_f, NULL);
    assert(an == MKNET_HDR_SIZE);

    mknet_ack_t ack_out;
    assert(mknet_decode_ack(wire, an, &ack_out));
    assert(ack_out.acked_seq_no == 98765u);
    assert(ack_out.server_utc_us == utc_us);

    printf("C99 mknet_proto.h unit test PASS!\n");
    return 0;
}
