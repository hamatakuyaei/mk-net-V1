param([Parameter(Mandatory=$true)][string]$NodePath)
$ErrorActionPreference='Stop'
$mkRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location -LiteralPath $mkRoot
$mkStatePath=Join-Path $mkRoot 'data/supervisor-state.json'
$mkLogPath=Join-Path $mkRoot 'data/startup.log'
New-Item -ItemType Directory -Path (Join-Path $mkRoot 'data') -Force | Out-Null
$mkSha=[Security.Cryptography.SHA256]::Create()
$mkTag=([BitConverter]::ToString($mkSha.ComputeHash([Text.Encoding]::UTF8.GetBytes($mkRoot)))).Replace('-','').Substring(0,16)
$mkSha.Dispose()
$mkMutex=New-Object Threading.Mutex($false,('Local\MKNET-'+$mkTag))
try { $mkOwns=$mkMutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mkOwns=$true }
if(-not $mkOwns){$mkMutex.Dispose();exit 0}
function Get-MkIdentity($process){
  return [pscustomobject]@{pid=[int]$process.ProcessId;createdTicks=[string]$process.CreationDate.ToUniversalTime().Ticks}
}
function Find-MkProcess($identity){
  if(-not $identity){return $null}
  $mkFound=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$identity.pid) -ErrorAction SilentlyContinue
  if($identity.createdTicks){$mkExpected=[long]$identity.createdTicks}
  elseif($identity.created){$mkExpected=([datetime]$identity.created).ToUniversalTime().Ticks}
  else{return $null}
  if($mkFound -and $mkFound.CreationDate.ToUniversalTime().Ticks -eq $mkExpected){return $mkFound}
  return $null
}
function Stop-MkOwned($identity){
  $mkFound=Find-MkProcess $identity
  if($mkFound){Stop-Process -Id $mkFound.ProcessId -ErrorAction SilentlyContinue}
}
function Write-MkLog([string]$message){Add-Content -LiteralPath $mkLogPath -Encoding UTF8 -Value ((Get-Date -Format o)+' '+$message)}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MkNetPower {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern uint SetThreadExecutionState(uint flags);
}
'@
try{
  Write-MkLog 'Windows watchdog started.'
  $mkPowerChecked=$false
  while($true){
    # Request system availability only; the screen can still turn off.
    $mkPowerResult=[MkNetPower]::SetThreadExecutionState([uint32]2147483649)
    if(-not $mkPowerChecked){Write-MkLog ('System-awake request accepted: '+($mkPowerResult -ne 0));$mkPowerChecked=$true}
    try{
      $mkState=$null
      if(Test-Path -LiteralPath $mkStatePath){try{$mkState=Get-Content -LiteralPath $mkStatePath -Raw -Encoding UTF8 | ConvertFrom-Json}catch{Write-MkLog 'State unreadable; looking for existing workspace supervisor.'}}
      if(-not $mkState){
        $mkRunPath=Join-Path $mkRoot 'scripts/run.js'
        $mkExisting=Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {$_.CommandLine -and $_.CommandLine.Contains($mkRunPath)} | Select-Object -First 1
        if($mkExisting){$mkState=[pscustomobject]@{supervisor=(Get-MkIdentity $mkExisting);children=@()}}
      }
      $mkSupervisor=Find-MkProcess $mkState.supervisor
      if(-not $mkSupervisor){
        # Reap only children whose PID and creation time were recorded by this watchdog.
        foreach($mkChild in @($mkState.children)){Stop-MkOwned $mkChild}
        $mkStarted=Start-Process -FilePath $NodePath -ArgumentList @('--env-file="'+(Join-Path $mkRoot '.env')+'"','"'+(Join-Path $mkRoot 'scripts/run.js')+'"') -WorkingDirectory $mkRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $mkRoot 'data/selfhost-supervisor.log') -RedirectStandardError (Join-Path $mkRoot 'data/selfhost-supervisor.err.log')
        $mkSupervisor=Get-CimInstance Win32_Process -Filter ('ProcessId='+$mkStarted.Id)
        $mkState=[pscustomobject]@{supervisor=(Get-MkIdentity $mkSupervisor);children=@()}
        $mkState | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $mkStatePath -Encoding UTF8
        Set-Content -LiteralPath (Join-Path $mkRoot 'data/selfhost-supervisor.pid') -Value $mkStarted.Id
        Write-MkLog ('Node supervisor started: '+$mkStarted.Id)
      }
      $mkChildren=@(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$mkSupervisor.ProcessId) | Where-Object {$_.Name -in @('node.exe','cloudflared.exe')})
      $mkState.children=@($mkChildren | ForEach-Object {Get-MkIdentity $_})
      $mkState | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $mkStatePath -Encoding UTF8
    }catch{Write-MkLog ('Watchdog retry: '+$_.Exception.GetType().Name)}
    Start-Sleep -Seconds 15
  }
}finally{
  [void][MkNetPower]::SetThreadExecutionState([uint32]2147483648)
  $mkMutex.ReleaseMutex();$mkMutex.Dispose()
}
