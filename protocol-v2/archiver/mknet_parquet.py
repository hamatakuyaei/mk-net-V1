"""
MK-Net binary frame decoder and high-compression Apache Parquet (ZSTD + Delta) writer.

Wire format matches protocol-v2/include/mknet_proto.h and server/internal/proto/mknet.go
(Big Endian, 32-byte fixed header + 0..224 B optional extra binary payload).
"""

from __future__ import annotations

import os
import struct
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, List, Optional, Tuple

import pyarrow as pa
import pyarrow.parquet as pq

MKNET_MAGIC = 0x4D
MKNET_VERSION = 1
MKNET_HDR_SIZE = 32
MSG_SAMPLE = 1

_HDR_STRUCT = struct.Struct(">BBBB I H H I I i i i")

MKNET_SCHEMA = pa.schema(
    [
        pa.field("station_id", pa.uint32(), nullable=False),
        pa.field("session_id", pa.uint16(), nullable=False),
        pa.field("seq_no", pa.uint32(), nullable=False),
        pa.field("server_utc_us", pa.int64(), nullable=False),
        pa.field("esp_ts_us", pa.uint32(), nullable=False),
        pa.field("accel_x_ug", pa.int32(), nullable=False),
        pa.field("accel_y_ug", pa.int32(), nullable=False),
        pa.field("accel_z_ug", pa.int32(), nullable=False),
        pa.field("status_flags", pa.uint16(), nullable=False),
        pa.field("flags", pa.uint8(), nullable=False),
        pa.field("extra_data", pa.binary(), nullable=True),
    ]
)

# Column-level encodings optimized for 100 Hz seismic integer time series
_COLUMN_ENCODINGS = {
    "seq_no": "DELTA_BINARY_PACKED",
    "server_utc_us": "DELTA_BINARY_PACKED",
    "esp_ts_us": "DELTA_BINARY_PACKED",
    "accel_x_ug": "DELTA_BINARY_PACKED",
    "accel_y_ug": "DELTA_BINARY_PACKED",
    "accel_z_ug": "DELTA_BINARY_PACKED",
}


def decode_mknet_sample(raw: bytes, recv_utc_us: Optional[int] = None) -> Optional[Tuple]:
    """Decode one 32+N byte MK-Net SAMPLE frame. Returns tuple matching MKNET_SCHEMA or None."""
    if len(raw) < MKNET_HDR_SIZE:
        return None
    magic, ver_type, flags, extra_len, station_id, session_id, status_flags, seq_no, esp_ts_us, ax, ay, az = (
        _HDR_STRUCT.unpack_from(raw, 0)
    )
    if magic != MKNET_MAGIC or (ver_type >> 4) != MKNET_VERSION:
        return None
    if (ver_type & 0x0F) != MSG_SAMPLE:
        return None
    if MKNET_HDR_SIZE + extra_len != len(raw):
        return None

    ts = recv_utc_us if recv_utc_us is not None else time.time_ns() // 1000
    extra = raw[MKNET_HDR_SIZE:] if extra_len > 0 else b""
    return (
        station_id,
        session_id,
        seq_no,
        ts,
        esp_ts_us,
        ax,
        ay,
        az,
        status_flags,
        flags,
        extra,
    )


def encode_mknet_sample(
    station_id: int,
    session_id: int,
    seq_no: int,
    esp_ts_us: int,
    ax_ug: int,
    ay_ug: int,
    az_ug: int,
    status_flags: int = 1,
    flags: int = 0,
    extra: bytes = b"",
) -> bytes:
    """Encode a 32+N byte MK-Net SAMPLE frame (useful for testing & tooling)."""
    if len(extra) > 224:
        raise ValueError("extra_data exceeds 224 bytes")
    hdr = _HDR_STRUCT.pack(
        MKNET_MAGIC,
        (MKNET_VERSION << 4) | MSG_SAMPLE,
        flags,
        len(extra),
        station_id,
        session_id,
        status_flags,
        seq_no,
        esp_ts_us,
        ax_ug,
        ay_ug,
        az_ug,
    )
    return hdr + extra


