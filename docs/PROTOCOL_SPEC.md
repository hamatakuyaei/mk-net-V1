# ULDP (Ultra-Low-Latency Datagram Protocol) v1 仕様書

## 1. 概要

**ULDP (Ultra-Low-Latency Datagram Protocol)** は、UDP 上で動作する **超低遅延・高信頼・超軽量（低スペック機器対応）** のメッセージ指向トランスポートプロトコルです。
IoT センサー、ロボット制御ループ（1 kHz 級）、ドローン・AGV テレメトリ、エッジデバイス間通信など、「パケットロスが発生しても p99 レイテンシを最小限に抑えたい」「数 KB の RAM しかないマイコン（STM32 / ESP32 / Cortex-M）から Linux まで同一実装で動かしたい」ユースケースのために設計されています。

### 設計目標
1. **固定 16 バイト・4 バイト整列ヘッダ**: 可変長オプションのパース処理を完全排除。ペイロード開始位置は常に 16 バイト境界（DMA / SIMD / 厳格アライメント MCU 適合）。
2. **SACK ビットマップ常時埋め込み（追加コスト 0 バイト）**: 全 DATA/ACK パケットに 32 bit SACK ビットマップを内蔵し、1-RTT 選択的即時再送（Selective Fast Retransmit）を実現。
3. **動的メモリ確保（`malloc`/`free`）完全ゼロ**: 1 接続あたりの RAM 使用量をコンパイル時に完全固定（最小構成 **約 4.5 KB**）。
4. **ゼロコピー送受信志向**: 送信スロット予約（`uldp_tx_alloc`/`commit`）と受信スロット直接参照（`uldp_rx_peek`/`consume`）により、プロトコル内部でのペイロードコピーを排除。
5. **浮動小数点演算（FPU）不要・OS 非依存コア**: RFC 6298 準拠の SRTT/RTTVAR/RTO 推定や AIMD 輻輳制御をすべて整数ビットシフト演算のみで実装。

---

## 2. ワイヤーフォーマット（Wire Format）

すべての複数バイト整数は **ネットワークバイトオーダー（ビッグエンディアン）** で格納します。

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|Ver| Type|Flags|     Rwnd      |          Session ID           |  Bytes 0..3
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|              Seq              |              Ack              |  Bytes 4..7
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                          SACK Mask                            |  Bytes 8..11
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|          Payload Len          |            CRC-16             |  Bytes 12..15
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                   Payload (0 .. MTU - 16)                     |  Bytes 16..
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

### 2.1 ヘッダフィールド定義

| フィールド | サイズ | 説明 |
| :--- | :---: | :--- |
| `Ver` | 2 bit | プロトコルバージョン。現在は `1` (`0b01`)。 |
| `Type` | 3 bit | パケット種別（下記 2.2 参照）。 |
| `Flags` | 3 bit | 制御フラグ（下記 2.3 参照）。 |
| `Rwnd` | 8 bit | 受信側の空きスロット数（パケット単位、`0..ULDP_WINDOW_SIZE`）。 |
| `Session ID` | 16 bit | セッション識別子。MCU 再起動後の古いパケット混入やセッション衝突を防止。 |
| `Seq` | 16 bit | 送信シーケンス番号（RFC 1982 準拠の符号付き 16 bit モジュラ算術でラップアラウンド対応）。 |
| `Ack` | 16 bit | 累積確認応答番号（次に順序通り受信することを期待するシーケンス番号 `rcv_nxt`）。 |
| `SACK Mask` | 32 bit | 選択的確認応答ビットマップ。ビット `i` (`0..31`) が `1` のとき、`Seq = Ack + 1 + i` を順序外で受信済みであることを示す。 |
| `Payload Len` | 16 bit | ペイロード長（バイト）。`フレーム全長 == 16 + Payload Len` を厳密検証。 |
| `CRC-16` | 16 bit | CRC-16-CCITT（多項式 `0x1021`, 初期値 `0xFFFF`）。ヘッダ `Bytes 0..13` と `Payload` 全体を保護。 |

### 2.2 パケット種別 (`Type`)

| 値 | 名称 | 役割 |
| :-: | :--- | :--- |
| `0` | `DATA` | 順序保証・信頼性ありデータ（メッセージ境界保持）。常に最新の `Ack`/`SACK Mask`/`Rwnd` をピギーバック。 |
| `1` | `ACK` | 純粋な確認応答・SACK・ウィンドウ更新フレーム（16 バイト固定）。 |
| `2` | `SYN` | 接続開始要求（1-RTT ハンドシェイク）。4 バイトのケーパビリティ情報を運ぶ。 |
| `3` | `SYN_ACK` | 接続応答。4 バイトのケーパビリティ情報を返し、1-RTT で通信確立。 |
| `4` | `FIN` | 送信済み全データの到達を保証したグレースフル切断要求。 |
| `5` | `PING` | キープアライブ / RTT 計測 / ゼロウィンドウプローブ（ZWP）。 |
| `6` | `PONG` | `PING` 応答（最新の `Rwnd`/`Ack`/`SACK Mask` を返送）。 |
| `7` | `RST` | 即時セッションリセット（強制切断）。 |

