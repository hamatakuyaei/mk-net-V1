# 旧PC中継構成の記録（現在は使用しません）

# mk-net2.nittc.jp への公開

## 現在の稼働構成：外向きWSS 443番中継

`https://mk-net2.nittc.jp` で実機のデータ受信・公開API・WebSocketの疎通を確認済みです。現在のネットワークではCloudflare Tunnel用7844番ポートのQUIC・HTTP/2とも接続できなかったため、`wrangler.jsonc` の `USE_PC_RELAY: "true"` を有効にしています。

PCの `npm run relay` が `wss://mk-net2.nittc.jp/relay/connect` へ外向き接続します。共有秘密鍵 `ORIGIN_SECRET` でPCを認証し、Durable Object `PcRelay` がHTTP要求と観測イベントを中継します。APIの認証・検証・SQLite保存・FFT計算・Push配信は本PCのNode.jsが担当します。Durable ObjectはPCゲートウェイごとに1つで、測定値の永続保存には使用しません。

再起動は作業フォルダーで **`npm run start:all`**。既存のサーバー・シリアル・中継プロセスを停止してから実行してください。Node.jsは127.0.0.1:3000だけで待ち受け、共有鍵のないアクセスを403で拒否します。ローカル画面もこの認証の対象になるので、稼働中の画面は公開URLから開きます。

配備後は中継クライアントを再起動し、最新のWorkerとの接続を確認してください。`npm run check:public` でAPI、投稿認証、実測WebSocketを確認できます。Cloudflare側の初回インスタンス作成で一時的な内部エラーが発生しましたが、最終確認では解消しています。

以下は通常のCloudflare Tunnelへ切り替える場合の手順です。専用Tunnel `mk-net` と `mk-net-origin.nittc.jp` のDNSは作成済みですが、現在は接続を停止しています。既存の他サービスのTunnelは変更していません。

Cloudflareアカウント `rpiuser1923@gmail.com` で、`nittc.jp` の対象ゾーンまたはカスタムホスト名を管理できることが前提です。ログイン状態は `npx wrangler whoami` で確認してください。メールアドレスだけでは認証できません。必要なら `npx wrangler login` を実行します。

## 1. ローカル起動と確認

READMEのセットアップを完了し、実機から安定して波形を受けられることを確認します。PCの時計を同期し、スリープを無効化してください。未確認の配線・設置条件では観測品質を保証できません。

## 2. Cloudflare Tunnel

Cloudflare Zero Trustダッシュボードで、Node.js向けのTunnelを作成します。Windows用 `cloudflared` をインストールし、画面の指示に従いサービスとして起動します。Tunnel認証トークンはソース管理やチャットに貼り付けないでください。

公開ホスト名の例：`mk-net-origin.nittc.jp` → `http://127.0.0.1:3000`。公開画面の `mk-net2.nittc.jp` と同じ名前にはしません。

オリジンURLは例なので、実際に作成したホスト名を使います。適切なCloudflare Accessのサービス認証を追加することもできます。初期実装の共有鍵認証を必ず設定してください。

## 3. オリジンの認証

ランダム32バイト以上の文字列をパスワード管理ツールなどで生成し、ローカル `.env` の `ORIGIN_SECRET` に設定。同じ文字列をWorkersのsecretに設定します。キーは画面やログに出さず、以下の対話入力を使ってください。

```powershell
npx wrangler secret put ORIGIN_SECRET
npx wrangler secret put ORIGIN_URL
```

`ORIGIN_URL` は `https://mk-net-origin.nittc.jp`。Node.jsを再起動すると、共有鍵のないTunnel直アクセスを403で拒否します。serialブリッジも `.env` の共有鍵を使います。管理者トークンはローカルNode.jsだけに保存し、Workerには設定しません。

## 4. Workersの公開

Tunnel経路を使用する場合だけ `USE_PC_RELAY` を `"false"` に変更してください。現在の443番中継では `ORIGIN_URL` は使用しません。

```powershell
npm run build
npm run worker:check
npm run deploy
```

`wrangler.jsonc` は `mk-net2.nittc.jp` のカスタムドメインを宣言済みです。既存のDNSレコードと衝突する場合は、対象が今回のサービス用であることを確認してから調整します。ドメインの管理権限を持たないアカウントでは公開できません。

公開後の確認：

1. `/api/v1/health` が200、画面のライブ接続が成立する。
2. 観測点の生波形・最終観測時刻が更新される。
3. Node.js停止時はAPIが503、画面のデータは停止表示になる。
4. Tunnelオリジンへの鍵なしアクセスが403になる。
5. 実端末でPWAを追加し通知を許可。試験用の実測投稿地点で閾値通知・解除を確認する（合成波デモ地点は通知対象外）。

## 運用

Node.js、シリアルブリッジ、中継クライアント（現在は `npm run relay`、Tunnel経路ならcloudflared）は常時起動が必要です。Windowsの自動起動設定は変更していません。必要に応じてタスクスケジューラーに `npm run start:all` を登録し、再起動後の復帰を確認してください。SQLiteの `data/` と `.env` はアクセス制限付きでバックアップします。WAL稼働中はSQLiteのバックアップAPIまたは停止後のコピーを使用してください。

投稿データは24時間で削除します。サンプルごとのJSONは容量が大きいため、長期運用前に保存形式・保持期間・バックアップ・公開座標の精度を決定してください。単一イベントループでFFT処理をする初期構成なので、地点数を増やす前に負荷試験と計算スレッドの分離が必要です。

Cloudflare WAF/レート制限では投稿API、管理者API、購読登録に別々の上限を設定してください。運用トークンの失効・再発行と利用者の参加審査は初期版には含まれていません。

参考：[Workers WebSocket](https://developers.cloudflare.com/workers/runtime-apis/websockets/)、[Tunnelの作成](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/)。

