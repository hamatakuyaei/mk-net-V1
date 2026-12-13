# ULDP / MK-Net v2 設計・実装セッション 会話ログ

- **対象リポジトリ**: `hamatakuyaei/mk-net-selfhost`
- **対象ブランチ**: `feat/uldp-mknet-v2`
- **エクスポート日時**: 2026-12-13 (UTC)

---

## Turn 1

### User
超低遅延・低スペックでも動くでデータをやりとりするプロトコルを開発してください。

### Assistant（要件ヒアリングと確定内容）
以下の要件を確認・確定：
1. **実装言語・ターゲット環境**: C99（`malloc` 不要・ゼロコピー志向でマイコン〜Linux まで動作）
2. **通信経路**: UDP ベース（LAN / Wi-Fi / ネットワーク上のリアルタイム通信向け）
3. **信頼性・セキュリティ**: 高信頼性（順序保証・選択的再送・軽量フロー制御）
4. **主な想定用途**: IoT センサー・ロボット制御・テレメトリなど汎用データ通信

### Assistant（初回実装結果）
超低遅延・低スペック（マイコン〜Linux）両対応の UDP ベース高信頼データ転送プロトコル **ULDP (Ultra-Low-Latency Datagram Protocol)** を設計・実装（`protocol-v2/` 配下）。

- **固定 16 バイト・4 バイト整列ワイヤーヘッダ**（`Ver(2b) | Type(3b) | Flags(3b) | Rwnd(8b) | SessionID(16b) | Seq(16b) | Ack(16b) | SACK Mask(32b) | PayloadLen(16b) | CRC-16-CCITT(16b)`）
- **`malloc` 完全ゼロ・コンパイル時固定メモリ**: Ultra-Tiny MCU 構成（`WINDOW=8, MAX_PAYLOAD=256, TINY_CRC`）で **1 接続あたり 4,616 B（4.51 KB）**、コードサイズ 8,502 B（`.data=0, .bss=0`）。
- **1-RTT 選択的即時再送（SACK Fast Retransmit）＋ 整数演算のみの RFC 6298 SRTT/RTO ＋ 軽量フロー制御（`Rwnd` + Zero-Window Probing）＋ ゼロコピー送受信 API（`uldp_tx_alloc`/`commit`, `uldp_rx_peek`/`consume`）**。
- **実測ベンチマーク**:
  - CPU オーバーヘッド（32 B フレーム）: **367.8 ns / pkt（2.72 Mpps）**
  - Linux UDP ループバック RTT（64 B, N=5,000）: `min=16 µs / p50=16 µs / p99=41 µs / max=70 µs`
  - Linux UDP 信頼性ストリーミング（1,024 B）: **53,094 msg/s（434.9 Mbps）**
  - 5% ロス・2 ms RTT 環境（1 kHz）: ULDP `p99=7.0 ms` vs RTO ベースライン `p99=399.0 ms`（約 57 倍短縮）

---

## Turn 2

### User
ESP⇄サーバー

でやりたいです

ただし、ESP→サーバー
の方が量が多くなります。

### Assistant
**ESP ⇄ サーバー（上り大量・下り軽量）** 向けの非対称最適化と ESP32 / マルチ ESP サーバー実装を追加・検証：

- **TX / RX 独立バッファ設計（`ULDP_TX_*` / `ULDP_RX_*`）**:
  - ESP 側（`TX=16×1024 B, RX=4×128 B`）: **17.27 KB / 接続**（対称 38.34 KB から約 55% 削減）
  - サーバー側（`TX=4×128 B, RX=16×1024 B`）: **16.91 KB / ESP**
  - `SYN`/`SYN_ACK` 時に互いの受信上限を 1-RTT 自動ネゴシエーション。
- **Wi-Fi 半二重向け 4:1 ACK コアレッシング**（`ack_every_n = 4`, `ack_delay_us = 1500`）で逆方向 ACK を約 75% 削減しつつ、順序外受信・`ULDP_FLAG_FAST` 時は 0 µs 即時 SACK。
- **ESP32 lwIP アダプタ**（`include/uldp_esp.h`, `src/uldp_esp.c`）・ESP-IDF コンポーネント・Arduino スケッチ・マルチ ESP サーバー（`examples/esp_multi_server.c`）を追加。
- 異種非対称プロファイル別バイナリ間の実 UDP 相互接続テスト（`make test-esp-asym` ＋ ASAN/UBSAN）全パス（ACK 集約比 3.88:1、再起動自動再接続確認済み）。

