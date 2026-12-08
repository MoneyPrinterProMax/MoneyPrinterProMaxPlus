param(
    [string]$MediaToolsDirectory = "",
    [string]$OutputRoot = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot

$DistRoot = if ($OutputRoot) {
    $OutputRoot
} else {
    Join-Path $RepoRoot "storage\studio-desktop\windows-x64\dist"
}

Write-Host "Building studio/web production bundle..."
pnpm --dir studio/web build

Write-Host "Building MoneyPrinterProMaxPlus Tauri desktop binary..."
cargo build --release --manifest-path studio/src-tauri/Cargo.toml

New-Item -ItemType Directory -Force $DistRoot | Out-Null
$BinarySrc = Join-Path $RepoRoot "studio\src-tauri\target\release\moneyprinterpromaxplus.exe"
Copy-Item $BinarySrc (Join-Path $DistRoot "MoneyPrinterProMaxPlus.exe") -Force

$ResourcesDir = Join-Path $DistRoot "resources"
New-Item -ItemType Directory -Force $ResourcesDir | Out-Null
Copy-Item (Join-Path $RepoRoot "app") (Join-Path $ResourcesDir "app") -Recurse -Force
Copy-Item (Join-Path $RepoRoot "studio\backend") (Join-Path $ResourcesDir "studio\backend") -Recurse -Force
Copy-Item (Join-Path $RepoRoot "resource") (Join-Path $ResourcesDir "resource") -Recurse -Force
Copy-Item (Join-Path $RepoRoot "config.example.toml") (Join-Path $ResourcesDir "config.example.toml") -Force

if ($MediaToolsDirectory -and (Test-Path $MediaToolsDirectory)) {
    $ToolsDst = Join-Path $ResourcesDir "studio\backend\tools"
    New-Item -ItemType Directory -Force $ToolsDst | Out-Null
    Copy-Item (Join-Path $MediaToolsDirectory "ffmpeg*.exe") $ToolsDst -Force -ErrorAction SilentlyContinue
    Copy-Item (Join-Path $MediaToolsDirectory "ffprobe*.exe") $ToolsDst -Force -ErrorAction SilentlyContinue
}

Write-Host "Staged MoneyPrinterProMaxPlus portable directory at $DistRoot"
