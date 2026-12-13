"""
mknet-archiver: Low-wear, RAM-buffered archival worker for MK-Net.

Architecture:
  1. Subscribes to mknet-ingest (/v1/mknet?role=subscriber) over local loopback WebSocket.
  2. Buffers the current UTC hour purely in RAM (ZERO SSD/SD card writes during the hour!).
  3. At each UTC hour rollover:
       - Writes ONE hourly Parquet (DELTA_BINARY_PACKED + ZSTD) into WORK_DIR (default /dev/shm tmpfs)
       - Uploads data/YYYY/MM/DD/HH.parquet to Hugging Face Datasets via HTTP API
  4. At UTC day rollover (once per day):
       - Merges the day's hourly Parquets into ONE daily YYYY-MM-DD.parquet
       - Writes it ONCE to persistent ARCHIVE_DIR (minimal SSD/SD wear!)
       - Atomically updates Hugging Face (adds daily parquet + deletes 24 hourly files in 1 commit)
       - Cleans up temporary hourly files in WORK_DIR
  5. At UTC month rollover (once per month):
       - Runs Hugging Face super_squash_history() to keep repo history tiny forever
       - Uploads the previous month's daily Parquets to a new Zenodo monthly deposit
"""

from __future__ import annotations

import asyncio
import logging
import os
import signal
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import websockets

from hf_uploader import HFDatasetUploader
from mknet_parquet import MemoryHourBuffer, decode_mknet_sample, merge_parquet_files, write_parquet_atomic
from zenodo_publisher import ZenodoPublisher

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [%(name)s] %(levelname)s %(message)s",
)
log = logging.getLogger("mknet.archiver")


def utc_hour_key(dt: datetime) -> Tuple[str, str, str, str]:
    return (f"{dt.year:04d}", f"{dt.month:02d}", f"{dt.day:02d}", f"{dt.hour:02d}")


