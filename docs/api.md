# API v1

ベースURL：`https://mk-net-origin.nittc.jp/api/v1`。ローカル `http://127.0.0.1:3000/api/v1`。
JSON UTF-8。単位は **gal（cm/s²）**。時刻はUTC Unix epochミリ秒。緯度経度はWGS84。

| メソッド | パス | 認証・説明 |
|---|---|---|
| GET | `/health` | 稼働確認 |
| GET | `/config` | VAPID公開鍵・計算窓 |
| GET | `/stations` | 公開地点情報・現在状態 |
| POST | `/stations` | 管理者Bearerトークン。地点登録、投稿キーを一度返却 |
| POST | `/stations/:id/samples` | 観測点Bearerトークン。3軸生加速度を投稿 |
| GET | `/stations/:id/latest` | 最新バッチと状態 |
| GET | `/stations/:id/session` | 観測点Bearer認証。次の連番とサーバーUTC時刻（クラウド版） |
| GET | `/stations/:id/waveform?seconds=30` | 過去1〜120秒の生波形 |
| POST | `/push/subscriptions` | Push購読を登録。解除キーを一度返却 |
| DELETE | `/push/subscriptions/:id` | 解除用Bearerトークン |

管理者・投稿・解除の各トークンは用途別です。GETは `/session` を除いて公開です。取得・投稿APIはCORS（Authorization・Content-Typeヘッダーのプリフライトを含む）を許可しています。公開登録のブラウザー利用は同一オリジンの参加ページに限定します。外部プログラムからの投稿・取得は可能です。リアルタイムAPIはTunnel経由で自鯖のNode.jsが処理します。`/health` の `backend` は `nodejs-selfhost`、`pcRequired` は `true` です。公開登録はmk-net.mk-net.workers.dev側でD1に保存します。

クラウド版の `/stations/:id/session` は、`{ "nextSequence": 123, "serverTime": 1792050000000 }` の形式を返します。投稿鍵で認証してから起動時・Wi-Fi再接続時の連番と時刻を取得できます。HTTPS往復遅延があるので、高精度時刻はNTP/GNSS等で補ってください。

## 地点登録

`Authorization: Bearer <ADMIN_TOKEN>`

```json
{
  "id": "mk-001", "name": "観測点名",
  "latitude": 35.6393414, "longitude": 139.2980431,
  "sampleRate": 120,
  "sensor": {"model":"LSM6DSV16X","rangeG":2,"resolutionBits":16,"noiseDensityUgSqrtHz":null},
  "installation": "設置方法・校正未確認"
}
```

応答：`201 { "station": {...}, "token": "観測点投稿キー" }`。地点名・座標・精度情報は登録時に管理者が設定し、加速度投稿時は地点IDで参照します。各バッチによる地点情報の上書きは許可しません。現段階では登録済みメタデータ変更APIは未提供です。

## 加速度投稿

`Authorization: Bearer <STATION_TOKEN>`。リクエスト上限128 KiB。1バッチ最大2秒。サンプルレートは登録値と一致させてください。

```json
{
  "sequence": 0,
  "startedAt": 1792033200000,
  "sampleRate": 120,
  "unit": "gal",
  "samples": [[0.12,-0.03,980.60],[0.10,-0.01,980.65]]
}
```

`startedAt` は例示値なので実際には現在時刻に置き換えます。受信時刻の前後120秒以内、終端は5秒以上未来にならないことが条件です。時刻同期は投稿側の責任です。各サンプルは等間隔で、`[水平①,水平②,上下]`。固定された姿勢であれば重力込みで送信できます。平均値とDC成分は計算時に除去します。

`sequence` は観測点ごとの非負の増加整数です。クラウド版では起動・再接続時に認証付き `/session` の `nextSequence` を取得してください。受理済み以下の連番は `409`、重なった時刻・不正単位・非有限値は `400`、認証エラーは `401`。連番またはサンプル時刻に欠損があれば計算窓をリセットします。投稿は冪等な再処理をせず、再送の `409` は送信済みとして扱えます。

`202` 応答には `accepted`, `sequence`, `status` が含まれます。`status.intensity` は数値または `null`、`class` は `"0"`〜`"7"`（`"5弱"` 等を含む）、`ready` は60秒連続記録の有無、`online` は最終計測から10秒以内かどうか、`clipped` はレンジの98%以上に達した状態です。

## WebSocket

`wss://mk-net-origin.nittc.jp/ws`（ローカルは `ws://127.0.0.1:3000/ws`）。`?station=mk-001` で加速度の対象地点を指定できます。

- 接続時・地点登録時・約60秒ごと（旧PC版は約5秒ごと）：`{"type":"stations","stations":[...]}`
- 受信時：`{"type":"samples","stationId":"mk-001","batch":{...},"status":{...}}`

再接続後は `/waveform` で直近を補完します。クラウド版はWebSocket Hibernationを使用します。`ping` というテキストには自動で `pong` を返し、それ以外のクライアントからの送信は読み取り専用として切断します。配信失敗時は再接続してください。同時接続の初期上限500。旧PC版のみ512 KiBの送信待ちで切断します。

