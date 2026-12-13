# 現行構成（2026-10-22）

自鯖Node.js + nittc.jpのTunnelへ移行しました。現行の起動・移設手順は [self-hosting.md](self-hosting.md) を参照してください。以下は旧Durable Objects構成の記録です。

# Cloudflare直受信構成の公開・運用

現在の経路は **ESP32 → 2.4GHz Wi-Fi → HTTPS → Workers → ObservationNetwork（Durable Object）** です。PCのNode.jsプロセス、シリアルブリッジ、Tunnel、PC Relayは不要です。公開URLは https://mk-net.mk-net.workers.dev （アカウントmk-n24）です。

サーバー側はNode.js互換JavaScript（ES Modules、node:crypto等）で、`nodejs_compat` を有効にしたWorkersランタイムで動作します。単一のSQLite-backed Durable Objectで保存・認証・60秒の気象庁方式参考震度計算・通知閾値判定・WebSocket配信を行います。既存のNode.js版と計算・検証・Push判定を共有しています。

## 設定・配備

`wrangler.jsonc` の `CLOUD_INGEST: "true"` がクラウド経路を優先します。`OBSERVATIONS` は `ObservationNetwork`、SQLite移行タグは `v2`。旧 `PcRelay` は復旧用に定義を残しますが、現在の観測APIは通りません。