class MKNetArchiver:
    def __init__(
        self,
        ws_url: str,
        work_dir: Path,
        archive_dir: Path,
        hf: HFDatasetUploader,
        zenodo: Optional[ZenodoPublisher] = None,
        stations_meta: Optional[Path] = None,
        zenodo_auto_publish: bool = False,
        flush_interval_sec: int = 3600,
    ) -> None:
        self.ws_url = ws_url
        self.work_dir = work_dir
        self.archive_dir = archive_dir
        self.hf = hf
        self.zenodo = zenodo
        self.stations_meta = stations_meta
        self.zenodo_auto_publish = zenodo_auto_publish
        self.flush_interval_sec = flush_interval_sec

        self.buf = MemoryHourBuffer()
        self.current_key: Tuple[str, str, str, str] = utc_hour_key(datetime.now(timezone.utc))
        # Tracks hourly files written for each UTC day: "YYYY-MM-DD" -> [(local_path, remote_path)]
        self.day_hourly_files: Dict[str, List[Tuple[Path, str]]] = {}
        self.stop_event = asyncio.Event()

    def _hourly_local_path(self, y: str, m: str, d: str, h: str) -> Path:
        return self.work_dir / "hourly" / y / m / d / f"{h}.parquet"

    def _daily_archive_path(self, y: str, m: str, d: str) -> Path:
        return self.archive_dir / y / m / f"{y}-{m}-{d}.parquet"

    async def flush_hour(self, key: Tuple[str, str, str, str]) -> Optional[Path]:
        """Flush RAM buffer to a single hourly Parquet in WORK_DIR and upload to Hugging Face."""
        if len(self.buf) == 0:
            return None

        # Swap out RAM buffer immediately so WS ingestion never stalls during compression/upload
        old_buf = self.buf
        self.buf = MemoryHourBuffer()
        sample_count = len(old_buf)

        y, m, d, h = key
        local_path = self._hourly_local_path(y, m, d, h)

        def _write_and_upload() -> Tuple[Path, str]:
            table = old_buf.to_table()
            write_parquet_atomic(table, local_path, compression_level=9)
            size_kb = local_path.stat().st_size / 1024.0
            log.info(
                "Flushed %d samples -> %s (%.1f KB, %.2f B/sample)",
                sample_count,
                local_path,
                size_kb,
                (local_path.stat().st_size / sample_count),
            )
            remote_path = self.hf.upload_hourly(local_path, y, m, d, h)
            return local_path, remote_path

        try:
            written_path, remote_path = await asyncio.to_thread(_write_and_upload)
            day_str = f"{y}-{m}-{d}"
            self.day_hourly_files.setdefault(day_str, []).append((written_path, remote_path))
            return written_path
        except Exception as exc:
            log.error("Hourly flush/upload failed for %s-%s-%s %s:00 UTC: %s", y, m, d, h, exc)
            return None

    async def compact_day(self, y: str, m: str, d: str) -> Optional[Path]:
        """Merge all hourly files for (y, m, d) into 1 persistent daily Parquet & compact on HF."""
        day_str = f"{y}-{m}-{d}"
        entries = self.day_hourly_files.get(day_str, [])
        hourly_dir = self.work_dir / "hourly" / y / m / d
        local_files = sorted(hourly_dir.glob("*.parquet")) if hourly_dir.exists() else []
        if not local_files:
            return None

        remote_paths = [rp for _, rp in entries] or [
            f"data/{y}/{m}/{d}/{p.stem}.parquet" for p in local_files
        ]
        daily_target = self._daily_archive_path(y, m, d)

        def _merge_and_commit() -> Path:
            out_path, row_count = merge_parquet_files(local_files, daily_target, compression_level=12)
            log.info(
                "Compacted daily archive %s (%d rows, %.2f MB)",
                out_path,
                row_count,
                out_path.stat().st_size / (1024 * 1024),
            )
            self.hf.commit_daily_compaction(out_path, y, m, d, remote_paths)
            # Clean up temporary hourly files from tmpfs/work_dir
            for lf in local_files:
                try:
                    lf.unlink(missing_ok=True)
                except OSError:
                    pass
            return out_path

        try:
            res = await asyncio.to_thread(_merge_and_commit)
            self.day_hourly_files.pop(day_str, None)
            return res
        except Exception as exc:
            log.error("Daily compaction failed for %s: %s", day_str, exc)
            return None

    async def run_monthly_maintenance(self, prev_year: str, prev_month: str) -> None:
        """Squash HF history once a month and publish previous month's archive to Zenodo."""
        ym = f"{prev_year}-{prev_month}"

        def _work() -> None:
            try:
                self.hf.squash_monthly_history(ym)
            except Exception as exc:
                log.error("HF monthly history squash failed for %s: %s", ym, exc)

            if self.zenodo is not None:
                try:
                    res = self.zenodo.publish_month(
                        archive_dir=self.archive_dir,
                        year_month=ym,
                        stations_metadata_path=self.stations_meta,
                        auto_publish=self.zenodo_auto_publish,
                    )
                    log.info("Zenodo monthly job result for %s: %s", ym, res)
                except Exception as exc:
                    log.error("Zenodo monthly publish failed for %s: %s", ym, exc)

        await asyncio.to_thread(_work)

    async def _scheduler_loop(self) -> None:
        """Checks every second for UTC hour / day / month rollovers."""
        while not self.stop_event.is_set():
            try:
                await asyncio.wait_for(self.stop_event.wait(), timeout=1.0)
                break
            except asyncio.TimeoutError:
                pass

            now = datetime.now(timezone.utc)
            new_key = utc_hour_key(now)
            if new_key != self.current_key:
                prev_key = self.current_key
                self.current_key = new_key

                await self.flush_hour(prev_key)

                # Day rollover -> compact previous day into 1 daily Parquet
                if (new_key[0], new_key[1], new_key[2]) != (prev_key[0], prev_key[1], prev_key[2]):
                    await self.compact_day(prev_key[0], prev_key[1], prev_key[2])

                # Month rollover -> squash HF history + Zenodo monthly deposit
                if (new_key[0], new_key[1]) != (prev_key[0], prev_key[1]):
                    await self.run_monthly_maintenance(prev_key[0], prev_key[1])

    async def _ws_consumer_loop(self) -> None:
        backoff = 1.0
        while not self.stop_event.is_set():
            try:
                log.info("Connecting to mknet-ingest subscriber feed: %s", self.ws_url)
                async with websockets.connect(self.ws_url, max_size=4096, ping_interval=15) as ws:
                    log.info("Subscribed to live MK-Net binary stream")
                    backoff = 1.0
                    while not self.stop_event.is_set():
                        try:
                            msg = await asyncio.wait_for(ws.recv(), timeout=0.5)
                        except asyncio.TimeoutError:
                            continue
                        if isinstance(msg, (bytes, bytearray)):
                            row = decode_mknet_sample(bytes(msg))
                            if row is not None:
                                self.buf.append_tuple(row)
            except Exception as exc:
                if self.stop_event.is_set():
                    break
                log.warning("Subscriber disconnected (%s); reconnecting in %.1fs", exc, backoff)
                try:
                    await asyncio.wait_for(self.stop_event.wait(), timeout=backoff)
                except asyncio.TimeoutError:
                    pass
                backoff = min(backoff * 2.0, 15.0)

    async def run(self) -> None:
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self.archive_dir.mkdir(parents=True, exist_ok=True)
        log.info(
            "MK-Net Archiver started (work_dir=%s, archive_dir=%s, hf_repo=%s, dry_run=%s)",
            self.work_dir,
            self.archive_dir,
            self.hf.repo_id or "<unset>",
            self.hf.dry_run,
        )
        await asyncio.gather(self._ws_consumer_loop(), self._scheduler_loop())
        # Graceful shutdown: flush any remaining in-RAM samples
        if len(self.buf) > 0:
            log.info("Graceful shutdown: flushing %d buffered samples...", len(self.buf))
            await self.flush_hour(self.current_key)


