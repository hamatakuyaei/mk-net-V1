# MK-NET 民間強振観測網

ESP32 + LSM6DSV16Xによる民間加速度観測網です。画面は https://mk-net.mk-net.workers.dev/ 、リアルタイムAPIは https://mk-net-origin.nittc.jp/api/v1/ です。

ESP32 → Wi-Fi → nittc.jpのCloudflare Tunnel → 自鯖Node.js（受信・震度計算・WebSocket・通知）

Workersは画面と公開登録APIを配信し、D1は登録情報と鍵ハッシュを保持します。毎秒の波形投稿・配信にWorkers/D1/Durable Objectsを使用しません。生波形は自鯖のメモリに120秒のみ保持します。

Node.js 24以降でWindows・Linux・Raspberry Pi OS 64bitに対応します。自鯖とTunnelの常時起動が必要です。[自鯖の起動・移設手順](docs/self-hosting.md) と [systemd設定例](deploy/mk-net.service) を参照してください。

## 観測機器

観測点は `mk-001`「東京高専電子科フロア」、座標35.6393414 N / 139.2980431 E。ESP32-D0WDQ6、LSM6DSV16X、SDA GPIO32／SCL GPIO33、公称120Hz・±2gです。

1. `.env` に `WIFI_SSID`, `WIFI_PASSWORD`, `STATION_ID`, `STATION_TOKEN` を設定する。
2. `node --env-file=.env scripts/prepare-firmware.mjs` で公開しない `firmware/mk-net/config.h` を生成する。
3. [firmware/README.md](firmware/README.md) に従ってコンパイルし、COM8へ書き込む。
4. ESP32に電源を供給する。USBを使う場合も通信はWi-Fiで行う。

`npm run serial`は旧USB収集用で起動しません。`npm start`は自鯖単体、`npm run start:all`は自鯖とTunnelの監視起動です。Wi-Fi認証情報・投稿鍵はソース管理や公開静的ファイルに含めません。

## クラウド開発と公開

```powershell
npm install
npm test
npm run build
npx wrangler dev
npx wrangler deploy
```

[docs/self-hosting.md](docs/self-hosting.md) に現行の構成と起動・移設手順を記載しています。

## 実装内容

- 日本地図上の観測点、地点選択、直近30秒の3軸加速度波形、参考震度、通信状態
- 認証付き観測点登録／加速度投稿、公開REST APIとWebSocket配信
- 測定レンジ・分解能・ノイズ密度・設置状況などのセンサーメタデータ
- UTC時刻と単調増加連番の検査、欠損時の集計リセット、通信断・飽和表示
- ESP32のWi-Fi再接続、HTTPS送信の再試行、有限キューと欠損時の計算窓リセット
- 生波形はDBへ書き込まず、メモリ内に直近120秒のみ保持。再起動後の震度計算は最大60秒の再集計が必要
- PWA、サーバー側の地点別閾値判定、Web Push通知と解除
- P2P地震情報の地震・津波・緊急地震速報（警報）受信、公式強震モニタへのリンク
- Workersの静的配信・D1登録管理、自鯖Node.jsでの受信・メモリ保持・計算・通知

## 震度の扱い

[気象庁の公開式](https://www.jma.go.jp/jma/kishou/know/jishin/kyoshin/kaisetsu/calc_sindo.html) に従い、3軸のフーリエ変換 → 3つの周波数フィルター → 逆変換 → ベクトル合成 → 累積0.3秒の振幅 → `2 log10(a) + 0.94` → 所定の端数処理を実装しています。

直近60秒の有限波形を約1秒ごとに再計算します。5秒から暫定表示し、通知は60秒の連続記録が揃ってから有効になります。波形の平均値を各軸で除去し、FFTのため2のべき乗までゼロ埋めします。有限窓の端部効果があるため、地震全体を対象にした公式の計測震度や、防災科研の逐次的なリアルタイム震度と一致する保証はありません。センサーの公称ODRの誤差は、ESP時刻に基づく線形補間で120 Hzの等間隔データへ変換します。欠損サンプルをまたぐ補間は行わず、連番欠損や大きな時刻の飛びでは計算窓をリセットします。

参考震度を算出するアルゴリズムの実装であり、検定済み震度計・機器校正・地盤設置の確認は未実施です。±2 gでは大きな揺れが飽和する場合があります。分解能16 bitは精度を保証しません。ノイズ密度は未確認なので `null` としています。通知は緊急地震速報や地震予測ではなく、**その地点で既に観測された揺れ**に基づきます。

## 公開

[docs/self-hosting.md](docs/self-hosting.md) を参照してください。秘密鍵は.envとWrangler secretsに保存し、公開しません。

## API

[docs/api.md](docs/api.md) を参照してください。投稿トークンは観測点ごとに異なります。一般参加者はメールでログインし、複数の地震計を登録・編集・公開／非公開・削除できます。[アカウントと地震計管理](docs/accounts.md)を参照してください。

## 検証

```powershell
npm test
npm run build
npm run worker:check
npm run check:public
```

解析的に振幅が求まる円運動波形でフィルター・対数変換を確認し、重力除去、震度階級境界、API認証、重複・不正投稿、欠損、WebSocket配信を検証します。公式実記録との突合、実機の長時間計測、実端末へのバックグラウンド通知は別途実施が必要です。

## 外部サービス

- [P2P地震情報 JSON API v2](https://www.p2pquake.net/develop/json_api_v2/)：ブラウザーから接続し、出典を表示。
- [防災科研 強震モニタ利用条件](https://www.kyoshin.bosai.go.jp/ja/about_kmoni/)：転載・再配布や画像からの観測値抽出を避け、公式画面にリンク。埋め込み・データ統合は許諾と仕様確認後に検討。
- [OpenStreetMap](https://www.openstreetmap.org/copyright)：地図の出典を表示。広域運用時は利用量に応じてタイル提供者の契約を用意してください。

自鯖は単一プロセスで観測状態を管理します。複数プロセスへ同じ地点を分散するとメモリ波形が分断されるため、現構成では水平分散しないでください。

