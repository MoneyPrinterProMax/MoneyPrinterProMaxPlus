[CmdletBinding()]
param(
    [string]$GatewayUrl = "",
    [string]$Token = "",
    [string]$WorkerId = "",
    [string]$EnvFile = "",
    [switch]$NoMuse2Api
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

if ($GatewayUrl) { $env:STUDIO_GATEWAY_URL = $GatewayUrl }
if ($Token) { $env:STUDIO_WORKER_TOKEN = $Token }
if ($WorkerId) { $env:STUDIO_WORKER_ID = $WorkerId }

if (-not $env:STUDIO_GATEWAY_URL) {
    $env:STUDIO_GATEWAY_URL = "https://mppmp.pegacorn.dev"
}
if (-not $env:STUDIO_WORKER_TOKEN) {
    throw "Thieu STUDIO_WORKER_TOKEN. Tao token Worker trong Cai dat -> Bao mat & 2FA va dat vao studio\.env hoac tham so -Token."
}

function Resolve-UvExecutable {
    $cmd = Get-Command "uv" -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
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
$workerArgs = @("run", "--python", "3.12", "python", "studio/backend/worker_agent.py")
if ($NoMuse2Api) {
    $workerArgs += "--no-muse2api"
}

Push-Location $RepoRoot
try {
    Write-Host "Starting MPPMP Worker + muse2api tunnel -> $($env:STUDIO_GATEWAY_URL) ..."
    Write-Host "Press Ctrl+C to stop."
    & $uvExe @workerArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
