# ESP32 + LSM6DSV16XTR / ADXL335 + OLED（Wi-Fi直送版）

`mk-net/mk-net.ino` は、ESP32からWi-Fi経由で `PUBLIC_BASE_URL`（現在は `https://mk-net-origin.nittc.jp`） へ直接加速度を送信します。USBは電源供給と診断ログだけに使います。受信側の自鯖Node.jsとTunnelは常時稼働させてください（Raspberry Piへの移設可）。

## 構成と設定

- ESP32-D0WDQ6、SDA GPIO32 / SCL GPIO33、I2C 400kHz、LSM6DSV16X 0x6A/0x6B自動検出
- STM32duino LSM6DSV16X公式ライブラリ。生の16bit値と感度を使い、整数mgへの丸めを避ける
- GM009605（SSD1306、128×64）: VCC→3V3、GND→GND、SDA→GPIO21、SCL→GPIO22。センサーのWireとは別のハードウェアI2Cコントローラーを使用し、0x3C/0x3Dを自動検出します。
- 表示用にAdafruit SSD1306（2.5.17で確認）、Adafruit GFX、Adafruit BusIO、ArduinoJson（7.4.3で確認）が必要です。
- 公称120Hz、±2g、gal。1mg = 0.980665gal。重力はクラウドのフィルターで除去
- Wi-Fiは2.4GHz。SSID・パスワード・観測点投稿鍵は `.env` に保存し、次でヘッダーを生成

```powershell
node --env-file=.env scripts/prepare-firmware.mjs
```

生成先 `firmware/mk-net/config.h` は公開・コミット対象外です。必要な変数は `WIFI_SSID`, `WIFI_PASSWORD`, `STATION_TOKEN`、任意で `STATION_ID`（既定mk-001）、`PUBLIC_BASE_URL`（送信先のHTTPSオリジン）。公開ヘッダー `trust-roots.h` はGoogle Trust ServicesとLet's Encryptの公式ルートCAを含みます。`node scripts/update-trust-roots.mjs` で取得・CA検証・更新できます。HTTPSのホスト名・証明書検証を有効にし、`setInsecure` は使いません。

## コンパイル・書き込み

Arduino ESP32コア3.3.8、FQBN `esp32:esp32:esp32` を使用しています。Arduino IDEのライブラリマネージャーでSTM32duino LSM6DSV16Xを導入するか、既存 `firmware/vendor` を指定します。

```powershell
./firmware/build.ps1
./firmware/build.ps1 -Upload -Port COM8
```

書き込み前にシリアルモニターと旧PC収集プログラムを停止してください。自動で書き込みモードへ入らないボードではBOOTを押しながら接続開始し、必要ならENを一度押します。診断ログは460800baudです。Wi-Fi認証情報と投稿鍵はログへ出しません。

## 接続した地震計の震度表示

1秒ごとの波形送信に対する応答 `status` の参考震度をOLEDへ表示します。自分の `MK_STATION_ID` に送信した波形だけが対象で、他の地点の値や強震モニタの値は取得しません。追加の定期GETは不要です。気象庁方式の計算は引き続き自鯖で実行します。

画面はASCII表記で `REF SHINDO` と震度階級を表示し、5弱/5強/6弱/6強は `5-`/`5+`/`6-`/`6+` と表記します。5秒以降の暫定値には `WARMUP` を付け、60秒揃うと通常表示になります。未計測は `--`、未接続は `NO SENSOR`、データ未到達・10秒以上更新がない場合は `Waiting for server`、飽和時は `SENSOR CLIPPED` とし、古い震度を現在値として表示しません。OLEDの更新は4Hzです。

センサーなしでも起動し、OLEDに `-- / NO SENSOR` を表示します。このモードではWi-Fi接続・API送信・架空の加速度生成を行いません。センサーをGPIO32/33へ接続して再起動すると、通常の計測・送信を開始します。センサーの配線作業は電源を切って行ってください。

表示器を検出できない場合も、センサーがあれば計測・送信は継続します。実測値の表示には、自鯖とTunnelの稼働および当該地点の有効な投稿キーが必要です。

## 計測と通信