## Push

ブラウザーの `PushManager.subscribe()` で生成した購読情報を送ります。

```json
{"stationId":"mk-001","threshold":2.5,"subscription":{"endpoint":"https://...","keys":{"p256dh":"...","auth":"..."}}}
```

`threshold` は各階級の下限（震度3なら2.5）。許可値：`0.5,1.5,2.5,3.5,4.5,5,5.5,6,6.5`。応答：`201 {"id":"...","token":"..."}`。閾値以上になったら通知し、閾値を下回るまで再通知を抑止します。最短間隔60秒。60秒分の連続データがない場合・通信断・飽和・合成波は通知対象外。通知のTTLは30秒です。

Web PushはHTTPS（開発時localhost）・対応ブラウザー・通知許可が必要です。iOSではホーム画面に追加したWebアプリから許可してください。端末の節電やPushサービスによる遅延があり、到達を保証するものではありません。


## 波形のメモリ保持（2026-10-16）

波形の配信・計算はDurable Objectsを使い、一般参加の観測点メタデータのみD1に保存します。Durable Objectの生波形もDBに書き込まず、直近120秒をメモリだけに保持します。waveformレスポンスにはstorage: "memory"を含み、再起動・デプロイ・退避後の履歴は空です。震度・通知は連続60秒の再集計完了まで待機します。latestのbatchもメモリ由来で、120秒以上前または再起動直後はnullです。

送信番号の再利用を防ぐため1024個単位で上限を予約します。再起動後のsession.nextSequenceは最後の実受信番号+1より大きくなる場合があります。409のlastSequence+1またはsession.nextSequenceから再開してください。番号の飛びを欠損サンプルの補間に使わないでください。観測時刻による連続性と計算窓を改めて確認します。

healthにはwaveformStorage: "memory"、waveformRetentionSeconds: 120を返します。観測点・投稿鍵ハッシュ・通知購読・送信番号予約はSQLiteに保存しますが、生波形・毎秒状態は保存しません。


2026-10-16の実環境ログで、Durable Objects無料枠の書き込み行数超過を確認しました。枠超過時は初期化・管理情報の書き込み・旧履歴削除・Alarm予約が失敗しても既存観測点のAPIを停止しません。読み取り専用時の送信番号はサーバー時刻から大きな開始番号を割り当て、ESP32の既存409処理で再同期します。生波形は引き続きメモリだけです。通知の状態を書き込めない間はWeb Pushを一時停止します。health.storageReadOnly / pushPausedで状態を確認できます。約1分ごとに枠回復を確認して管理情報の保存を再開します。新規観測点登録や通知設定変更は、書き込み枠が回復するまで利用できない場合があります。

書き込み行数の上限とは別に、Workers/DOのリクエスト数・実行時間・メモリ等の制約があります。毎秒HTTP投稿は1地点あたり約86,400リクエスト/日となるため、多地点運用の無料枠適合を保証するものではありません。地点追加時には投稿の集約・WebSocket化等を別途検討してください。


実環境ではSQLiteの読み取りもQuotaエラーとなったため、既存の1観測点の登録情報・投稿鍵ハッシュをSecret `STATION_REGISTRY_SNAPSHOT` に退避しました。生の投稿鍵は含めず、APIにもハッシュを返しません。DBの初期化がQuotaエラーなら、このSecretから既存地点の認証・配信を継続します。管理者用APIで既存方式の観測点を追加・鍵更新する場合は、この退避用Secretも更新してください。一般参加用D1の観測点はSecret更新を必要としません。通常のDBアクセスが回復したら元の永続登録情報へ戻り、メモリ上の波形・計算窓・送信番号を引き継ぎます。

削除も書き込みに数えられるため、枠超過中の旧生波形は削除を実行できず、24時間の期限を過ぎても残る場合があります。枠回復後のAlarmで期限切れ分を削除します。新しい生波形のDB書き込みはありません。

公開版でhealth.waveformStorage=memory、storageReadOnly=true、波形APIのメモリ履歴29バッチ、ESP32のWebSocket120サンプル、未認証投稿401を確認しました（2026-10-16）。

WindowsのシステムNode.jsでWranglerがネイティブ終了する場合は、同梱Node.jsで `node_modules/wrangler/bin/wrangler.js deploy --config wrangler.jsonc --no-autoconfig` を実行するとデプロイできました。

APIのブラウザー向け仕様は https://mk-net2.nittc.jp/api-docs/ 、OpenAPI 3.0.3 JSONは https://mk-net2.nittc.jp/openapi.json で公開しています（2026-10-16）。Swagger UIからGETを実行でき、書き込み操作の試行は無効です。WebSocket仕様も同じページに記載しています。

## 一般参加の公開登録（2026-10-16）

