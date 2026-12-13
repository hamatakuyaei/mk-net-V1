param([switch]$Upload,[string]$Port='COM8')
$ErrorActionPreference='Stop'
$arduinoCli='C:/Program Files/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe'
if(-not(Test-Path -LiteralPath $arduinoCli)){throw 'Arduino CLI not found; set the Arduino IDE installation path.'}
# The ESP32 Windows linker needs an ASCII build path.
$firmwareBuildPath=Join-Path $env:TEMP 'mk-net-wifi-build'
New-Item -ItemType Directory -Path $firmwareBuildPath -Force | Out-Null
& $arduinoCli compile --fqbn esp32:esp32:esp32 --libraries (Join-Path $PSScriptRoot 'vendor') --build-path $firmwareBuildPath --jobs 4 (Join-Path $PSScriptRoot 'mk-net')
if($LASTEXITCODE -ne 0){throw 'Firmware compilation failed'}
if($Upload){
  & $arduinoCli upload --fqbn esp32:esp32:esp32 --port $Port --input-dir $firmwareBuildPath (Join-Path $PSScriptRoot 'mk-net')
  if($LASTEXITCODE -ne 0){throw 'ESP32 upload failed; check COM port and BOOT/EN state'}
}
