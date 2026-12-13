"""
Zenodo monthly DOI archive publisher for MK-Net strong-motion seismic datasets.

Creates ONE new Zenodo record per month (keeping well under the 50 GB / 100 files
per-record quota and respecting Zenodo Fair Usage policy), bundling:
  - Daily ZSTD+Delta Parquet files (YYYY-MM-DD.parquet, up to 31 files)
  - stations_metadata.json (station locations, sensor models, calibration)
  - README.md (schema, units, UTC clock notes, license & citation guide)

Safe default: creates a DRAFT deposit unless --publish / ZENODO_AUTO_PUBLISH=true is set.
Supports Zenodo Sandbox (https://sandbox.zenodo.org/api) for risk-free dry testing.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
from pathlib import Path
from typing import Dict, List, Optional

import requests

log = logging.getLogger("mknet.zenodo")

ZENODO_PROD_API = "https://zenodo.org/api"
ZENODO_SANDBOX_API = "https://sandbox.zenodo.org/api"


def build_monthly_readme(year_month: str, file_names: List[str], creator: str) -> str:
    files_md = "\n".join(f"- `{name}`" for name in sorted(file_names))
    return f"""# MK-Net Strong-Motion Seismic Waveform Archive ({year_month} UTC)

Citizen-operated strong-motion seismograph network (**MK-Net**) continuous 100 Hz 3-axis acceleration archive.

## Files Included
{files_md}
- `stations_metadata.json` — Station registry (station_id, coordinates, sensor model, installation notes)

## Format & Schema
All waveform files use **Apache Parquet** (`DELTA_BINARY_PACKED` + `ZSTD` lossless compression).

| Column | Type | Description |
| :--- | :--- | :--- |
| `station_id` | `uint32` | Unique MK-Net station identifier |
| `session_id` | `uint16` | Boot session identifier of the ESP32 node |
| `seq_no` | `uint32` | Strictly monotonic 100 Hz sample sequence number |
| `server_utc_us` | `int64` | Server-synchronized UTC timestamp (Unix microseconds) |
| `esp_ts_us` | `uint32` | ESP32 monotonic hardware timer (microseconds) |
| `accel_x_ug`, `accel_y_ug`, `accel_z_ug` | `int32` | 3-axis acceleration in micro-g (`1,000,000 ug = 1 G = 980.665 Gal`) |
| `status_flags` | `uint16` | Sensor health / ADC / status bitmask |
| `flags` | `uint8` | Protocol flags (bit0=REPLAY, bit2=TRIGGERED) |
| `extra_data` | `binary` | Optional station auxiliary telemetry bytes |

## Quickstart (Python)
```python
import pandas as pd
df = pd.read_parquet("{year_month}-01.parquet")
df["accel_z_gal"] = df["accel_z_ug"] * 9.80665e-4
```