### 2.3 フラグ (`Flags`)

| ビット | 名称 | 説明 |
| :-: | :--- | :--- |
| `0x01` | `ULDP_FLAG_ACK` | `Ack`, `SACK Mask`, `Rwnd` フィールドが有効であることを示す。 |
| `0x02` | `ULDP_FLAG_FAST` | 遅延 ACK をバイパスし、受信側へ即時 ACK 返信を要求（超低遅延制御向け）。 |
| `0x04` | `ULDP_FLAG_MORE` | アプリケーション層での上位フラグメンテーション継続ビット（予約/拡張用）。 |

### 2.4 ハンドシェイク・ケーパビリティネゴシエーション (`SYN` / `SYN_ACK` ペイロード)

`SYN` および `SYN_ACK` は 4 バイトのペイロードを運び、異なるスペックの機器間（例: STM32 ⇔ Linux サーバー）でも自動で上限を整合します。

```text
Byte 0..1: Local ULDP_MAX_PAYLOAD (uint16 big-endian)
Byte 2:    Local ULDP_WINDOW_SIZE (uint8, 4..32)
Byte 3:    Reserved (0)
```

双方は `min(自端, 対向)` を実効最大ペイロード長および最大ウィンドウサイズとして採用します。

---

## 3. 接続状態遷移

```text
                     uldp_listen()
   [CLOSED] ──────────────────────────────► [LISTEN]
      │                                         │
      │ uldp_connect()                          │ recv SYN / send SYN_ACK
      │ (send SYN)                              ▼
      ▼                                    [SYN_RCVD]
  [SYN_SENT]                                    │
      │ recv SYN_ACK / send ACK                 │ recv ACK or DATA(ACK)
      └──────────────────┬──────────────────────┘
                         ▼
                   [ESTABLISHED] ◄─── uldp_open_static() (0-RTT)
                    │         │
     uldp_close()   │         │ recv FIN / send ACK
     (drain + FIN)  ▼         ▼
              [FIN_WAIT]   [CLOSE_WAIT]
                    │         │ uldp_close() (drain + FIN)
   fin_acked &&     │         ▼
   fin_rcvd         │     [FIN_WAIT]
                    ▼         │
                 [CLOSED] ◄───┘
```

- **1-RTT ハンドシェイク**: クライアントは `SYN_ACK` 受信と同時に `ESTABLISHED` へ遷移し、即座に `DATA` を送信できます。仮に 3 番目の純粋 `ACK` が欠損しても、後続 `DATA` が `FLAG_ACK` をピギーバックするため、追加 RTT ロスなしでサーバー側も `ESTABLISHED` へ遷移します。
- **0-RTT 静的オープン (`uldp_open_static`)**: 事前共有された `Session ID` を用いる組込み・ロボット専用リンクでは、ハンドシェイクを省略して即座に `ESTABLISHED` で開始できます。

---

## 4. 順序保証と選択的再送（SACK Fast Retransmit）

### 4.1 厳密な順序保証と O(1) リングバッファ
- 受信側はサイズ `W = ULDP_WINDOW_SIZE`（2 の冪乗: 4, 8, 16, 32）の固定配列 `rx_slots[W]` を持ち、`seq & (W - 1)` で O(1) 参照します。
- `rcv_read`（アプリ未読の先頭）と `rcv_nxt`（順序通り到達済みの末尾+1）を管理し、`[rcv_read, rcv_nxt)` がアプリへ引き渡し可能な連続メッセージ列となります。
- 順序外パケット `seq > rcv_nxt` は `rx_slots[seq & (W - 1)]` に格納され、**遅延 ACK を待たずに即時 SACK 付き `ACK` を返送**します。

### 4.2 1-RTT 選択的即時再送（SACK Fast Retransmit）
送信側は `ACK` に含まれる `SACK Mask` を解析し、以下を実行します。
1. `SACK Mask` で `1` が立っているスロットを `ULDP_TX_SACKED` 状態へ遷移させ、**二度と再送対象にしません**。
2. まだ `ULDP_TX_IN_FLIGHT` のまま取り残されているパケット `S` について、`S` より後ろで `SACKED` になったパケット数が `fast_retx_thresh`（超低遅延モードでは `1`、Wi-Fi 標準モードでは `2`）以上に達した場合、**RTO タイマーを待たず即座に `S` のみを選択再送**します。
3. 同一パケットの連続即時再送バーストを防ぐため、2 回目以降の即時再送には `max(srtt, min_rto / 2)` のクールダウンを適用します。

