# MK-Net 次世代超低遅延プロトコル (ULDP / MK-Net v2) 引き継ぎドキュメント

このドキュメントは、クラウド上の設計・実装セッションからローカル開発環境へそのまま引き継ぐためのまとめです。
新規プロトコルコア・ESP32 クライアント・N 台冗長対応 Go インジェストサーバーはすべて `protocol-v2/` 配下に格納されています（既存の `firmware/`・`server/` は未変更です）。

---

## 1. 決定した要件とアーキテクチャ

- **対象デバイス**: ESP32（無印・デュアルコア）
  - Core 0: Wi-Fi / lwIP、Core 1: 100 Hz サンプリング＋通信タスク固定
  - `esp_wifi_set_ps(WIFI_PS_NONE)`（Arduino は `WiFi.setSleep(false)`）で 100〜300 ms のスリープスパイクを排除
- **送信データ**: 100 Hz（10 ms 周期）の 3 軸加速度（`int32` マイクロ g `µg` — 震度 7 でもクリップしない）＋任意バイナリ（`0..224 B`）
- **通信経路**: ポート開放不可のため **Cloudflare Tunnel 経由の WebSocket Binary（`wss://.../v1/mknet`）**
  - 将来 VPS / WireGuard / ポート開放が可能になった際は `--udp :9000` を付けるだけで **ULDP/UDP** にもそのまま対応
- **サーバー冗長構成（方法 B: 1 台〜N 台対応・単一入口 URL）**:
  - 最小 1 台から起動でき、2 台〜N 台は `--seeds` で 1 台目を指定するだけで **Gossip 自動発見＋フルデュプレックス（双方向）メッシュ同期** を形成
  - 接続中の ESP32 へ **`MKNET_MSG_CLUSTER_LIST`** をライブ配信し、ESP32 は **NVS フラッシュ** へ自動保存（サーバー増設時も ESP32 再書き込み不要・停電＋シード同時障害時も生存ノードへ自動切替）
  - 切替時は ESP32 の 32 スロット静的リプレイバッファ（320 ms 分）から未 ACK 波形を再送し、サーバー側の **O(1) 64-bit 重複排除ビットマップ** で欠損ゼロ・ループゼロで統合

---

## 2. `protocol-v2/` ディレクトリ構成

- `protocol-v2/include/mknet_proto.h` — 32 バイト固定ヘッダ MK-Net 強震バイナリコーデック（C99・ゼロコピー・ビッグエンディアン）
- `protocol-v2/include/uldp.h`, `uldp_config.h`, `src/uldp.c` — 超低遅延・選択的 SACK 再送・`malloc` ゼロの UDP 向け信頼性プロトコル（将来の直接 UDP 用）
- `protocol-v2/examples/esp32_idf/mknet_esp32_wss_client.c` — ESP-IDF 版（Core 1 固定・100 Hz・NVS 永続化・リプレイバッファ）
- `protocol-v2/examples/esp32_arduino/mknet_esp32_method_b.ino` — Arduino-ESP32 版（`Preferences` NVS 永続化・`WebSocketsClient`）
- `protocol-v2/server/` — Go 1.24 製・外部依存ゼロの N 台冗長インジェストサーバー (`mknet-ingest`)
  - `server/internal/hub/hub.go` — O(1) 重複排除・10 秒波形リングバッファ・Gossip メッシュ・負荷順＋観測点 ID ローテーション
  - `server/internal/transport/ws_ingest.go` — 統合 WS エンドポイント `/v1/mknet`、`/v1/cluster`、`/v1/bootstrap`、`/v1/stations`、`/metrics`
  - `server/deploy/method-b/` — `node-seed.sh` / `node-join.sh` / `cloudflared-node.yml` / `REDUNDANCY_GUIDE.md`

---

## 3. ローカルでのビルド・テスト・起動コマンド

### Go サーバーのビルドとテスト（`protocol-v2/` 内）
```bash
cd protocol-v2

# 5台クラスタ Gossip + 方法B ライブ配信 + シード障害フェイルオーバーテスト（-race 付き）
make test-server

# 単一バイナリビルド -> protocol-v2/build/mknet-ingest (約 5.8 MB)
make server
```

### C99 プロトコルコア・ESP32 100 Hz テスト
```bash
cd protocol-v2
make all && make test && make test-esp32-100hz
```

### サーバー起動例（最小 1 台 → 2 台目以降追加）
```bash
# 1台目（シード）
NODE_ID=mknet-1 PUBLIC_URL=wss://node1.example.com/v1/mknet PEER_TOKEN=SECRET \
  ./server/deploy/method-b/node-seed.sh

# 2台目以降（何台でも同じ）
NODE_ID=mknet-2 SEED_URL=wss://node1.example.com/v1/mknet PUBLIC_URL=wss://node2.example.com/v1/mknet PEER_TOKEN=SECRET \
  ./server/deploy/method-b/node-join.sh
```

