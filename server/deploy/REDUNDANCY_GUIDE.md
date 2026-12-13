# MK-Net 多数サーバー（N 台）冗長構成 & 単一エンドポイント運用ガイド

## 1. エンドポイントを分けずに N 台冗長する 2 つのベストプラクティス

`mknet-ingest` は **単一 WebSocket エンドポイント `/v1/mknet`**（ESP32 受信・サーバー間同期・下流購読を 1 URL で多重化）を採用し、**ESP32 に書き込む URL は 1 つだけ**で N 台（3 台・5 台・10 台以上）のサーバー冗長に対応できます。

### 方法 A（最もシンプル・推奨）: Cloudflare Tunnel マルチレプリカで「完全単一 URL」
1 つの Cloudflare Tunnel に **N 台の `cloudflared` コネクタ（Server 1〜N）をそのままぶら下げる** 構成です。

```text
                       ┌──► [cloudflared #1] ──► [Server 1] ◄──┐
[ESP32 x 多数]         ├──► [cloudflared #2] ──► [Server 2] ◄──┼── フルデュプレックス
  wss://ingest.mk-net  ├──► [cloudflared #3] ──► [Server 3] ◄──┤   ゴシップメッシュ同期
  .example.com/v1/mknet│          ...                          │   (max-peers=4, TTL=4)
                       └──► [cloudflared #N] ──► [Server N] ◄──┘
```

- **メリット**:
  - ESP32 の接続先は **永遠に 1 URL だけ**（`wss://ingest.mk-net.example.com/v1/mknet`）。
  - Cloudflare エッジが自動で生存中のサーバーへ振り分け、1 台落ちても ESP32 が同じ URL へ再接続するだけで別の生存サーバーへ繋がります。
  - 追加料金不要（無料枠の Cloudflare Tunnel でマルチレプリカ動作）。

### 方法 B（有志・複数拠点でトンネルを独立管理したい場合）: 「単一入口 URL ＋ 動的クラスタ自動配信」
拠点ごとに別々の Cloudflare Tunnel（`node-1`〜`node-N`）を立てる場合でも、**ESP32 に書き込むのは入口 1 URL だけ**で済みます。

1. サーバー群は `--seeds` でシード 1 台に繋ぐだけで、**Gossip プロトコル**により全 N 台がお互いを自動発見します。
2. ESP32 が入口サーバーへ繋がった瞬間、サーバーからバイナリ制御フレーム **`MKNET_MSG_CLUSTER_LIST`** で「現在生存している全サーバー URL リスト」を自動配信。
3. サーバーを増設しても **ESP32 のファームウェア再書き込み不要** で、切断時は自動取得した別の生存ノードへフェイルオーバーします。

---

## 2. N 台サーバー間同期の仕組み（帯域爆発・ループ・NAT 対策）

サーバーが 2 台 → 5 台 → 10 台以上へ増えても破綻しない設計になっています：

1. **フルデュプレックス接続（NAT 配下の有志サーバーも同期可能）**
   - Server B → Server A へ 1 本張るだけで **双方向（A→B / B→A）** の波形複製と Gossip が流れます。
   - トンネルやポート開放を持たない NAT 配下のサーバーでも、外向き接続だけでクラスタに参加できます。
2. **有界次数メッシュ（`--max-peers 4`）＋ マルチホップ転送（`--ttl 4`）**
   - サーバーが 20 台になっても各ノードが張るピア接続は最大 4 本（O(1)）に制限し、`O(N^2)` の接続・帯域爆発を防ぎます。
   - 1 台が受けた強震波形は Split-Horizon（送信元ピアには戻さない）＋ TTL 制御で全ノードへ 1〜2 ホップで伝播します。
3. **O(1) 64-bit 重複排除（ループ完全防止 & 無欠損フェイルオーバー）**
   - 全サンプルを `(station_id, session_id, seq_no)` で O(1) 判定するため、リング・メッシュ状の循環接続でも **無限ループゼロ**。
   - フェイルオーバー時に ESP32 が未 ACK 波形を再送（`MKNET_FLAG_REPLAY`）しても重複排除しつつ欠損ゼロで補完します。

---

## 3. 起動コマンド例（例: 3 台以上のクラスタ）

### Node 1（シードノード）
```bash
./mknet-ingest \
  --node tokyo-1 \
  --http 127.0.0.1:8080 \
  --advertise-peer wss://node1.mk-net.example.com/v1/mknet \
  --advertise-ingest wss://ingest.mk-net.example.com/v1/mknet \
  --peer-token "CHANGE_ME_STRONG_SECRET"
```

### Node 2, 3, ..., N（シード 1 台を指定するだけで自動メッシュ参加）
```bash
./mknet-ingest \
  --node osaka-2 \
  --http 127.0.0.1:8080 \
  --seeds wss://node1.mk-net.example.com/v1/mknet \
  --advertise-peer wss://node2.mk-net.example.com/v1/mknet \
  --advertise-ingest wss://ingest.mk-net.example.com/v1/mknet \
  --max-peers 4 --ttl 4 \
  --peer-token "CHANGE_ME_STRONG_SECRET"
```

### クラスタ状態の監視 API
- `GET /v1/cluster` — Gossip で発見済みの全 N ノード一覧・接続ピア数・収容観測点数（JSON）
- `GET /v1/stations` — 全観測点の最新 PGA(Gal)・10 秒最大 PGA・重複排除数（JSON）
- `GET /healthz` — ヘルスチェック
- `GET /metrics` — Prometheus 形式メトリクス
- `WS  /v1/mknet?role=subscriber` — 下流アプリ（震度計算・EEW・地図表示）向け重複排除済みリアルタイムストリーム
