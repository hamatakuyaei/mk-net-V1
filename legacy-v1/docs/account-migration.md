# Cloudflareアカウント移行（2026-10-17）

2026-10-22追記: リアルタイム処理は自鯖Node.js＋nittc.jpのTunnelへ切り替え、ESP32もmk-net-origin.nittc.jpへ送信先を変更しました。実機の連続60秒受信を確認済みです。現在の構成は[self-hosting.md](self-hosting.md)、切替記録は[selfhost-cutover.md](selfhost-cutover.md)を参照してください。以下はアカウント移行時点の記録です。

移行先は同じログイン内の既存アカウントmk-n24です。アカウント名の変更は行っていません。

- 新アカウントID: 0fa89a2303e1a358b5b8a1646bd29241
- 新公開URL: https://mk-net.mk-net.workers.dev/
- D1: mk-net-registry / 275e8808-9a92-406f-b06b-a0d0dc792d4a
- このディレクトリのWrangler認証プロフィール: mk-net-next
- 現在の配備設定: wrangler.jsonc（wrangler.next.jsoncも同内容）
- 旧設定: wrangler.source.jsonc（旧アカウントIDを明示）

新アカウントにWorkers・Durable Objects・D1を新設し、管理・VAPID鍵・既存観測点の鍵ハッシュを非公開ファイルから設定しました。投稿キー自体は変更していません。旧D1のparticipant_stationsは0件で、登録データの欠落はありません。KVは使用しません。生波形は新アカウントでもメモリ120秒のみで、移行対象に含めません。

認証付きsessionが既存キーで200、各公開APIが200、公開登録のmetadataStorage=d1、storageReadOnly=falseを確認しました。旧サイトと旧リソースは削除・変更していません。旧設定で作業する場合は--config wrangler.source.jsonc --profile defaultを明示します。

## ESP32の送信先切替（2026-10-22）

COM8のESP32-D0WDQ6へ新URL向けファームウェアを書き込み、フラッシュのハッシュ検証と通常起動を確認しました。自動書き込みモードへの移行に失敗したため、BOOTを押したままENを押す操作後に書き込みました。.envのPUBLIC_BASE_URLとfirmware/mk-net/config.hは新URLです。既存のシリアル収集・監視プロセスは再開しないでください。

アクセスポイント起動後、Wi-Fi経由で新URLへの送信を確認しました。公開波形APIで直近2バッチ、WebSocketで1バッチ120サンプルの受信を確認し、連続60秒でready=true・online=true・gap=falseとなりました。起動直後にHTTP 400が3回ありましたが、その後は送信成功数が増え、待ちキュー0・破棄数とセンサー欠損数の増加なしで安定しました。計算結果は未校正の参考値です。

## 新しいURLでのPWA

ブラウザーの通知許可・Push購読・ホーム画面への追加・ローカル表示設定はオリジンごとです。新サイトで設定し直してください。古い購読は新オリジンへ自動移行していません。