Workers Secretに `ADMIN_TOKEN`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` を登録します。Wi-Fiパスワードと観測点の投稿トークン自体をWorkers Secretや静的アセットへ登録する必要はありません。

```powershell
npm test
npm run build
npx wrangler types
npx wrangler deploy --dry-run
npx wrangler deploy
```

## 旧PCからの初期移行

1. `.env` と `data/mk-net.sqlite` を保持した状態で `node --env-file=.env scripts/prepare-cloud.mjs` を実行。
2. `npx wrangler secret bulk data/cloud-secrets.json` で既存の管理・Push鍵をSecretへ移す。
3. 配備後、`data/cloud-import.json` を管理者Bearer認証付きで `POST /api/v1/admin/import` へ送る。観測点と投稿鍵ハッシュ、通知購読を同時に取り込む。クラウドに観測点がある場合は再実行できない。
4. 旧PCの収集・中継を停止する。Wi-Fi版ESPへ切り替える。

上記JSONは `data/` 内の非公開ファイルです。鍵をコンソール・スクリーンショット・公開ファイルへ出しません。旧生波形はPCのDBに残し、現在のクラウド版では生波形を永続保存しません。旧PC構成の手順は `deployment-legacy-pc.md` に記録しています。

## 確認

- `/api/v1/health` が `backend: "cloudflare-durable-object", pcRequired: false` を返す。
- PCゲートウェイ停止中でもAPIとブラウザーのWebSocket接続が動く。
- ESPのログに `authenticated HTTPS upload ready` と受理バッチ数が表示される。
- 公開APIの `lastSampleAt` が更新され、60秒後に `ready: true`。
- 電源再投入後も連番が復帰し、デプロイ・ハイバネーション後に直近60秒窓を復元する。

## 保存・規模・通知

2026-10-16以降、生波形はSQLiteへ書き込まず、メモリ内だけで直近120秒（最大300バッチ）を保持します。計算窓もメモリ上の60秒分です。再起動・退避・デプロイ後は波形が空になり、連続60秒を再受信するまでready=falseで通知を待機します。以前の永続記録は従来の24時間期限で削除し、新APIの履歴には使いません。送信番号は1024バッチ単位で上限を予約して小さな管理情報だけをDBに保存し、再起動後は未使用番号を飛ばします。ESP32は既存の409処理で追随できます。毎秒の状態更新もDBには書き込みません。WebSocketはハイバネーションAPIを使用し、読み取り専用、初期上限500接続。地点一覧は接続時・観測点登録時・約60秒ごと、サンプルは到着ごとに配信します。画面は個々の観測時刻から10秒で未受信を判定します。

Web Push暗号化とVAPID生成はNode.jsライブラリ、送信はWorkersのfetchで行います。既存の通知鍵を保持するためブラウザーの購読を再作成する必要はありません。60秒連続データ・非飽和・実観測地点でのみ判定し、閾値復帰と60秒の最短間隔を維持します。実端末のバックグラウンド到達試験は別途必要です。

大量地点へ拡大する前に、地点ごとのオブジェクト分割・保存形式・保持期間・Cloudflare利用量と費用・バックアップを設計してください。Cloudflareの保存容量・リクエスト・CPU等の上限を超える無制限な運用を前提にしていません。

参考：[SQLite Storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)、[WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)。


2026-10-16の実環境ログで、Durable Objects無料枠の書き込み行数超過を確認しました。枠超過時は初期化・管理情報の書き込み・旧履歴削除・Alarm予約が失敗しても既存観測点のAPIを停止しません。読み取り専用時の送信番号はサーバー時刻から大きな開始番号を割り当て、ESP32の既存409処理で再同期します。生波形は引き続きメモリだけです。通知の状態を書き込めない間はWeb Pushを一時停止します。health.storageReadOnly / pushPausedで状態を確認できます。約1分ごとに枠回復を確認して管理情報の保存を再開します。新規観測点登録や通知設定変更は、書き込み枠が回復するまで利用できない場合があります。

書き込み行数の上限とは別に、Workers/DOのリクエスト数・実行時間・メモリ等の制約があります。毎秒HTTP投稿は1地点あたり約86,400リクエスト/日となるため、多地点運用の無料枠適合を保証するものではありません。地点追加時には投稿の集約・WebSocket化等を別途検討してください。


実環境ではSQLiteの読み取りもQuotaエラーとなったため、既存の1観測点の登録情報・投稿鍵ハッシュをSecret `STATION_REGISTRY_SNAPSHOT` に退避しました。生の投稿鍵は含めず、APIにもハッシュを返しません。DBの初期化がQuotaエラーなら、このSecretから既存地点の認証・配信を継続します。新しい観測点の登録・鍵更新時はこの退避用Secretも更新してください。通常のDBアクセスが回復したら元の永続登録情報へ戻り、メモリ上の波形・計算窓・送信番号を引き継ぎます。

削除も書き込みに数えられるため、枠超過中の旧生波形は削除を実行できず、24時間の期限を過ぎても残る場合があります。枠回復後のAlarmで期限切れ分を削除します。新しい生波形のDB書き込みはありません。

公開版でhealth.waveformStorage=memory、storageReadOnly=true、波形APIのメモリ履歴29バッチ、ESP32のWebSocket120サンプル、未認証投稿401を確認しました（2026-10-16）。

WindowsのシステムNode.jsでWranglerがネイティブ終了する場合は、同梱Node.jsで `node_modules/wrangler/bin/wrangler.js deploy --config wrangler.jsonc --no-autoconfig` を実行するとデプロイできました。


## 一般参加のD1（2026-10-16）

PUBLIC_REGISTRY_DBはmk-net-registry専用D1です。worker/migrations/0001_public_registry.sqlでparticipant_stationsと登録制限トリガーを定義します。登録情報・キーハッシュ・日別にハッシュ化した登録元識別子・登録日時だけを保存し、波形テーブルはありません。KVは使用しません。

D1一覧取得は認証エラーでしたが、作成・migration適用は成功しました。管理者用APIの既存SQLite登録と既存機器のキーは維持します。一般参加はD1から読み込み、既存SQLiteのquota fallback中も認証できます。登録情報は10分間キャッシュし、生波形はDurable Objectのメモリ120秒のみです。

上限20地点・同じIPのUTC日付ごと3地点はSQLトリガーとworker/public-registry.jsの定数を合わせて変更してください。通常の波形投稿でD1には書き込みません。