## License & Attribution
Released under **CC-BY-4.0** by {creator}. Please cite this Zenodo DOI when using MK-Net data in publications.
"""


class ZenodoPublisher:
    def __init__(
        self,
        token: str,
        sandbox: bool = False,
        creator_name: str = "MK-Net Project",
        affiliation: str = "MK-Net Citizen Strong-Motion Network",
        community_id: str = "",
        dry_run: bool = False,
    ) -> None:
        self.token = token.strip()
        self.base_url = ZENODO_SANDBOX_API if sandbox else ZENODO_PROD_API
        self.creator_name = creator_name
        self.affiliation = affiliation
        self.community_id = community_id.strip()
        self.dry_run = dry_run or not self.token

    def publish_month(
        self,
        archive_dir: Path,
        year_month: str,
        stations_metadata_path: Optional[Path] = None,
        auto_publish: bool = False,
    ) -> Dict[str, str]:
        """Upload all YYYY-MM-*.parquet files in archive_dir/YYYY/MM to a new Zenodo monthly record."""
        year, month = year_month.split("-")
        month_dir = archive_dir / year / month
        parquet_files = sorted(month_dir.glob(f"{year_month}-*.parquet"))
        if not parquet_files:
            raise FileNotFoundError(f"No daily parquet files found under {month_dir}")
        if len(parquet_files) > 95:
            raise ValueError(f"Too many files ({len(parquet_files)}) for a single Zenodo record (max 100)")

        readme_text = build_monthly_readme(
            year_month=year_month,
            file_names=[p.name for p in parquet_files],
            creator=self.creator_name,
        )

        if self.dry_run:
            total_mb = sum(p.stat().st_size for p in parquet_files) / (1024 * 1024)
            log.info(
                "[Zenodo DRY-RUN] Would create monthly record '%s' (%d parquet files, %.2f MB, publish=%s)",
                year_month,
                len(parquet_files),
                total_mb,
                auto_publish,
            )
            return {"status": "dry_run", "month": year_month, "files": str(len(parquet_files))}

        headers = {"Authorization": f"Bearer {self.token}"}

        # 1. Create a brand-new monthly deposit
        r = requests.post(f"{self.base_url}/deposit/depositions", json={}, headers=headers, timeout=30)
        r.raise_for_status()
        dep = r.json()
        dep_id = dep["id"]
        bucket_url = dep["links"]["bucket"]
        log.info("[Zenodo] Created draft deposit id=%s for %s", dep_id, year_month)

        # 2. Stream-upload each daily Parquet file via Bucket PUT (handles GB-scale files cleanly)
        for p in parquet_files:
            with p.open("rb") as fh:
                up = requests.put(f"{bucket_url}/{p.name}", data=fh, headers=headers, timeout=600)
                up.raise_for_status()
            log.info("[Zenodo] Uploaded %s (%.2f MB)", p.name, p.stat().st_size / (1024 * 1024))

        # 3. Upload README.md and stations_metadata.json
        up = requests.put(
            f"{bucket_url}/README.md",
            data=readme_text.encode("utf-8"),
            headers=headers,
            timeout=60,
        )
        up.raise_for_status()

        if stations_metadata_path and stations_metadata_path.exists():
            with stations_metadata_path.open("rb") as fh:
                up = requests.put(
                    f"{bucket_url}/stations_metadata.json",
                    data=fh,
                    headers=headers,
                    timeout=60,
                )
                up.raise_for_status()
        else:
            placeholder = json.dumps({"note": "Update stations_metadata.json before publishing"}, indent=2)
            up = requests.put(
                f"{bucket_url}/stations_metadata.json",
                data=placeholder.encode("utf-8"),
                headers=headers,
                timeout=60,
            )
            up.raise_for_status()

        # 4. Attach Zenodo academic metadata
        metadata: Dict = {
            "metadata": {
                "title": f"MK-Net Strong-Motion Seismic Waveform Archive ({year_month} UTC)",
                "upload_type": "dataset",
                "description": (
                    f"Continuous 100 Hz 3-axis strong-motion acceleration waveforms collected by "
                    f"MK-Net stations during {year_month} (UTC), stored as lossless Apache Parquet "
                    f"(DELTA_BINARY_PACKED + ZSTD)."
                ),
                "creators": [{"name": self.creator_name, "affiliation": self.affiliation}],
                "license": "cc-by-4.0",
                "keywords": ["seismology", "strong-motion", "earthquake", "accelerometer", "MK-Net", "Parquet"],
            }
        }
        if self.community_id:
            metadata["metadata"]["communities"] = [{"identifier": self.community_id}]

        mr = requests.put(
            f"{self.base_url}/deposit/depositions/{dep_id}",
            json=metadata,
            headers=headers,
            timeout=30,
        )
        mr.raise_for_status()

        result = {
            "status": "draft",
            "deposit_id": str(dep_id),
            "url": dep["links"].get("html", ""),
        }

        # 5. Optionally publish to mint DOI immediately
        if auto_publish:
            pr = requests.post(
                f"{self.base_url}/deposit/depositions/{dep_id}/actions/publish",
                headers=headers,
                timeout=60,
            )
            pr.raise_for_status()
            pub = pr.json()
            result["status"] = "published"
            result["doi"] = pub.get("doi", "")
            result["url"] = pub.get("links", {}).get("record_html", result["url"])
            log.info("[Zenodo] Published %s -> DOI %s", year_month, result["doi"])
        else:
            log.info("[Zenodo] Draft ready for review: %s", result["url"])

        return result


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    ap = argparse.ArgumentParser(description="Publish one month of MK-Net daily Parquet files to Zenodo")
    ap.add_argument("--archive-dir", default=os.getenv("ARCHIVE_DIR", "./data/archive"))
    ap.add_argument("--month", required=True, help="Target UTC month in YYYY-MM format")
    ap.add_argument("--stations-meta", default=os.getenv("STATIONS_METADATA_PATH", ""))
    ap.add_argument("--sandbox", action="store_true", default=os.getenv("ZENODO_SANDBOX", "false").lower() == "true")
    ap.add_argument("--publish", action="store_true", default=os.getenv("ZENODO_AUTO_PUBLISH", "false").lower() == "true")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    pub = ZenodoPublisher(
        token=os.getenv("ZENODO_TOKEN", ""),
        sandbox=args.sandbox,
        creator_name=os.getenv("ZENODO_CREATOR_NAME", "MK-Net Project"),
        affiliation=os.getenv("ZENODO_AFFILIATION", "MK-Net Citizen Strong-Motion Network"),
        community_id=os.getenv("ZENODO_COMMUNITY", ""),
        dry_run=args.dry_run,
    )
    meta_path = Path(args.stations_meta) if args.stations_meta else None
    res = pub.publish_month(Path(args.archive_dir), args.month, meta_path, auto_publish=args.publish)
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
