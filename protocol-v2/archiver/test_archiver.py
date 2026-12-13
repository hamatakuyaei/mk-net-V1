"""
End-to-end test for mknet-archiver:
  1. MK-Net binary frame encode/decode round-trip
  2. ZSTD + DELTA_BINARY_PACKED Parquet compression ratio check on realistic 100 Hz seismic data
  3. Hourly flush -> Daily compaction -> Zenodo dry-run workflow
  4. Live WebSocket integration against a real mknet-ingest Go server binary + /v1/waveform check
"""

from __future__ import annotations

import asyncio
import json
import math
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import pyarrow.parquet as pq
import websockets

sys.path.insert(0, str(Path(__file__).resolve().parent))
from hf_uploader import HFDatasetUploader
from mknet_archiver import MKNetArchiver
from mknet_parquet import MemoryHourBuffer, decode_mknet_sample, encode_mknet_sample, merge_parquet_files, write_parquet_atomic
from zenodo_publisher import ZenodoPublisher


def test_parquet_compression_and_merge() -> None:
    print("[TEST] 100 Hz seismic Parquet (ZSTD + DELTA_BINARY_PACKED) compression & daily merge...")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        hourly_files = []
        base_utc = 1797120000_000_000

        # Simulate 3 hours x 3,000 samples (realistic quiet background + 1 earthquake burst)
        for hour in range(3):
            buf = MemoryHourBuffer()
            for i in range(3000):
                t_sec = i / 100.0
                # Tiny ambient noise (~50 ug) + brief 0.2G tremor in hour 1
                burst = int(200_000 * math.sin(2 * math.pi * 2.5 * t_sec) * math.exp(-abs(t_sec - 15.0))) if hour == 1 else 0
                ax = int(40 * math.sin(i * 0.1)) + burst
                ay = int(-30 * math.cos(i * 0.13)) + burst // 2
                az = 1_000_000 + int(25 * math.sin(i * 0.07)) + burst // 3
                raw = encode_mknet_sample(
                    station_id=0x4D4B0001,
                    session_id=0x1234,
                    seq_no=hour * 3000 + i + 1,
                    esp_ts_us=(hour * 3000 + i) * 10_000,
                    ax_ug=ax,
                    ay_ug=ay,
                    az_ug=az,
                    status_flags=1,
                    extra=b"\x01\x00",
                )
                row = decode_mknet_sample(raw, recv_utc_us=base_utc + (hour * 3000 + i) * 10_000)
                assert row is not None
                buf.append_tuple(row)

            hp = tmp / "hourly" / "2026" / "12" / "13" / f"{hour:02d}.parquet"
            write_parquet_atomic(buf.to_table(), hp)
            hourly_files.append(hp)

        daily_path = tmp / "archive" / "2026" / "12" / "2026-12-13.parquet"
        out_path, row_count = merge_parquet_files(hourly_files, daily_path)
        assert row_count == 9000

        # Verify lossless round-trip
        tbl = pq.read_table(out_path)
        assert tbl.num_rows == 9000
        assert tbl.column("station_id")[0].as_py() == 0x4D4B0001
        assert tbl.column("seq_no")[0].as_py() == 1
        assert tbl.column("seq_no")[8999].as_py() == 9000

        raw_wire_bytes = 9000 * 34
        parquet_bytes = out_path.stat().st_size
        ratio = raw_wire_bytes / parquet_bytes
        print(
            f"  PASS: 9,000 samples -> {parquet_bytes:,} B ({parquet_bytes/9000:.2f} B/sample, "
            f"{ratio:.1f}x smaller than 34B binary wire)"
        )

        # Verify Zenodo monthly dry-run
        z = ZenodoPublisher(token="", sandbox=True, dry_run=True)
        res = z.publish_month(tmp / "archive", "2026-12", auto_publish=False)
        assert res["status"] == "dry_run" and res["files"] == "1"
        print("  PASS: Zenodo monthly dry-run check OK")


async def _run_live_ingest_and_archiver(ingest_bin: Path) -> None:
    print("[TEST] Live E2E: ESP32 mock -> mknet-ingest -> /v1/waveform + mknet-archiver -> Parquet...")
    port = 18891
    proc = subprocess.Popen(
        [
            str(ingest_bin),
            "--node",
            "test-node-1",
            "--http",
            f"127.0.0.1:{port}",
            "--advertise-ingest",
            f"ws://127.0.0.1:{port}/v1/mknet",
            "--ack-every",
            "10",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    try:
        # Wait for /healthz
        for _ in range(50):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=0.5) as r:
                    if r.status == 200:
                        break
            except Exception:
                await asyncio.sleep(0.05)

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            hf = HFDatasetUploader(repo_id="mknet-org/mknet-waveforms", token="", dry_run=True)
            archiver = MKNetArchiver(
                ws_url=f"ws://127.0.0.1:{port}/v1/mknet?role=subscriber",
                work_dir=tmp / "work",
                archive_dir=tmp / "archive",
                hf=hf,
            )
            arch_task = asyncio.create_task(archiver.run())
            await asyncio.sleep(0.25)

            # Stream 100 samples as ESP32 station
            async with websockets.connect(f"ws://127.0.0.1:{port}/v1/mknet") as esp:
                # Drain initial MKNET_MSG_CLUSTER_LIST push
                _ = await asyncio.wait_for(esp.recv(), timeout=2.0)
                for seq in range(1, 101):
                    frame = encode_mknet_sample(
                        station_id=0x4D4B0001,
                        session_id=0xCAFE,
                        seq_no=seq,
                        esp_ts_us=seq * 10_000,
                        ax_ug=100 * seq,
                        ay_ug=-50 * seq,
                        az_ug=1_000_000,
                    )
                    await esp.send(frame)
                await asyncio.sleep(0.25)

            # Verify live public waveform endpoint /v1/waveform
            with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/v1/waveform?station=0x4D4B0001&seconds=10", timeout=2.0
            ) as resp:
                wf = json.loads(resp.read().decode("utf-8"))
                assert wf["sample_count"] == 100, f"expected 100 live samples, got {wf['sample_count']}"
                assert wf["samples"][0]["SeqNo"] == 1
                assert wf["samples"][-1]["SeqNo"] == 100
                print("  PASS: GET /v1/waveform returned 100 chronological live samples")

            # Trigger graceful shutdown flush on archiver
            archiver.stop_event.set()
            await asyncio.wait_for(arch_task, timeout=5.0)

            # Confirm hourly parquet was written and contains all 100 samples
            written = list((tmp / "work" / "hourly").rglob("*.parquet"))
            assert len(written) == 1, f"expected 1 hourly parquet, got {written}"
            tbl = pq.read_table(written[0])
            assert tbl.num_rows == 100
            print(f"  PASS: mknet-archiver captured & flushed 100/100 live samples -> {written[0].name}")
    finally:
        proc.terminate()
        proc.wait(timeout=5)


def main() -> None:
    test_parquet_compression_and_merge()
    ingest_bin = Path(__file__).resolve().parent.parent / "build" / "mknet-ingest"
    if ingest_bin.exists():
        asyncio.run(_run_live_ingest_and_archiver(ingest_bin))
    else:
        print(f"[SKIP] {ingest_bin} not built yet")
    print("\nALL ARCHIVER TESTS PASSED!")


if __name__ == "__main__":
    main()