def main() -> None:
    ws_url = os.getenv("MKNET_SUBSCRIBE_URL", "ws://127.0.0.1:8080/v1/mknet?role=subscriber")
    default_work = "/dev/shm/mknet-archiver" if Path("/dev/shm").exists() else "./tmp/mknet-archiver"
    work_dir = Path(os.getenv("WORK_DIR", default_work))
    archive_dir = Path(os.getenv("ARCHIVE_DIR", "./data/archive"))
    dry_run = os.getenv("DRY_RUN", "false").lower() == "true"

    hf = HFDatasetUploader(
        repo_id=os.getenv("HF_REPO_ID", ""),
        token=os.getenv("HF_TOKEN", ""),
        private=os.getenv("HF_PRIVATE", "false").lower() == "true",
        dry_run=dry_run,
    )

    zenodo_token = os.getenv("ZENODO_TOKEN", "")
    zenodo = ZenodoPublisher(
        token=zenodo_token,
        sandbox=os.getenv("ZENODO_SANDBOX", "false").lower() == "true",
        creator_name=os.getenv("ZENODO_CREATOR_NAME", "MK-Net Project"),
        affiliation=os.getenv("ZENODO_AFFILIATION", "MK-Net Citizen Strong-Motion Network"),
        community_id=os.getenv("ZENODO_COMMUNITY", ""),
        dry_run=dry_run or not zenodo_token,
    )

    meta_str = os.getenv("STATIONS_METADATA_PATH", "").strip()
    stations_meta = Path(meta_str) if meta_str else None

    archiver = MKNetArchiver(
        ws_url=ws_url,
        work_dir=work_dir,
        archive_dir=archive_dir,
        hf=hf,
        zenodo=zenodo,
        stations_meta=stations_meta,
        zenodo_auto_publish=os.getenv("ZENODO_AUTO_PUBLISH", "false").lower() == "true",
    )

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, archiver.stop_event.set)
        except NotImplementedError:
            pass

    try:
        loop.run_until_complete(archiver.run())
    finally:
        loop.close()


if __name__ == "__main__":
    main()
