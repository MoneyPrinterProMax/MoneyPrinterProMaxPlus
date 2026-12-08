[CmdletBinding()]
param(
    [string]$HostAddress = "",
    [int]$Port = 0,
    [string]$MediaToolsDirectory = "",
    [string]$EnvFile = "",
    [switch]$Local,
    [switch]$Remote,
    [switch]$AllowUnauthenticated
)

$ErrorActionPreference = "Stop"
if ($Local -and $Remote) {
    throw "Pass at most one of -Local or -Remote."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
. (Join-Path $PSScriptRoot "_env.ps1")

if (-not $EnvFile) {
    $defaultEnv = Join-Path $RepoRoot "studio\.env"
    if (Test-Path -LiteralPath $defaultEnv -PathType Leaf) {
        $EnvFile = $defaultEnv
    }
}
Import-StudioEnvFile -Path $EnvFile

$resolvedHost = if ($HostAddress) { $HostAddress } elseif ($env:STUDIO_HOST) { $env:STUDIO_HOST } else { "127.0.0.1" }
$resolvedPort = if ($Port -gt 0) { $Port } elseif ($env:STUDIO_PORT -match '^\d+$') { [int]$env:STUDIO_PORT } else { 23262 }

function Test-BackendPortListening {
    param([string]$TargetHost, [int]$TargetPort)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $ar = $client.BeginConnect($TargetHost, $TargetPort, $null, $null)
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

$probeHost = if ($resolvedHost -in @("0.0.0.0", "::", "[::]")) { "127.0.0.1" } else { $resolvedHost.Trim("[", "]") }
if (Test-BackendPortListening -TargetHost $probeHost -TargetPort $resolvedPort) {
    Write-Host "MoneyPrinterProMaxPlus backend is already running on http://${probeHost}:${resolvedPort}."
    Start-Sleep -Seconds 2
    exit 0
}

function Resolve-UvExecutable {
    $cmd = Get-Command "uv" -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    $candidates = @(
        (Join-Path $env:USERPROFILE ".local\bin\uv.exe"),
        (Join-Path $env:USERPROFILE ".cargo\bin\uv.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\uv.exe")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    throw "Missing uv. Install with: winget install astral-sh.uv"
}

$uvExe = Resolve-UvExecutable

$ffmpegCandidates = @()
if ($MediaToolsDirectory) {
    $resolvedTools = (Resolve-Path -LiteralPath $MediaToolsDirectory).Path
    if (-not (Test-Path -LiteralPath (Join-Path $resolvedTools "ffmpeg.exe") -PathType Leaf)) {
        throw "Missing ffmpeg.exe in $resolvedTools"
    }
    $ffmpegCandidates += $resolvedTools
} else {
    if ($env:MPT_HOME) {
        $ffmpegCandidates += (Join-Path $env:MPT_HOME "studio-desktop\cache\ffmpeg-btbn-win64-gpl-shared\bin")
    }
    $ffmpegCandidates += (Join-Path $RepoRoot "storage\studio-desktop\cache\ffmpeg-btbn-win64-gpl-shared\bin")
}

$ffmpegDir = ""
foreach ($dir in $ffmpegCandidates) {
    $ffmpegExe = Join-Path $dir "ffmpeg.exe"
    if (Test-Path -LiteralPath $ffmpegExe -PathType Leaf) {
        $ffmpegDir = $dir
        break
    }
}
if (-not $ffmpegDir -and -not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    $cacheRoot = Join-Path $RepoRoot "storage\studio-desktop\cache"
    $ffmpegDir = Resolve-PinnedSharedFfmpeg -CacheRoot $cacheRoot
}
if ($ffmpegDir) {
    $ffmpegExe = Join-Path $ffmpegDir "ffmpeg.exe"
    $env:PATH = "$ffmpegDir;$env:PATH"
    if (-not $env:IMAGEIO_FFMPEG_EXE) {
        $env:IMAGEIO_FFMPEG_EXE = $ffmpegExe
    }
    Write-Host "Using FFmpeg from $ffmpegDir"
}

$isLoopback = $resolvedHost -in @("127.0.0.1", "localhost", "::1", "[::1]")
$envWantsRemote = $env:STUDIO_REMOTE_MODE -in @("1", "true", "TRUE")
$useRemoteMode = if ($Local) { $false } elseif ($Remote) { $true } else { $envWantsRemote -or (-not $isLoopback) }

$serverArgs = @(
    "run", "--python", "3.12",
    "python", "studio/backend/server.py",
    "--host", $resolvedHost,
    "--port", "$resolvedPort"
)
if ($useRemoteMode) {
    $env:STUDIO_REMOTE_MODE = "1"
    $serverArgs += "--remote"
} else {
    Remove-Item Env:STUDIO_REMOTE_MODE -ErrorAction SilentlyContinue
}
if ($AllowUnauthenticated) {
    $serverArgs += "--allow-unauthenticated"
}

$modeLabel = if ($useRemoteMode) { "remote" } else { "local" }
$authLabel = if (-not $AllowUnauthenticated -and $env:STUDIO_SESSION_TOKEN) {
    "token"
} elseif ($AllowUnauthenticated) {
    "unauthenticated"
} else {
    "loopback"
}

Push-Location $RepoRoot
try {
    Write-Host "Starting MoneyPrinterProMaxPlus backend on http://${resolvedHost}:${resolvedPort} ($modeLabel, auth=$authLabel)..."
    Write-Host "Press Ctrl+C to stop."
    & $uvExe @serverArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
