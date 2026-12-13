# Windows常駐設定（2026-10-30）

タスクスケジューラの **MK-NET Selfhost** を現在ユーザー・通常権限で登録しました。トリガーはWindowsログイン時です。パスワードの保存、実行ポリシーの変更、管理者権限での実行は行っていません。ログイン前・ログアウト後の実行を保証するWindowsサービスではありません。

`scripts/keep-selfhost-running.ps1` が `scripts/run.js` を監視します。Nodeサーバーとcloudflaredの子プロセスはrun.jsが3秒後に再起動し、Node監視プロセス自体が停止した場合もWindows側が約15秒以内に検出して復旧します。Windows監視自体が異常終了した場合はタスクスケジューラが1分間隔で再試行する設定です。実行時間制限はありません。二重実行はタスク設定と名前付きMutexで抑止します。

PIDの再利用で別のプロセスを停止しないよう、PIDと生成時刻を記録・照合します。旧監視の子プロセスは、記録と一致したものだけを整理して再起動します。data/supervisor-state.jsonとdata/selfhost-supervisor.pidは非公開の運用状態です。

動作中はSetThreadExecutionStateでSYSTEM_REQUIREDを要求してアイドルによるスリープを抑止します。DISPLAY_REQUIREDは要求しないため画面消灯は可能です。電源プラン自体は変更しません。手動スリープ、蓋を閉じた際のスリープ、電源OFF、OS更新、回線断などを防ぐ保証はありません。常時配信にはPCの電源・ログイン状態とネット接続が必要です。

## 状態確認・手動開始

```powershell
Get-ScheduledTask -TaskName 'MK-NET Selfhost'
Get-ScheduledTaskInfo -TaskName 'MK-NET Selfhost'
Start-ScheduledTask -TaskName 'MK-NET Selfhost'
Get-Content data/startup.log -Tail 20
Get-Content data/runtime.log -Tail 20
```

自動起動を解除するには `Disable-ScheduledTask -TaskName 'MK-NET Selfhost'` を使います。これは次回の起動を無効化するもので、既に動作中のサーバーは停止しません。

## 検証

- 変更前後とも自鯖ローカルと公開 `https://mk-net-origin.nittc.jp/api/v1/health` がHTTP 200。
- タスクRunning・ログイントリガー・実行時間制限PT0S・異常時RestartCount 999を確認。
- Windowsへのsystem-awake要求が成功したことをstartup.logで確認。powercfg /requestsの管理者向け一覧確認は現在の通常権限では実行できませんでした。
- 監視対象Nodeを1回停止し、旧Node/Tunnelだけが整理され、新しい監視PIDで約15秒後にローカル200へ復帰したことを確認。公開APIも200へ復帰。
- 旧3プロセスが残らず、新監視の下にNodeとTunnelが各1つあることを確認。
- Windowsのログアウト・再起動そのものは実行していません。

参照: [Microsoft SetThreadExecutionState](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setthreadexecutionstate)、[タスクのセキュリティコンテキスト](https://learn.microsoft.com/en-us/windows/win32/taskschd/security-contexts-for-running-tasks)。