---

## Turn 3

### User
ESP32です。(無印)

100Hz程度の感覚でデータあるいはバイナリを送ります。リアルタイム3軸加速度とその他多少の情報を一回で送ります

### Assistant
**ESP32（無印）＋ 100 Hz（10 ms 周期）の 3 軸加速度＋任意バイナリ** に特化した最適化を実施：

- **超省メモリ非対称プロファイル**: `TX=16×256 B, RX=4×64 B, TINY_CRC` → **5,136 B（5.02 KB RAM / `malloc` ゼロ）**。
- **100 Hz 専用プリセット**（`uldp_config_esp32_100hz`, `uldp_config_server_100hz`）:
  - 100 Hz は約 4.8 KB/s と軽量なため毎フレーム即時 ACK（`ack_every_n=1, ack_delay_us=0, ULDP_FLAG_FAST`）＋ `min_rto_us=12 ms` ＋ `fast_retx_thresh=1`。
- **ESP32（無印）デュアルコア最適化**: Core 0（Wi-Fi/lwIP）と分離し、Core 1 に 100 Hz サンプリング＋送信タスクをピン留め ＋ `esp_wifi_set_ps(WIFI_PS_NONE)` で 100〜300 ms の省電力スパイクを排除。
- **3 軸加速度＋任意バイナリコーデック**（`include/uldp_accel_pkt.h`）と 100 Hz Wi-Fi シミュレーション（`make test-esp32-100hz`）で 5% ロス環境でも `p99 = 15.0 ms`（従来 RTO 200 ms 比で約 62 倍短縮）を実証。

---

## Turn 4

### User
サーバー側は低遅延で低負荷な物が良いです。

げんざい、MK-Netと呼ばれる民間で作る強震観測網を作っています。(最小要件で動かしたリポジトリは他にあります)。

最終的にはサーバーも冗長構成にしたいのでそれを見越してサーバー側も考えてください。言語はお任せします。なお、現在はポート解放ができないのでクラウドフレアトンネル経由で行っています

### Assistant
**Cloudflare Tunnel（ポート開放不可）** の制約（標準 Public Hostname は HTTPS/WSS/gRPC のみで生 UDP 不可）を踏まえ、**Go 1.24・外部依存ゼロ（単一約 5.8 MB バイナリ）の MK-Net 冗長インジェストサーバー（`mknet-ingest`）** と **共通 32 バイト強震バイナリプロトコル** を実装：

- **デュアルトランスポート（同一 32 バイト MK-Net バイナリ）**:
  - 現在: `ESP32 ──(WSS Binary: opcode 0x02)──► Cloudflare Tunnel ──► mknet-ingest (:8080)`
  - 将来（VPS / ポート開放時）: `--udp :9000` で直接 ULDP/UDP も同時収容。
- **強震向け 32 バイトバイナリフォーマット**（`include/mknet_proto.h` / `server/internal/proto/mknet.go`）:
  - 3 軸加速度は `int32` マイクロ g（`µg`、`1,000,000 µg = 1 G = 980.665 Gal`）で震度 7 でもクリップ不可。
  - べき等キー `(station_id, session_id, seq_no)` ＋ サーバー 64-bit Unix UTC マイクロ秒時刻同期。
- **Active-Active 冗長＆O(1) 64-bit 重複排除** ＋ ESP32 32 スロット静的リプレイバッファによる無欠損フェイルオーバー。
- **実測性能（`BenchmarkHubIngest`）**: **187.5 ns / sample（約 533 万サンプル/秒）・`0 B/op, 0 allocs/op`**。

---

## Turn 5

### User
サーバーの数は2つ以上の多数に対応して欲しいです。
可能ならエンドポイントを分けるのではなくもっといい方法があればそれを採用してください。別に分けても大丈夫です。

### Assistant
**2 台以上の多数サーバー（N 台）対応 ＋ 単一統合エンドポイント `/v1/mknet`** へ拡張：

