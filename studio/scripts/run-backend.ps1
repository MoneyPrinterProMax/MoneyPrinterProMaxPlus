[CmdletBinding()]
param(
    [string]$HostAddress = "",
    [int]$Port = 0,
    [string]$MediaToolsDirectory = "",
    [string]$EnvFile = "",
    [switch]$Local,
    [switch]$AllowUnauthenticated
)

$ErrorActionPreference = "Stop"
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

$serverArgs = @(
    "run", "--python", "3.12",
    "python", "studio/backend/server.py",
    "--host", $resolvedHost,
    "--port", "$resolvedPort"
)
if (-not $Local) {
    $env:STUDIO_REMOTE_MODE = "1"
    $serverArgs += "--remote"
} else {
    Remove-Item Env:STUDIO_REMOTE_MODE -ErrorAction SilentlyContinue
}
if ($AllowUnauthenticated) {
    $serverArgs += "--allow-unauthenticated"
}

Push-Location $RepoRoot
try {
    Write-Host "Starting MoneyPrinterProMaxPlus backend on ${resolvedHost}:${resolvedPort}..."
    & uv @serverArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
