[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ModelPath,
    [string]$ServerExe = "",
    [string]$HostAddress = "127.0.0.1",
    [int]$Port = 23263,
    [string]$Language = "vi",
    [string]$DtwModel = "",
    [int]$MaxLen = 0,
    [int]$Threads = 6,
    [string]$VadModel = "",
    [switch]$DisableSplitOnWord,
    [switch]$NoFlashAttn,
    [switch]$NoGpu
)

$ErrorActionPreference = "Stop"

$resolvedModel = (Resolve-Path -LiteralPath $ModelPath).Path
if (-not (Test-Path -LiteralPath $resolvedModel -PathType Leaf)) {
    throw "Whisper GGML model file not found: $ModelPath"
}

$resolvedServer = $ServerExe
if (-not $resolvedServer) {
    $resolvedServer = $env:WHISPER_SERVER_EXE
}
if (-not $resolvedServer) {
    $cmd = Get-Command "whisper-server.exe" -ErrorAction SilentlyContinue
    if ($cmd) {
        $resolvedServer = $cmd.Source
    }
}
if (-not $resolvedServer -or -not (Test-Path -LiteralPath $resolvedServer -PathType Leaf)) {
    throw "whisper-server.exe not found. Pass -ServerExe or set WHISPER_SERVER_EXE."
}

$serverArgs = @(
    "--host", $HostAddress,
    "--port", "$Port",
    "--inference-path", "/inference",
    "-m", $resolvedModel,
    "-l", $Language,
    "-t", "$Threads"
)

if (-not $DisableSplitOnWord) {
    $serverArgs += "--split-on-word"
}
if ($DtwModel) {
    $serverArgs += @("--dtw", $DtwModel)
}
if ($MaxLen -gt 0) {
    $serverArgs += @("-ml", "$MaxLen")
}
if ($VadModel) {
    $resolvedVad = (Resolve-Path -LiteralPath $VadModel).Path
    if (-not (Test-Path -LiteralPath $resolvedVad -PathType Leaf)) {
        throw "VAD model not found: $VadModel"
    }
    $serverArgs += @("--vad", "-vm", $resolvedVad)
}
if ($NoFlashAttn) {
    $serverArgs += "--no-flash-attn"
}
if ($NoGpu) {
    $serverArgs += "--no-gpu"
}

Write-Host "Starting whisper-server on http://${HostAddress}:${Port}/inference using $resolvedModel"
& $resolvedServer @serverArgs
exit $LASTEXITCODE
