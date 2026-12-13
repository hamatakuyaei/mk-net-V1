param([switch]$Upload,[string]$Port='COM3')
$ErrorActionPreference='Stop'
$arduinoCliCandidates=@(
  'C:/Program Files/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe',
  "$env:LOCALAPPDATA/Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
)
$arduinoCli=$arduinoCliCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
$arduinoLegacy='C:/Program Files (x86)/Arduino/arduino_debug.exe'

# The ESP32 Windows linker needs an ASCII build path.
$firmwareBuildPath=Join-Path $env:TEMP 'mk-net-wifi-build'
New-Item -ItemType Directory -Path $firmwareBuildPath -Force | Out-Null
$sketchDir=Join-Path $PSScriptRoot 'mk-net'
$sketchFile=Join-Path $sketchDir 'mk-net.ino'

if($arduinoCli){
  $libArgs=@()
  $vendorDir=Join-Path $PSScriptRoot 'vendor'
  if(Test-Path -LiteralPath $vendorDir){$libArgs=@('--libraries',$vendorDir)}
  & $arduinoCli compile --fqbn esp32:esp32:esp32 @libArgs --build-path $firmwareBuildPath --jobs 4 $sketchDir
  if($LASTEXITCODE -ne 0){throw 'Firmware compilation failed'}
  if($Upload){
    & $arduinoCli upload --fqbn esp32:esp32:esp32 --port $Port --input-dir $firmwareBuildPath $sketchDir
    if($LASTEXITCODE -ne 0){throw 'ESP32 upload failed; check COM port and BOOT/EN state'}
  }
}elseif(Test-Path -LiteralPath $arduinoLegacy){
  if($Upload){
    & $arduinoLegacy --upload --board esp32:esp32:esp32 --port $Port --pref "build.path=$firmwareBuildPath" $sketchFile
    if($LASTEXITCODE -ne 0){throw 'ESP32 build/upload failed; check COM port and BOOT/EN state'}
  }else{
    & $arduinoLegacy --verify --board esp32:esp32:esp32 --pref "build.path=$firmwareBuildPath" $sketchFile
    if($LASTEXITCODE -ne 0){throw 'Firmware compilation failed'}
  }
}else{
  throw 'Arduino CLI / Arduino IDE not found.'
}
