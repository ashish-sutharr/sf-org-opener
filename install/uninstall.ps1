<#
.SYNOPSIS
  Removes the SF Org Opener native messaging host registration (current user).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\uninstall.ps1
#>
$ErrorActionPreference = 'Stop'
$HostName = 'com.sf.orgopener'
$HostDir = Join-Path $PSScriptRoot '..\host'

foreach ($key in @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName")) {
  if (Test-Path $key) {
    Remove-Item -Path $key -Recurse -Force
    Write-Host "Removed $key"
  }
}

foreach ($file in @("$HostName.json", 'host.bat')) {
  $path = Join-Path $HostDir $file
  if (Test-Path $path) {
    Remove-Item -Path $path -Force
    Write-Host "Deleted $path"
  }
}

Write-Host 'SF Org Opener native host uninstalled. Remove the extension itself from chrome://extensions.' -ForegroundColor Green
