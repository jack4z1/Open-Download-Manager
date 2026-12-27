$ErrorActionPreference = "SilentlyContinue"
$HostName = "com.open_download_manager.host"
$HostDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$Keys = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Vivaldi\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Mozilla\NativeMessagingHosts\$HostName"
)
foreach ($key in $Keys) {
  if (Test-Path $key) {
    Remove-Item -Path $key -Recurse -Force
  }
}

foreach ($f in @("odm_host.bat", "$HostName.chrome.json", "$HostName.firefox.json")) {
  $p = Join-Path $HostDir $f
  if (Test-Path $p) { Remove-Item -LiteralPath $p -Force }
}

Write-Output "Removed Open Download Manager Native Messaging host registrations."