---

## 4. 実機・現行システムとの統合状況（完了済み・ルート昇格後）
1. **リポジトリ構成の整理**:
   - MK-Net v2（Go インジェスト `server/`・RAM バッファ型 Parquet アーカイバ `archiver/`・Docker/systemd `deploy/`・C99 コア `include/`, `src/`・サンプル `examples/`）をリポジトリルートへ昇格し、旧版 Node.js/Workers/Web UI 一式を `legacy-v1/` へ整理済み。
2. **実機検証済み ESP32 ファームウェア（LSM6DSV16XTR + OLED + WSS Binary）**:
   - `legacy-v1/firmware/mk-net/` および `examples/esp32_arduino/mknet_esp32_lsm6dsv16x/` に、120 Hz FIFO＋ST AN5763 タイムスタンプ補間・通常 12 サンプル（384 B / 100 ms 周期）および遅延回復時 24 サンプル（768 B）適応連結送信・256 スロット静的リプレイバッファ・20 秒アプリ層 `MKNET_MSG_ACK` ウォッチドッグ（`WebSocketsClient::enableHeartbeat` の TLS バースト誤切断を廃止）・ルート CA 検証・方法 B NVS 永続化・ゼロヒープ OLED 震度表示を備えた実機ファームウェアを配置済み。
   - Go 版 `server/internal/transport/ws_ingest.go` も連結マルチフレーム（最大 4096 B）デコードに対応済みのため、同一 ESP32 ファームウェアが Node.js 版・Go 版のどちらにもそのまま接続可能。
3. **独立 `web/` パッケージの MK-Net v2 参照系対応 & `server-node/` への完全移行・低遅延最適化**:
   - Windows 常駐サーバーは `legacy-v1/` からゼロ依存 Node.js 版 `server-node/`（`deploy/run-node.mjs` + `deploy/keep-node-running.ps1`）へ完全移行済み。
   - `server-node/` は直近 60 秒 @ 120 Hz 対応の **7,200 サンプル波形リングバッファ**、ESP32 `esp_ts_us` に基づく**バッチ対応・因果最小遅延 PLL タイムスタンプ補正**（逆行ゼロ・未来ドリフトゼロ）、および Web 向け連結バイナリ配信 **`WS /v1/mknet?role=subscriber&coalesce=1`**（10 msg/s・12 フレーム連結、既存の無連結 `?role=subscriber` とは完全後方互換）を実装。
   - Web UI をリポジトリルート直下の `web/`（`web/src/v2-client.js`, `main.js`, `endpoints.js`, `intensity.js`, `public/stations-metadata.json`, `wrangler.jsonc`）として `legacy-v1/` から独立させ、MK-Net v2 API（`GET /v1/stations`, `GET /v1/waveform?seconds=60`, `WS /v1/mknet?role=subscriber&coalesce=1`）＋クライアント側 `CausalClockAnchor`・O(1) `Float32Array` リングバッファ計測震度計算・ピクセル単位 min/max エンベロープ Canvas 描画へ最適化済み。

---

## 5. 現行版の接続不安定原因と対処状況
詳細なやり取りは [CHAT_HISTORY.md](./CHAT_HISTORY.md) を参照。

1. **`legacy-v1/firmware/mk-net/mk-net.ino`**: 毎秒 HTTP POST（`http.setReuse(true)` + 6.2 KB JSON）を廃止し、永続 WSS Binary（12 サンプル連結 384 B / 100 ms 周期・64 スロット静的リプレイバッファ・ルート CA 検証有効）へ移行して対処済み。
2. **`legacy-v1/server/index.js`**: `server.keepAliveTimeout = 95000; server.headersTimeout = 96000;` を設定し、Cloudflare Tunnel（90 秒）との 502 ミスマッチを解消済み。
3. **1 秒バッチ × 5 秒タイムアウト連鎖**: 永続 WSS＋0.5 秒マイクロバッチ統合＋64 スロットリプレイにより解消済み。
4. **SNTP 補正 vs `batch.startedAt >= cursor.nextAt - 2`**: MK-Net v2 ストリームではサーバー側連続タイムスタンプアンカー（`ingestStreamBatch`）により巻き戻り 400 を構造的に解消済み。
5. **単一直列キュー＋ホットパスでの `publicRegistry.refresh()`**: MK-Net v2 WebSocket インジェストを HTTP キューから完全分離し、`ObservationService.fetch` でもキャッシュ済み時は `publicRegistry.refresh()` を非同期バックグラウンド実行へ変更済み。