Core1で取得し、Core0でHTTPS送信します。センサー内部FIFOに加速度と各タイムスロットのタイムスタンプを蓄積し、読み出しが通信処理で遅れても計測値を保持します。FIFOの16bit生値を使い、タイムスタンプはタグカウンターで加速度へ対応付けます。ST AN5763の6.4節・9.11節に従い、工場出荷時の周波数補正値INTERNAL_FREQ（FREQ_FINE）で時計の単位を補正し、現在のセンサー時計とESP単調時計を対応付けます。線形補間で120Hzの等間隔サンプルに変換し、FIFO overrun・I2Cエラー・タイムスタンプ不連続では部分バッチを破棄します。欠損をまたぐ補間はしません。

1秒120サンプルを投稿します。未送信キューは8バッチまでで、あふれた場合は古いバッチを捨てます。10秒より古い送信待ちデータも捨てます。失われた時間の前後はクラウドで欠損と判定し、60秒の連続計算窓をリセットします。ログの `dropped` と `sensor gaps` は起動後の累計です。長時間のオフライン記録を保存する機能はありません。

起動・再接続時に認証付き `/stations/:id/session` から次の連番とUTCを取得します。ビルド時刻をTLS検証の初期時計とし、認証済みHTTPSのサーバー時刻とSNTP（time.cloudflare.com / time.google.com / pool.ntp.org）で時計を合わせます。UTC時計が50ms以上変化した場合は部分バッチを破棄して再同期します。HTTPSの時刻は往復遅延を含む近似であり、GNSS精度を保証しません。長期運用ではNTP到達性・時計ドリフトを検証してください。

Wi-Fi再接続、HTTPS失敗時の再試行、409時の連番復旧に対応します。PCで旧 `npm run serial` を起動すると診断ログを加速度として扱えず、旧ウォッチドッグがボードをリセットするため、Wi-Fi版では使用しません。

