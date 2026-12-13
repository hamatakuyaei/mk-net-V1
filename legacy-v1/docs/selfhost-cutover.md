# 自鯖切替の確認記録（2026-10-22）

- Node.jsの自鯖とこのプロジェクト専用Tunnelを、このWindows PCで監視起動しました。
- 元アカウントnittc.jpの既存Tunnelと、mk-n24側のWorkers・D1を併用します。
- 公開API https://mk-net-origin.nittc.jp/api/v1/health は200、backend=nodejs-selfhost、波形保持方式memoryです。
- 観測点mk-001の従来Bearerキーでsessionの200を確認しました。公開WebSocketでstationsメッセージを受信しました。
- mk-n24のWorkerからDO bindingsを除去しました。Worker側に波形受信・計算・中継処理はありません。旧DOは互換クラスでアラームと既存接続を停止し、データは削除していません。
- ブラウザーのAPI・WebSocket接続先とSwaggerのserversを自鯖へ変更しました。登録は従来のWorkers+D1です。
- 全30テストと画面ビルドが成功しました。自鯖テストで60秒計算、波形DB書込0件、認証同期が毎秒呼ばれないこと、再起動後の連番保護と空の波形履歴を確認しました。
- 最終配備版: d5c3652f-2a2b-4637-be8b-6e3edd28b7be。

## ESP32の切替

COM8へのUSB接続後、送信先mk-net-origin.nittc.jpのファームウェアを書き込み、フラッシュのハッシュ一致を確認しました。アクセスポイント起動後に認証付きHTTPS送信が開始し、Tunnelの公開WebSocketで実機の120サンプル/秒を受信しました。連続60バッチでwindowSeconds=60・ready=trueとなりました。起動直後の診断では送信待ち・破棄・センサー欠損がすべて0です。ブラウザーでもライブ接続・受信中を確認しました。

実機受信中のローカルSQLiteのbatches件数は0、公開healthのbackendはnodejs-selfhostでした。検証中に一時的なセンサー飽和があり、直近の状態ではclipped=false・gap=falseを確認しました。表示震度は未校正の参考値であり、この切替検証では機器の精度や校正を確認していません。

## 稼働上の注意

回線変更前はTunnelのQUICとHTTP/2接続が失敗し、回線変更後に公開APIの200を確認しました。自鯖を置く回線でcloudflaredが接続できる必要があります。自鯖・Tunnel停止時にDOへ戻る仕組みはありません。2026-10-30にWindowsログイン時の自動起動タスク「MK-NET Selfhost」を登録しました。現在のWindows環境では同タスクがNode/Tunnelを監視します。二重起動を避けるため、通常はnpm run start:allを別途実行しないでください。詳細はwindows-startup.mdを参照してください。

Raspberry Pi実機での負荷試験は未実施です。Node.js 24以降・64bit OSを前提に、起動手順とsystemd例を用意しました。