- **単一エンドポイント `/v1/mknet`** で `station` / `peer` / `subscriber` を統合（`/v1/stream`, `/v1/peer`, `/v1/subscribe` も互換維持）。
- **2 つの単一 URL 運用方式を提案**:
  - **方法 A**: Cloudflare Tunnel マルチレプリカで完全単一 URL。
  - **方法 B**: 各拠点で独立 Cloudflare Tunnel を立てつつ、ESP32 には入口 1 URL だけを設定し、サーバーから **`MKNET_MSG_CLUSTER_LIST`** で生存ノード一覧を自動配信（再書き込み不要）。
- **N 台自己修復ゴシップメッシュ**: `--seeds` 1 台指定だけで Gossip 自動発見、有界次数（`--max-peers 4`）、フルデュプレックス接続（NAT 配下でも双方向同期）、マルチホップ転送（`TTL` ＋ Split-Horizon）＋ O(1) 重複排除。
- **5 台クラスタ検証テスト**（`TestFiveNodeGossipMeshAndFailover`）を `-race` 付きで全パス（0.23 秒で 5 台自動発見・全ノード欠損ゼロ収束・181.6 ns/op）。

---

## Turn 6

### User
方法Bで実装をお願いします。

### Assistant
**方法 B（各サーバー独立 Cloudflare Tunnel ＋ ESP32 単一入口 URL ＋ 動的ライブ配信＆NVS 永続化）** を完全実装・検証：

- **接続中 ESP32 へのライブ自動配信**: クラスタ構成バージョン（`topoVersion`）により、サーバー追加・死活タイムアウト時に接続済み全 ESP32 へ最新ノード一覧を自動ライブプッシュ。
- **サンダリングハード防止**: 収容観測点数が少ない順 ＋ `station_id` ごとの決定論的ローテーション（`HealthyIngestURLs`）でフェイルオーバー先を均等分散。`GET /v1/bootstrap` も追加。
- **ESP32 NVS フラッシュ永続化**: ESP-IDF 版（`nvs_flash`）・Arduino-ESP32 版（`Preferences`）ともに変更時のみ NVS 保存し、停電＋シード同時障害時もキャッシュ済み生存ノードへ復帰可能。
- **デプロイテンプレート追加**: `server/deploy/method-b/`（`node-seed.sh`, `node-join.sh`, `cloudflared-node.yml`）。
- **`TestMethodBLiveClusterPushAndSeedOutage`**（2 台接続 → 稼働中に 3・4 台目追加 → ライブ 4 ノード配信 → シード 1 台目完全停止 → 生存全ノード無欠損収束）を `-race` 下でパス（185.4 ns/op, 0 allocs/op）。

---

## Turn 7

### User
この構成って最小ってサーバー1台、2台くらいでも動く？

### Assistant
- **最小 1 台** からそのまま動作（`--seeds` なしでピア接続 0 本・同期負荷ゼロの単体サーバーとして稼働）。
- **2 台構成** は 1 台目も ESP32 も触らず 2 台目で `--seeds` に 1 台目を指定するだけで双方向同期＋全 ESP32 へ 2 台分 URL 自動配信。
- 2 台目に Cloudflare Tunnel がまだ無くても、外向き接続だけでバックアップ・解析ノードとして参加可能。

---

## Turn 8

### User
このサーバー参加って比較的簡単にできますか？

### Assistant
- DB・キュー・外部依存ゼロの単一バイナリ（5.8 MB）のため **1〜5 分で参加可能**。
  - **パターン 1（受信・バックアップ・解析ノード / 約 1 分）**: Cloudflare Tunnel・ポート開放不要、`--seeds` と `--peer-token` の 1 コマンドで NAT 内側から参加可能。
  - **パターン 2（ESP32 冗長受け口 / 約 5 分）**: Cloudflare Tunnel トークン 1 行起動 ＋ `node-join.sh` 実行のみで完了（既存ノード・ESP32 側の作業ゼロ）。
- 有志参加をさらに簡単にする拡張案として `docker-compose.yml`＋対話式インストーラ、ノード別認証トークン（個別失効対応）を提示。

---

## Turn 9

### User
このチャットをローカルに移すにはどうしたら良いんでしょうか

### Assistant
リモート VM 上のコード一式（`/home/antigravity/uldp`）をローカルへ移す方法として **GitHub Push → `git clone`**（または Google Drive `.zip`）と、文脈引き継ぎ用の `docs/HANDOFF.md` 作成を提案。

