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

## 4. 現行 `mk-net-selfhost` との今後の結合ポイント
1. **加速度センサー値の流し込み**:
   - 現行 `firmware/mk-net/mk-net.ino`（LSM6DSV16X）および `firmware/mk-net/adxl335.h` の読み取り値を `int32` マイクロ g（`µg`）へ変換して `mknet_frame_t.accel_ug[3]` にセットする。
2. **下流（`server/engine.js` 等）との接続**:
   - `mknet-ingest` の `ws://127.0.0.1:8080/v1/mknet?role=subscriber` から重複排除済みの統合バイナリストリームを購読し、既存の `shared/intensity.js`（計測震度計算）や Web UI へ流す。

---

## 5. 現行版の接続不安定原因（診断済み・要確認ポイント）
詳細なやり取りは [CHAT_HISTORY.md](./CHAT_HISTORY.md) を参照。

1. **`firmware/mk-net/mk-net.ino` (L129, L138-141)**: `http.setReuse(true)` 使用時に `code < 0` / `5xx` で `http.end(); client.stop();` が呼ばれず壊れた TLS ソケットを再利用し続ける＋毎秒 6.2 KB JSON のヒープ断片化。
2. **`server/index.js` (L18)**: Node.js の `keepAliveTimeout`（5 秒）と `cloudflared`（90 秒）のミスマッチによる 502 スパイク（`server.keepAliveTimeout = 95000; server.headersTimeout = 96000;` が必要）。
3. **1 秒バッチ × 5 秒タイムアウト ＋ 2 秒待機 vs 10 秒オンライン判定**: 1〜2 回の揺らぎで即オフライン化＆キュー破棄連鎖。
4. **SNTP 補正 vs `batch.startedAt >= cursor.nextAt - 2`**（`worker/observation-service.js` L149）: 時計が 3 ms 戻るだけで `HTTP 400`。
5. **単一直列キュー（`server/index.js` L30, L58）＋ ホットパスでの `publicRegistry.refresh()`**（`worker/observation-service.js` L86）: 1 リクエストの遅延で全 ESP32 が一斉詰まり。

