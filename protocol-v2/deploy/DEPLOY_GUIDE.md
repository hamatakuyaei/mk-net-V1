# MK-Net サーバー構築・運用ガイド（1 台スタート → N 台冗長対応）

このディレクトリ（`protocol-v2/deploy/`）を使うと、以下の 3 層すべてが **最小 1 台のサーバー** で立ち上がります：

1. **即時公開波形**（`mknet-ingest` Go サーバー）:
   - ESP32 受信: `wss://<ホスト>/v1/mknet`
   - 直近 60 秒ライブ波形 API: `GET /v1/waveform?station=0x4D4B0001&seconds=60`
   - 観測点一覧・PGA: `GET /v1/stations`
   - リアルタイム購読: `WS /v1/mknet?role=subscriber`
2. **Hugging Face Datasets（1 時間ごと Parquet 自動アップロード）**:
   - 1 時間分を **RAM 上にバッファリング**（毎時の SSD/SD 書き込みゼロ）
   - 毎時 00 分 UTC に `tmpfs`（`/dev/shm`）へ高圧縮 Parquet（`DELTA_BINARY_PACKED + ZSTD`）を書き出して HTTP API でアップロード
   - 深夜 UTC に前日 24 ファイルを **1 つの日次 Parquet へ統合**（HF 上でアトミックに 1 コミット置換＋ローカル永続領域へ 1 日 1 回だけ保存）
   - 月初に `super_squash_history()` で Git 履歴を自動圧縮
3. **Zenodo（月 1 回 DOI アーカイブ）**:
   - 月初に前月分の `YYYY-MM-DD.parquet` ＋ `stations_metadata.json` ＋ `README.md` を新規レコードへ自動アップロード（デフォルトは安全のため **ドラフト作成**、`ZENODO_AUTO_PUBLISH=true` で自動 DOI 公開）

---

## 1. 事前準備（トークン取得）

1. **Hugging Face Write トークン**:
   - https://huggingface.co/settings/tokens → Fine-grained token を作成（作成した Organization の Datasets への Write 権限を付与）。
   - `HF_REPO_ID` に `<Organization名>/mknet-waveforms` を設定（リポジトリ未作成でも自動作成されます）。
2. **Zenodo パーソナルアクセストークン**:
   - 最初はテスト用に **Zenodo Sandbox**（https://sandbox.zenodo.org ）でトークン発行（`deposit:write`, `deposit:actions`）し、`ZENODO_SANDBOX=true` で確認してから本番（https://zenodo.org ）へ切り替えるのが安全です。
3. **Cloudflare Tunnel**:
   - Cloudflare Zero Trust → Networks → Tunnels でトンネルを作成し、Public Hostname に `node1.mk-net.example.com` → `http://127.0.0.1:8080`（Docker 同梱時は `http://mknet-ingest:8080`）を登録。

---

## 2. 起動方法 A: Docker Compose（おすすめ・コマンド 1 発）

```bash
cd protocol-v2/deploy
cp .env.example .env
cp stations_metadata.example.json stations_metadata.json
# .env を編集して HF_REPO_ID, HF_TOKEN, ZENODO_TOKEN, MKNET_PUBLIC_URL 等を設定

# すでにホスト側で cloudflared を動かしている場合:
docker compose up -d --build

# cloudflared も Docker で一緒に起動する場合（.env に CLOUDFLARED_TOKEN を設定）:
docker compose --profile tunnel up -d --build
```

ログ・動作確認:
```bash
docker compose logs -f
curl http://127.0.0.1:8080/healthz
curl http://127.0.0.1:8080/v1/stations
```

---

## 3. 起動方法 B: Docker なし（素の Linux / Raspberry Pi + systemd）

```bash
cd protocol-v2

# 1. Go サーバーをビルド
make server

# 2. Python Archiver 用の仮想環境を作成
python3 -m venv archiver/.venv
archiver/.venv/bin/pip install -r archiver/requirements.txt

# 3. 設定ファイル作成
cp deploy/.env.example deploy/.env
cp deploy/stations_metadata.example.json deploy/stations_metadata.json
# deploy/.env を編集

# 4. systemd に登録して常駐起動
sudo cp deploy/systemd/mknet-ingest.service /etc/systemd/system/
sudo cp deploy/systemd/mknet-archiver.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mknet-ingest mknet-archiver
```

---

## 4. 手動で Zenodo 月次アップロードを試す場合

```bash
cd protocol-v2/archiver
# まず dry-run で確認
python3 zenodo_publisher.py --archive-dir ../deploy/data/archive --month 2026-12 --dry-run

# Sandbox にドラフトを作成（ZENODO_TOKEN を環境変数にセット）
python3 zenodo_publisher.py --archive-dir ../deploy/data/archive --month 2026-12 --sandbox
```

---

## 5. 将来 2 台目・3 台目のサーバーを追加するとき
2 台目の `.env` に 1 台目の URL を 1 行足して起動するだけです（1 台目の再起動・ESP32 の再書き込みは不要）：

```env
MKNET_NODE_ID=mknet-node-2
MKNET_PUBLIC_URL=wss://node2.mk-net.example.com/v1/mknet
MKNET_SEEDS=wss://node1.mk-net.example.com/v1/mknet
MKNET_PEER_TOKEN=<1台目と同じトークン>
```