---

## Turn 10

### User
じゃあGitにPushしてくれる？
もしくは
本当はMK-Netの開発用リポジトリ自体はあるんだけど、（現行版のソースコードが置いてある）いる？

### Assistant
既存 MK-Net 開発用リポジトリがあれば既存コードとの結合確認ができ、`main` を汚さず別ブランチ（`feat/uldp-mknet-v2` 等）で安全に Push できる旨を回答。

---

## Turn 11

### User
現行の開発用リポジトリは「https://github.com/hamatakuyaei/mk-net-selfhost」にあります（プライベートリポジトリです）

### Assistant
`hamatakuyaei/mk-net-selfhost` を clone し、`feat/uldp-mknet-v2` ブランチを作成して `protocol-v2/` 一式および `docs/ULDP_HANDOFF.md` をコミット（`9449799`）。初回 Push はプロジェクト未紐づけによる `HTTP 403` となったため権限設定を案内。

---

## Turn 12

### User
これで行ける？

### Assistant
`git push -u origin feat/uldp-mknet-v2` が成功し、`https://github.com/hamatakuyaei/mk-net-selfhost/tree/feat/uldp-mknet-v2` への Push を完了。ローカル取得手順（`git fetch origin && git checkout feat/uldp-mknet-v2`）を案内。

---

## Turn 13

### User
会話の履歴もアップロードされてますか

### Assistant
現時点では引き継ぎサマリー（`docs/ULDP_HANDOFF.md`）とコードのみで会話ログ全文は未含有であることを説明し、`docs/CHAT_HISTORY.md` としてコミット＆Push できる旨を案内。

---

## Turn 14

### User
現行版は結構接続が不安定になるんですが原因はわかりますか

### Assistant
現行版（`firmware/mk-net/mk-net.ino`, `server/index.js`, `worker/observation-service.js`, `deploy/tunnel.example.yml`）を精査し、接続不安定の明確な原因 5 点を特定：

1. **【最重要】エラー時に壊れた HTTPS/TLS ソケットを閉じず再利用し続ける**（`mk-net.ino` L129, L138-L141）: `http.setReuse(true)` 状態で `code < 0` や `5xx` 時に `http.end()` / `client.stop()` を呼ばないため切断連鎖が発生。毎秒 6.2 KB JSON の動的確保によるヒープ断片化も TLS 再ハンドシェイク失敗を誘発。
2. **Node.js の Keep-Alive（デフォルト 5 秒）と Cloudflare Tunnel（90 秒）の衝突**: 接続再利用レースによる定期的な `502 Bad Gateway`（Node.js 側で `keepAliveTimeout = 95000` が必要）。
3. **1 秒バッチ × 5 秒タイムアウト ＋ 2 秒待機 vs 10 秒オンライン判定**: 1〜2 回の揺らぎで即オフライン化＆10 秒超えバッチ破棄が連鎖。
4. **SNTP 時刻補正と 2 ms 許容の衝突**: `batch.startedAt >= cursor.nextAt - 2` の厳格判定により、SNTP で時計が 3 ms 戻ると `HTTP 400 (overlapping samples)` で 2 秒停止＋破棄。
5. **サーバー側の全 HTTP リクエスト単一直列キュー**（`server/index.js` L30, L58-59 ＋ `observation-service.js` L86）: 外部レジストリ `refresh()` や GET まで含めて全リクエストが 1 列に並び、1 件詰まると全 ESP32 が一斉タイムアウト。

---

## Turn 15

### User
今このPCに地震計自作地震計がつながっているんですが見れますか

### Assistant
このセッションはクラウド上のリモート Linux VM で動作しているためローカル PC の USB/COM ポートは直接見られないことを説明し、ローカル PC で `460800 baud` のシリアルログを確認・共有する方法、またはローカルワークスペースの Antigravity セッションで開く方法を案内。

---

## Turn 16

### User
わかりました。この会話をエクスポートしてコミットし変更を同期してください

### Assistant
本会話ログ（`docs/CHAT_HISTORY.md`）および現行版不安定原因の診断結果を追記した `docs/ULDP_HANDOFF.md` を作成・コミットし、`origin/feat/uldp-mknet-v2` へ同期（Push）。
