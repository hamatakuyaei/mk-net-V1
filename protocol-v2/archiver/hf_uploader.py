"""
Hugging Face Datasets uploader for MK-Net:
  - Hourly upload: data/YYYY/MM/DD/HH.parquet (single HTTP commit, zero git clone!)
  - Nightly compaction: atomically adds data/YYYY/MM/YYYY-MM-DD.parquet and deletes
    the 24 hourly files in ONE commit (keeps repo file count bounded to 365/year).
  - Monthly history squash: super_squash_history() keeps git history lightweight forever.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Iterable, List

from huggingface_hub import CommitOperationAdd, CommitOperationDelete, HfApi

log = logging.getLogger("mknet.hf")


class HFDatasetUploader:
    def __init__(self, repo_id: str, token: str, private: bool = False, dry_run: bool = False) -> None:
        self.repo_id = repo_id.strip()
        self.token = token.strip()
        self.private = private
        self.dry_run = dry_run or not (self.repo_id and self.token)
        self._api = None if self.dry_run else HfApi(token=self.token)
        self._ensured = False

    def ensure_repo(self) -> None:
        if self.dry_run or self._ensured:
            return
        assert self._api is not None
        self._api.create_repo(
            repo_id=self.repo_id,
            repo_type="dataset",
            private=self.private,
            exist_ok=True,
        )
        self._ensured = True

    def upload_hourly(self, local_path: Path, year: str, month: str, day: str, hour: str) -> str:
        remote_path = f"data/{year}/{month}/{day}/{hour}.parquet"
        if self.dry_run:
            log.info("[HF DRY-RUN] upload hourly %s -> %s:%s", local_path, self.repo_id or "<unset>", remote_path)
            return remote_path

        self.ensure_repo()
        assert self._api is not None
        self._api.upload_file(
            path_or_fileobj=str(local_path),
            path_in_repo=remote_path,
            repo_id=self.repo_id,
            repo_type="dataset",
            commit_message=f"data: hourly waveform {year}-{month}-{day} {hour}:00 UTC",
        )
        log.info("[HF] Uploaded hourly parquet -> %s", remote_path)
        return remote_path

    def commit_daily_compaction(
        self,
        daily_local_path: Path,
        year: str,
        month: str,
        day: str,
        hourly_remote_paths: Iterable[str],
    ) -> str:
        """Atomically add daily merged parquet and remove superseded hourly files in 1 commit."""
        daily_remote = f"data/{year}/{month}/{year}-{month}-{day}.parquet"
        hourly_list: List[str] = sorted(set(hourly_remote_paths))

        if self.dry_run:
            log.info(
                "[HF DRY-RUN] daily compact %s -> %s (delete %d hourly files)",
                daily_local_path,
                daily_remote,
                len(hourly_list),
            )
            return daily_remote

        self.ensure_repo()
        assert self._api is not None

        # Only delete hourly paths that currently exist in the repo to avoid 404 commit errors
        existing = set(self._api.list_repo_files(repo_id=self.repo_id, repo_type="dataset"))
        ops = [
            CommitOperationAdd(
                path_in_repo=daily_remote,
                path_or_fileobj=str(daily_local_path),
            )
        ]
        for hp in hourly_list:
            if hp in existing:
                ops.append(CommitOperationDelete(path_in_repo=hp))

        self._api.create_commit(
            repo_id=self.repo_id,
            repo_type="dataset",
            operations=ops,
            commit_message=f"data: compact daily waveform {year}-{month}-{day} UTC ({len(ops)-1} hourly merged)",
        )
        log.info("[HF] Daily compacted -> %s (removed %d hourly files)", daily_remote, len(ops) - 1)
        return daily_remote

    def squash_monthly_history(self, label: str) -> None:
        if self.dry_run:
            log.info("[HF DRY-RUN] super_squash_history(%s)", label)
            return
        self.ensure_repo()
        assert self._api is not None
        self._api.super_squash_history(
            repo_id=self.repo_id,
            repo_type="dataset",
            commit_message=f"chore: monthly history squash ({label})",
        )
        log.info("[HF] Squashed dataset git history (%s)", label)
