param(
    [switch]$Desktop
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot

if ($Desktop) {
    Write-Host "Starting MoneyPrinterProMaxPlus Desktop (Tauri v2 + Vite + Sidecar)..."
    pnpm --dir studio/web exec tauri dev --config ../src-tauri/tauri.conf.json
    exit $LASTEXITCODE
}

Write-Host "Starting MoneyPrinterProMaxPlus Sidecar (127.0.0.1:23262) and Web UI (127.0.0.1:23261)..."
$backendProc = Start-Process -FilePath "uv" `
    -ArgumentList @("run", "--python", "3.12", "python", "studio/backend/server.py", "--host", "127.0.0.1", "--port", "23262") `
    -PassThru -NoNewWindow

try {
    pnpm --dir studio/web dev
} finally {
    if ($backendProc -and -not $backendProc.HasExited) {
        Stop-Process -Id $backendProc.Id -Force -ErrorAction SilentlyContinue
    }
}
