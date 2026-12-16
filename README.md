# MK-Net v2 — 超低遅延・N台冗長 民間強震観測網プラットフォーム

**MK-Net v2** は、ESP32（無印）などの低スペック機器から **100 Hz 3 軸加速度＋任意バイナリ** を超低遅延・高信頼に収集し、**最小 1 台から N 台の冗長クラスタ**、**即時公開波形**、**Hugging Face 毎時 Parquet 公開**、**Zenodo 月次 DOI アーカイブ** までを一貫して運用できるシステムです。

> [!NOTE]
> 旧バージョン（Node.js / Cloudflare Workers / HTTPS POST ベースの現行版一式）は [`legacy-v1/`](./legacy-v1/) にそのままアーカイブされています。

---

## システム全体構成（3 層アーキテクチャ）

```text
[ESP32 x N台 (100 Hz・3軸 µg + 補助バイナリ)]
       │  WSS Binary (/v1/mknet) via Cloudflare Tunnel (ポート開放不要)
       ▼
[mknet-ingest クラスタ (Go 1.24・外部依存ゼロ・182 ns/sample)]
  ├── ① 即時公開波形: GET /v1/waveform (直近60秒 / 7,200 samples @ 120Hz) / GET /v1/stations / WS ?role=subscriber(&coalesce=1)
  ├── 冗長同期 (方法B): Gossip自動発見 + フルデュプレックスメッシュ + O(1) 64-bit 重複排除
  │                     + 接続中 ESP32 への動的ノード配信 (MKNET_MSG_CLUSTER_LIST / NVS永続化)
  └── [mknet-archiver (RAMバッファ型・SSD/SD寿命保護)]
        ├── ② Hugging Face Datasets: 毎時 Parquet (DELTA+ZSTD) アップロード + 深夜日次統合 + 月次 squash
        └── ③ Zenodo DOI アーカイブ: 月次新規レコード (日別 Parquet + stations_metadata.json + README)
```

---

## ディレクトリ構成

```text
.
├── server/          # Go 1.24 製 N台冗長インジェストサーバー (mknet-ingest)
├── server-node/     # Node.js 20+ 製 外部依存ゼロ N台冗長サーバー (Go版と完全互換・混在クラスタ可)
├── web/             # MK-Net v2 対応リアルタイム Web モニター（独立パッケージ: Vite + Cloudflare Workers 静的配信）
├── archiver/        # RAMバッファ型 Parquet アーカイバ (Hugging Face 毎時 + Zenodo 月次)
├── deploy/          # Docker Compose / systemd / .env.example / DEPLOY_GUIDE.md
├── include/         # C99 共通ヘッダ (mknet_proto.h, uldp.h, uldp_esp.h, uldp_accel_pkt.h)
├── src/             # C99 コア実装 (mallocゼロ・ULDP プロトコルエンジン & ESP32/POSIX アダプタ)
├── esp/             # ESP-IDF コンポーネント定義
├── examples/        # ESP32 (ESP-IDF / Arduino) クライアント・サーバーサンプル（実機検証済み LSM6DSV16XTR + OLED 版含む）
├── tests/           # C99 ユニット・カオス・非対称・ESP32 100 Hz テスト
├── bench/           # CPU / UDP RTT / スループット / ロス回復ベンチマーク
├── docs/            # PROTOCOL_SPEC.md, ULDP_HANDOFF.md, CHAT_HISTORY.md
├── Makefile         # ビルド・テスト・ベンチマーク
└── legacy-v1/       # 旧バージョン（Node.js + MK-Net v2 互換受信 / Workers / 実機ファームウェア）アーカイブ
```

---

## クイックスタート（サーバー起動）

詳細は [`deploy/DEPLOY_GUIDE.md`](./deploy/DEPLOY_GUIDE.md) を参照してください。

### Docker Compose で起動（最小 1 台〜）
```bash
cd deploy
cp .env.example .env
cp stations_metadata.example.json stations_metadata.json
# .env に HF_REPO_ID, HF_TOKEN, ZENODO_TOKEN, MKNET_PUBLIC_URL 等を設定
# Node.js 版を使う場合は .env に MKNET_INGEST_DOCKERFILE=deploy/Dockerfile.ingest-node を指定

docker compose up -d --build
curl http://127.0.0.1:8080/healthz
```

### ビルド・テスト（ローカル検証）
```bash
# Go インジェストサーバーのビルド & 5台クラスタ・方法B テスト (-race 付き)
make server
make test-server

# Node.js インジェストサーバー（npm install 不要）& Go <-> Node.js 混在クラスタテスト
make test-server-node
# 単体起動例: node server-node/src/index.js --node mknet-1 --http 127.0.0.1:8080

# C99 コア・ESP32 100 Hz テスト
make all
make test
make test-esp32-100hz

# Python Archiver E2E テスト（Parquet 圧縮率・/v1/waveform・Zenodo dry-run）
python3 -m venv archiver/.venv
archiver/.venv/bin/pip install -r archiver/requirements.txt
archiver/.venv/bin/python archiver/test_archiver.py
```

---

## ドキュメント
- サーバー構築・HF/Zenodo 連携手順: [`deploy/DEPLOY_GUIDE.md`](./deploy/DEPLOY_GUIDE.md)
- N 台冗長（方法 B）・Cloudflare Tunnel 設計: [`server/deploy/REDUNDANCY_GUIDE.md`](./server/deploy/REDUNDANCY_GUIDE.md)
- ULDP プロトコル仕様書: [`docs/PROTOCOL_SPEC.md`](./docs/PROTOCOL_SPEC.md)
- 開発引き継ぎ・旧版不安定原因の診断まとめ: [`docs/ULDP_HANDOFF.md`](./docs/ULDP_HANDOFF.md)
- 設計・実装セッション会話ログ: [`docs/CHAT_HISTORY.md`](./docs/CHAT_HISTORY.md)
