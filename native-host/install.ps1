param(
  [Parameter(Mandatory = $false)]
  [string]$ExtensionId = ""
)

$ErrorActionPreference = "Stop"
$HostName = "com.open_download_manager.host"
$HostDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PyScript = Join-Path $HostDir "odm_host.py"
$Launcher = Join-Path $HostDir "odm_host.bat"
$ManifestChrome = Join-Path $HostDir "$HostName.chrome.json"
$ManifestFirefox = Join-Path $HostDir "$HostName.firefox.json"

$Python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $Python) {
  throw "Python 3 was not found on PATH. Install Python 3.10+ and re-run install.ps1."
}

# Write thin launcher for Chrome/Edge/Brave/Vivaldi/Opera/Firefox
@"
@echo off
"$Python" -u "$PyScript"
"@ | Set-Content -LiteralPath $Launcher -Encoding ASCII

if (-not $ExtensionId) {
  $ExtensionId = Read-Host "Enter your Chrome Extension ID from chrome://extensions (leave blank to allow later)"
}
$ExtensionId = $ExtensionId.Trim()

$Origins = @()
if ($ExtensionId) {
  $Origins += "chrome-extension://$ExtensionId/"
} else {
  Write-Warning "No Chrome Extension ID provided yet. Re-run with: .\install.ps1 -ExtensionId <YOUR_ID>"
}

$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)

if ($Origins.Count -gt 0) {
  if ($ExtensionId -notmatch '^[a-p]{32}$') {
    throw "Invalid Chrome Extension ID '$ExtensionId'. Copy the 32-letter ID from chrome://extensions."
  }
  $chromeJson = @{
    name = $HostName
    description = "Open Download Manager local stream engine (yt-dlp + ffmpeg)"
    path = $Launcher
    type = "stdio"
    allowed_origins = $Origins
  } | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($ManifestChrome, $chromeJson, $Utf8NoBom)

  $ChromiumKeys = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Vivaldi\NativeMessagingHosts\$HostName"
  )
  foreach ($key in $ChromiumKeys) {
    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name "(default)" -Value $ManifestChrome
  }
  Write-Output "Registered Chromium Native Messaging host for extension ID: $ExtensionId"
}

$ffJson = @{
  name = $HostName
  description = "Open Download Manager local stream engine (yt-dlp + ffmpeg)"
  path = $Launcher
  type = "stdio"
  allowed_extensions = @("open-download-manager@local.extension")
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ManifestFirefox, $ffJson, $Utf8NoBom)

$FfKey = "HKCU:\Software\Mozilla\NativeMessagingHosts\$HostName"
New-Item -Path $FfKey -Force | Out-Null
Set-ItemProperty -Path $FfKey -Name "(default)" -Value $ManifestFirefox
Write-Output "Registered Firefox Native Messaging host."
Write-Output "Done! Reload Open Download Manager in your browser to use the local stream engine."