@dataclass
class MemoryHourBuffer:
    """In-memory columnar buffer holding up to 1 hour of 100 Hz samples with ZERO disk I/O."""

    station_id: List[int] = field(default_factory=list)
    session_id: List[int] = field(default_factory=list)
    seq_no: List[int] = field(default_factory=list)
    server_utc_us: List[int] = field(default_factory=list)
    esp_ts_us: List[int] = field(default_factory=list)
    accel_x_ug: List[int] = field(default_factory=list)
    accel_y_ug: List[int] = field(default_factory=list)
    accel_z_ug: List[int] = field(default_factory=list)
    status_flags: List[int] = field(default_factory=list)
    flags: List[int] = field(default_factory=list)
    extra_data: List[bytes] = field(default_factory=list)

    def append_tuple(self, row: Tuple) -> None:
        self.station_id.append(row[0])
        self.session_id.append(row[1])
        self.seq_no.append(row[2])
        self.server_utc_us.append(row[3])
        self.esp_ts_us.append(row[4])
        self.accel_x_ug.append(row[5])
        self.accel_y_ug.append(row[6])
        self.accel_z_ug.append(row[7])
        self.status_flags.append(row[8])
        self.flags.append(row[9])
        self.extra_data.append(row[10])

    def __len__(self) -> int:
        return len(self.station_id)

    def to_table(self) -> pa.Table:
        table = pa.table(
            {
                "station_id": pa.array(self.station_id, type=pa.uint32()),
                "session_id": pa.array(self.session_id, type=pa.uint16()),
                "seq_no": pa.array(self.seq_no, type=pa.uint32()),
                "server_utc_us": pa.array(self.server_utc_us, type=pa.int64()),
                "esp_ts_us": pa.array(self.esp_ts_us, type=pa.uint32()),
                "accel_x_ug": pa.array(self.accel_x_ug, type=pa.int32()),
                "accel_y_ug": pa.array(self.accel_y_ug, type=pa.int32()),
                "accel_z_ug": pa.array(self.accel_z_ug, type=pa.int32()),
                "status_flags": pa.array(self.status_flags, type=pa.uint16()),
                "flags": pa.array(self.flags, type=pa.uint8()),
                "extra_data": pa.array(self.extra_data, type=pa.binary()),
            },
            schema=MKNET_SCHEMA,
        )
        # Sorting by (station_id, server_utc_us, seq_no) maximizes delta compression across stations
        return table.sort_by(
            [
                ("station_id", "ascending"),
                ("server_utc_us", "ascending"),
                ("seq_no", "ascending"),
            ]
        )

    def clear(self) -> None:
        self.station_id.clear()
        self.session_id.clear()
        self.seq_no.clear()
        self.server_utc_us.clear()
        self.esp_ts_us.clear()
        self.accel_x_ug.clear()
        self.accel_y_ug.clear()
        self.accel_z_ug.clear()
        self.status_flags.clear()
        self.flags.clear()
        self.extra_data.clear()


def write_parquet_atomic(table: pa.Table, target_path: Path, compression_level: int = 9) -> Path:
    """Write a highly compressed Parquet file atomically (write temp -> os.replace)."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    pq.write_table(
        table,
        tmp_path,
        compression="zstd",
        compression_level=compression_level,
        data_page_version="2.0",
        use_dictionary=["station_id", "session_id", "status_flags", "flags", "extra_data"],
        column_encoding=_COLUMN_ENCODINGS,
        write_statistics=True,
    )
    os.replace(tmp_path, target_path)
    return target_path


def merge_parquet_files(
    input_paths: Iterable[Path],
    output_path: Path,
    compression_level: int = 12,
) -> Tuple[Path, int]:
    """Merge multiple hourly Parquet files into one sorted, compressed daily Parquet file."""
    tables: List[pa.Table] = []
    for p in sorted(input_paths):
        if p.exists() and p.stat().st_size > 0:
            tables.append(pq.read_table(p, schema=MKNET_SCHEMA))

    if not tables:
        raise ValueError("no non-empty hourly parquet files to merge")

    merged = pa.concat_tables(tables, promote_options="none").sort_by(
        [
            ("station_id", "ascending"),
            ("server_utc_us", "ascending"),
            ("seq_no", "ascending"),
        ]
    )
    write_parquet_atomic(merged, output_path, compression_level=compression_level)
    return output_path, merged.num_rows
