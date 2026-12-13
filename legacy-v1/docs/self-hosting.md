# Node.js自鯖の運用

Windows PC・Linux・Raspberry Pi OS 64bitで、Node.js 24以降を使用します。Windows依存のAPIはリアルタイムサーバーに含めません。ESP32はWi-FiでHTTPS投稿し、USB収集プログラムは起動しません。

## 構成

- 画面: https://mk-net.mk-net.workers.dev/ （mk-n24のWorkers Static Assets）
- 登録: 同サイトのPOST /api/v1/stations/register。D1には観測点メタデータと鍵ハッシュのみ保存。
- リアルタイムAPI: https://mk-net-origin.nittc.jp/api/v1/
- 波形WebSocket: wss://mk-net-origin.nittc.jp/ws
- Tunnel: nittc.jp側のアカウント。Node.jsの127.0.0.1:3000へ転送。

ESP32とブラウザーのリアルタイム通信はWorkersを経由しません。自鯖は保護された/internal/registryを起動時と通常10分ごとに読み、D1の登録情報を同期します。失敗時は1分間隔で再試行します。新規登録が投稿認証へ反映されるまで最大10分程度かかることがあります。

波形はメモリに120秒だけ保持し、再起動で消えます。ローカルSQLiteは鍵ハッシュを含む登録情報のキャッシュ、通知購読、再送防止用の連番予約を保持します。波形テーブルには新規書き込みしません。60秒の連続データがそろうまで参考震度の準備待ちになります。

## 別のサーバーで起動

1. Node.js 24とcloudflaredを各公式配布元からインストールします。
2. プロジェクトを配置し、`npm ci --omit=dev`を実行します。node_modulesは別のCPU・OSからコピーせず、移行先でインストールします。
3. `.env.selfhost.example`を`.env`へコピーし、既存のADMIN_TOKEN、ORIGIN_SECRET、VAPIDの値を安全に設定します。秘密情報を公開しないでください。
4. `node --env-file=.env server/index.js`で起動します。画面のビルドは自鯖の起動に不要です。
5. `deploy/tunnel.example.yml`を参考に、nittc.jp側のTunnelをlocalhost:3000へ接続します。Tunnelの認証ファイルは公開しません。
6. `cloudflared tunnel --config /etc/cloudflared/config.yml run YOUR_TUNNEL_UUID`で接続します。
7. `/api/v1/health`のbackend=nodejs-selfhost、ESP32の120サンプル/秒、60秒後ready=trueを確認します。

同じ公開ホスト名を維持すれば、ESP32の再書き込みはサーバー移設時に不要です。移設時は旧Node.jsと旧Tunnelコネクターを停止し、同時に異なるメモリ状態の複数プロセスへ振り分けないでください。データディレクトリ（波形は含まない）と秘密設定を安全に移します。移行先の初回同期にはWorkersへの通信が必要です。

旧Durable Objectsで登録した通知購読をすべて自動移行したことは確認できていません。自鯖への切替後、ブラウザーの「設定・揺れの通知」で通知設定を保存し直してください。VAPID鍵は維持しています。

## 常駐運用

Linuxでは`deploy/mk-net.service`を環境に合わせて編集します。例では専用ユーザーmknet、配置先/opt/mk-net、Nodeの場所/usr/bin/nodeを使用します。dataディレクトリを事前作成しmknetに書き込み権限を与えてください。cloudflaredも別のsystemdサービスとして常駐させます。

Windowsでは`npm start`がNode.js単体起動です。`npm run start:all`はNode.jsとTunnelを監視して再起動します。USB収集やDurable Objectsリレーは起動しません。PCのスリープ・停止中は波形配信と通知も停止します。このPCでは2026-10-30にタスク「MK-NET Selfhost」を設定済みです。ログイン時に非表示で起動し、通常時は同タスクを使用してください。詳細は[Windows常駐設定](windows-startup.md)を参照してください。

## セキュリティと復旧

Node.jsは127.0.0.1へbindし、外部公開はTunnelだけにします。DIRECT_PUBLIC=trueはTunnelからの公開APIを有効にする設定で、投稿には従来の観測点Bearerキーが必要です。管理用エンドポイントはADMIN_TOKENで保護します。ブラウザーの書き込みとWebSocketはALLOWED_ORIGINSの画面に制限し、外部の機器やAPIクライアントはOriginなしで利用できます。

既存のDOクラスは移行互換用に残っていますが、公開ルートとbindingsから外し、アラーム停止・既存WebSocket切断を行います。namespaceと旧データは復旧用に残し、リアルタイム処理には使用しません。元アカウントの別システムや他のTunnelは変更しません。