参加ページ `/participate/` または `POST /api/v1/stations/register` で、管理者キーやユーザーアカウントなしに観測点を登録できます。本文はStationからidを除きconsent:trueを追加します。サーバーがpub-UUID形式の40文字IDを発行し、201でstationとtokenを一度だけ返します。投稿キーは自分の地点のsession・samples専用です。既存のキーと管理者登録APIは維持しています。紛失時の自動再発行・ログイン・メール確認は未提供です。

一般参加は試験運用として20地点まで。同じIPはUTC日付あたり3地点、連続登録は1秒以上あけてください。一般参加地点の投稿は10秒間に最大30回・15秒分サンプルまでで、超過は429です。登録情報・キーのSHA-256ハッシュ・日別にハッシュ化した登録元識別子だけを専用D1に保存します。IPの生値・投稿キーの平文・波形はD1へ保存しません。一般参加地点も未校正の参考値です。

公開登録のキー発行はDurable Object内で直列化し、同時登録と保存失敗を処理します。登録済み情報は10分間キャッシュし、通常の波形投稿でD1を書き込みません。D1のSQLトリガーで登録総数と日別上限を原子的に検査します。D1登録情報は既存のSQLite書き込み枠不足中も利用できます。KVは利用しません。通知の停止状態は従来どおりhealth.pushPausedを確認してください。

## MK-Net v2 低遅延バイナリ WebSocket インジェスト（2026-12-13）

従来の毎秒 JSON HTTP POST（`POST /api/v1/stations/:id/samples`）に加えて、Cloudflare Tunnel 経由で超低遅延・高安定に運用できる **MK-Net v2 バイナリ WebSocket** を自鯖 Node.js（`server/index.js` + `server/mknet-v2.js`）へ統合しています。既存の HTTP POST および `/ws` 購読 API とは完全に共存します。

| メソッド / プロトコル | パス | 認証・説明 |
|---|---|---|
| WSS / WS (Binary) | `/v1/mknet`（互換 `/v1/stream`） | 観測点 Bearer トークン＋`?station=<id>`（または `X-MKNet-Station`）。32 バイト固定ヘッダバイナリ波形受信・ACK/UTC 時刻同期・方法 B クラスタ一覧配信 |
| WSS / WS (Binary) | `/v1/mknet?role=subscriber`（互換 `/v1/subscribe`） | `ADMIN_TOKEN` / `ORIGIN_SECRET` / `MKNET_PEER_TOKEN` Bearer 認証。重複排除済みの生 32 バイト MK-Net v2 バイナリフレームをリアルタイム中継 |
| GET | `/v1/bootstrap` | 方法 B 健全インジェスト URL 一覧（改行区切り `text/plain`） |
| GET | `/v1/mknet/health` | MK-Net v2 インジェスト統計（`accepted`, `deduped`, `batchesFlushed`, `activeConnections`）およびクラスタ URL 一覧 |

### 認証とセンサー照合

- アップグレード時に `Authorization: Bearer <STATION_TOKEN>` と `?station=<id>`（または `X-MKNet-Station`）を検証します。認証失敗時は `401` で拒否します。
- 任意で `?sensor=<model>`（または `X-MKNet-Sensor`）を送ると登録済み `sensor.model` と照合し、不一致の場合は `409` で拒否します。

### ワイヤーフォーマットと動作

- フォーマットは `protocol-v2/include/mknet_proto.h`（Big Endian・32 バイト固定ヘッダ・加速度 `int32` マイクロ g `µg`）と 100% 互換です。1 回の WebSocket Binary メッセージに 1 フレーム（32 バイト）または複数フレーム連結（ESP32 実機では 12 サンプル = 384 バイト / 100 ms 周期、最大 4096 バイト）を送受信できます。
- サーバー側で `(stationId, sessionId, seqNo)` 単位の O(1) 64-bit ビットマップ重複排除を行い、ESP32 の静的リプレイバッファ（`MKNET_FLAG_REPLAY`）からの再送を欠損ゼロ・重複ゼロで統合します。
- 受信サンプルは `gal`（`accel_ug * 0.000980665`）へ変換し、0.5 秒単位のマイクロバッチで既存の `ObservationService` / `Engine`（気象庁計測震度計算・Web UI `/ws` 配信・Web Push）へ投入します。
- 接続直後に `MKNET_MSG_CLUSTER_LIST`（方法 B: 環境変数 `CLUSTER_INGEST_URLS` または `REALTIME_BASE_URL` 由来の `wss://.../v1/mknet`）を配信し、ESP32 は NVS へ永続化します。
- `MKNET_MSG_ACK`（既定 12 サンプルごと = 100 ms @ 120 Hz）には 64-bit Unix UTC マイクロ秒時刻に加え、10 バイトの `extra_data`（先頭 `'S','H'` + online/ready/clipped フラグ + 震度階級コード + `intensity*100` + `pgaGal*100`）を載せて返送し、ESP32 側 OLED にゼロヒープで参考震度を表示します。
- Node.js HTTP サーバーの `keepAliveTimeout`（95 秒）および `headersTimeout`（96 秒）を Cloudflare Tunnel の 90 秒より長く設定し、Keep-Alive 競合による 502 を防止しています。

