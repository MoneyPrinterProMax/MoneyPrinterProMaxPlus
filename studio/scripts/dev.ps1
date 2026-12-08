param(
    [switch]$Desktop
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot

function Test-TcpPortOpen {
    param([string]$HostName, [int]$Port)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $ar = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $ar.AsyncWaitHandle.WaitOne(150, $false)) {
            return $false
        }
        $client.EndConnect($ar)
        return $true
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

$backendProc = $null
if (-not (Test-TcpPortOpen -HostName "127.0.0.1" -Port 23262)) {
    Write-Host "Starting MoneyPrinterProMaxPlus Backend (127.0.0.1:23262)..."
    $backendProc = Start-Process -FilePath "uv" `
        -ArgumentList @("run", "--python", "3.12", "python", "studio/backend/server.py", "--host", "127.0.0.1", "--port", "23262") `
        -PassThru -NoNewWindow
} else {
    Write-Host "Reusing active MoneyPrinterProMaxPlus Backend on 127.0.0.1:23262"
}

try {
    if ($Desktop) {
        Write-Host "Starting MoneyPrinterProMaxPlus Thin-Client Desktop (Tauri v2 + Vite)..."
        $tauriCmd = Join-Path $RepoRoot "studio\web\node_modules\.bin\tauri.cmd"
        if (-not (Test-Path -LiteralPath $tauriCmd -PathType Leaf)) {
            throw "Missing Tauri CLI at $tauriCmd. Run 'pnpm --dir studio/web install' first."
        }
        Push-Location (Join-Path $RepoRoot "studio\src-tauri")
        try {
            & $tauriCmd dev
            exit $LASTEXITCODE
        } finally {
            Pop-Location
        }
    }

    Write-Host "Starting Web UI (127.0.0.1:23261)..."
    pnpm --dir studio/web dev
} finally {
    if ($backendProc -and -not $backendProc.HasExited) {
        Stop-Process -Id $backendProc.Id -Force -ErrorAction SilentlyContinue
    }
}