FIFOと内部タイムスタンプを利用しますが、時刻精度・温度ドリフト・校正・固定設置などの品質評価は引き続き必要です。[ST AN5763](https://www.st.com/resource/en/application_note/DM00851721.pdf)を参照しています。公式ライブラリ：[STM32duino LSM6DSV16X](https://github.com/stm32duino/LSM6DSV16X)。


## ADXL335への一時切替（2026-10-29）

設定ファイルは `firmware/mk-net/sensor-config.h` です。`MK_SENSOR_MODE` を `MK_SENSOR_ADXL335` または `MK_SENSOR_LSM6DSV16XTR` に変更して再ビルド・書き込みします。自動選択やGPIOスイッチは使いません。ADCの浮いた入力からセンサーの有無を確実に判定できないため、ADXL335モードでは配線を確認してください。

添付された `ADXL335.pdf` の8ピンモジュール（各軸0.1µF、帯域約50Hz）に合わせた配線:

| ADXL335のピン番号・名称 | ESP32 |
|---|---|
| 1 Vdd | 3V3（5Vへ接続しない） |
| 2 Self Test | GND |
| 3 / 4 / 8 GND | GND |
| 7 X Out | GPIO34 |
| 6 Y Out | GPIO35 |
| 5 Z Out | GPIO36 / VP |

OLEDは引き続きSDA21/SCL22、LSM6DSV16XTRはSDA32/SCL33です。ADXL335はADC1を使うので、Wi-Fi利用時のADC2競合を避けています。

3.3V時の公称値として各軸ゼロ点1650mV、感度330mV/gを設定しています。`analogReadMilliVolts()` によるADCの電圧校正と、センサー自身の感度・ゼロ点校正は別です。後者は未実施であり、定量評価には各軸の+1g/-1gによる校正、電源実測、周波数応答・ノイズ評価が必要です。設定配列 `ADXL_ZERO_MV` と `ADXL_MV_PER_G` へ反映できます。ADC1の12bitはセンサーの実効分解能・精度を保証しません。

各軸の切替直後のADC変換を捨て、8回のmV読み取りを平均して120Hzへ取り込みます。基板側50Hzのアナログフィルターを前提とする一時運用です。平均化は理想的なアンチエイリアスフィルターではなく、50Hz付近やそれ以上の成分の誤差は別途評価が必要です。実測と予定時刻の差が2msを超える、ADC読み取りが6msを超える、UTCが50ms以上ずれる、または電圧・加速度範囲外の場合は部分バッチを捨てて再同期します。欠損を隠して波形を補いません。起動時に各軸のmV、動作中に読み取り時間と欠損数をシリアルへ出します。

### サーバーの機種情報も切り替える

切替前にESP32の電源を切り、登録済みセンサー情報を実機と揃えてください。一般参加の所有地点は管理画面から編集します。元のmk-001に限り、運営用の `scripts/set-sensor-profile.mjs adxl335` または `lsm6dsv16xtr` を、`.env` を読み込んだWrangler対応Nodeで実行できます。秘密情報を端末へ表示せずWorker側の元の登録情報を更新し、ローカル自鯖へ同期します。変更前の情報は非公開のdata配下へ保存します。

`/session` 応答の `sensor` と `sampleRate` を実機設定と照合します。不一致ならOLEDに `SENSOR PROFILE ERROR` を表示し、送信しません。各バッチにも `sensorModel` を含め、切替途中の古い機種のバッチをサーバー側で拒否します。既存クライアントのこのフィールドは省略可です。センサー情報の変更時は自鯖の計算窓とメモリ波形をクリアします。LSMモードへ戻す場合も登録情報の変更・再ビルド・再書き込みをセットで行ってください。

表示の機種名で現在の選択を確認できます。参考震度の計算は両モードとも自鯖の同じ気象庁方式を使用します。ADXL335の公称値・未校正のADCで得た値を、校正済み地震計と同じ精度とは扱わないでください。

参照: [Analog Devices ADXL335仕様](https://www.analog.com/media/en/technical-documentation/data-sheets/ADXL335.pdf)、[Espressif ADC API](https://docs.espressif.com/projects/arduino-esp32/en/latest/api/adc.html)。基板の電源・感度・帯域・ピン番号はユーザー提供PDFに従いました。

### 検証状況

2026-10-29: ADXL335選択の最終版は1,107,528 bytes（84%）、静的RAM 50,200 bytes（15%）でビルド成功。サーバー側は39件のテストに合格。自鯖/Tunnelを起動し、認証付きsessionがADXL335・±3g・120Hzを返すことを確認。配線完了待ちのため、この時点ではADXL335版を実機へ書き込んでおらず、電圧・連続波形・実測震度の確認は未実施です。LSM選択での実機確認もセンサー再接続後に必要です。

実機確認（同日）: COM5のESP32-D0WD-V3へADXL335対応最終版を書き込み、フラッシュ検証成功。OLEDは0x3Cで初期化成功。起動時ADCはX約208.5mV、Y/Z約142mVで公称値から大きく外れたため、配線・電源確認待ちです。Wi-Fiも接続待ちで、連続波形と参考震度の表示はまだ確認できていません。

### LSM6DSV16XTRへ復帰（2026-10-30）

`sensor-config.h` の既定を `MK_SENSOR_LSM6DSV16XTR` に変更。Wi-Fiはユーザー指定の新設定へ非公開.env/config.h内のみ更新しました。認証情報の値はこの文書へ記載しません。新しいビルド時刻で設定ヘッダーを再生成し、LSM選択で1,103,928 bytes（84%）、静的RAM 50,112 bytes（15%）のビルド成功。自鯖の認証付きsessionがLSM6DSV16XTR・±2g・120Hzを返すことを確認済みです。この時点ではCOM6の実機は配線完了待ちで、書き込み・新Wi-Fi接続・センサー検出は未確認です。

配線はモジュールのVCC/3V3→ESP32 3V3、GND→GND、SDA→GPIO32、SCL→GPIO33。VDDとVDD_IOが分かれている基板は基板仕様を確認してください。I2CではCSをVDD_IOのHighへ、SA0はGND（0x6A）またはVDD_IO（0x6B）へ固定します。既に基板上で設定されている場合は追加配線不要です。OLEDは引き続きSDA21/SCL22です。

実機確認（2026-10-30）: COM6のESP32-D0WD-V3へLSM6DSV16XTR・新Wi-Fi設定版を書き込み、フラッシュ検証成功。センサー接続後に初期化成功、OLED 0x3C検出、新SSID接続とHTTPS認証成功。公開latest APIで120Hz・1バッチ120点、60秒窓・ready=true・clipped=false・gap=falseを確認しました。起動直後にHTTP -11が1回発生して6バッチを破棄しましたが、その後の監視ではAccepted 47→58→69、queued=0、dropped=6で増加なし、sensor gaps=0。未校正の参考値であり、試験中の振動を地震と判断する用途には使いません。OLED実表示の確認はユーザー回答待ちです。