### 4.3 整数演算のみの適応的 RTO（RFC 6298）
- `tx_count == 1` のパケットの応答時間のみを RTT サンプルとして採用（Karn のアルゴリズム）。
- 浮動小数点・除算を一切使わずビットシフトのみで更新:
  - `RTTVAR = RTTVAR - (RTTVAR >> 2) + (|SRTT - R| >> 2)`
  - `SRTT   = SRTT   - (SRTT >> 3)   + (R >> 3)`
  - `RTO    = clamp(SRTT + (RTTVAR << 2), min_rto_us, max_rto_us)`
- タイムアウト時のバックオフは `nodelay = true` 時に **1.5 倍**（`rto + (rto >> 1)`）とし、無線環境でのテールレイテンシ肥大化を抑制します。

---

## 5. 軽量フロー制御・輻輳制御

### 5.1 受信ウィンドウ制御（Rwnd）と Zero-Window Probing (ZWP)
- 受信側は空きスロット数 `rwnd = W - (rcv_nxt - rcv_read)` を全フレームのヘッダに広告します。
- 送信側はインフライト数を `min(peer_rwnd, cwnd, W)` 以下に制限し、受信バッファ溢れを構造的に防止します。
- `peer_rwnd == 0` になった状態で未送信データが残る場合、送信側は軽量な 16 バイト `PING`（ZWP）をバックオフ間隔で送出し、受信側が `PONG` で最新の `rwnd` を返すことでデッドロックを防ぎます。
- 受信側アプリが `uldp_rx_consume()` により `rwnd` を `0 → 1 以上` に回復させた瞬間、即座にウィンドウ更新 `ACK` の送信フラグが立ちます。

### 5.2 軽量固定小数点 AIMD 輻輳制御（オプション）
- 8 bit 小数部を持つ `uint16_t cwnd_q8`（`packets * 256`）で管理。
- スロースタート（`+1 pkt/ACK`）および輻輳回避（`+1/cwnd pkt/ACK`）を整数演算で実行。
- 無線・IoT でのランダムロスに過剰反応しないよう、SACK 即時再送時は `cwnd × 0.75`（下限 2 パケット）、RTO タイムアウト時は `cwnd × 0.5`（下限 2 パケット）に留めます。
- 専用有線 LAN やロボット制御リンクでは `congestion_ctrl = false` で固定ウィンドウ運用も可能です。

---

## 6. 低スペック機器（MCU）・ESP32 非対称構成サイジングガイド

`ULDP_TX_WINDOW_SIZE` / `ULDP_TX_MAX_PAYLOAD` と `ULDP_RX_WINDOW_SIZE` / `ULDP_RX_MAX_PAYLOAD` を独立指定できるため、**ESP → サーバー（上り大量・下り軽量）** 構成で不要な受信/送信バッファを大幅に削減できます。`SYN` / `SYN_ACK` では自端の **受信可能サイズ** を広告し、対向の送信上限を 1-RTT で自動整合します。

| プロファイル | コンパイルフラグ | 1 接続あたり RAM (`sizeof(uldp_conn_t)`) | 想定用途 |
| :--- | :--- | :---: | :--- |
| **Ultra-Tiny MCU（対称）** | `-DULDP_WINDOW_SIZE=8 -DULDP_MAX_PAYLOAD=256 -DULDP_CRC_TINY_TABLE` | **4,616 B (4.51 KB)** | STM32F103 (20KB RAM), Cortex-M0/M3 |
| **ESP32 上り特化（非対称）** | `-DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=1024 -DULDP_RX_WINDOW_SIZE=4 -DULDP_RX_MAX_PAYLOAD=128 -DULDP_CRC_TINY_TABLE` | **17,680 B (17.27 KB)** | **ESP32 / S3 / C3 → サーバー大量上り** |
| **サーバー受信用（非対称）** | `-DULDP_TX_WINDOW_SIZE=4 -DULDP_TX_MAX_PAYLOAD=128 -DULDP_RX_WINDOW_SIZE=16 -DULDP_RX_MAX_PAYLOAD=1024` | **17,320 B (16.91 KB)** | **複数 ESP 収容 Linux サーバー（32 台で約 540 KB）** |
| **LAN / Linux 対称デフォルト** | デフォルト (`WINDOW=16`, `PAYLOAD=1200`) | **39,256 B (38.34 KB)** | 双方向大容量（Raspberry Pi / Jetson / PC） |

### Wi-Fi 半二重向け ACK コアレッシング (`ack_every_n`)
- ESP → サーバーの上り連続送信では、サーバー側が全パケットに 1:1 で純粋 `ACK` を返すと Wi-Fi の無線チャネル競合が増えます。
- `uldp_config_server_uplink_rx()` では `ack_every_n = 4`, `ack_delay_us = 1500` を採用し、順序通りの受信では 4 パケットに 1 回（最大 1.5 ms）に ACK を集約（逆方向トラフィックを約 75% 削減）。
- **順序外受信（ロス検出）または `ULDP_FLAG_FAST` 指定パケットでは遅延 0 µs で即時 SACK** を返送するため、1-RTT 選択再送の超低遅延性は維持されます。

