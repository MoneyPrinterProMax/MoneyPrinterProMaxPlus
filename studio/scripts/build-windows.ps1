[CmdletBinding()]
param(
    [string]$MediaToolsDirectory = "",
    [string]$OutputRoot = "",
    [switch]$Installer,
    [switch]$SkipArchive,
    [switch]$ThinClient,
    [string]$BackendOrigin = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Invoke-BuildCommand {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Program exited with code $LASTEXITCODE"
    }
}

if ($env:OS -ne "Windows_NT") {
    throw "Run this script on Windows."
}

$null = $ThinClient
if ($MediaToolsDirectory) {
    Write-Host "Note: Thin-Client builds do not bundle FFmpeg; ignoring -MediaToolsDirectory."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$BuildDir = Join-Path $RepoRoot "storage\studio-desktop\windows-x64"
if (-not $OutputRoot) {
    $OutputRoot = Join-Path $RepoRoot "build-output"
}
$OutputRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputRoot)

if ($Installer) {
    $ExistingNsisDir = Join-Path $OutputRoot "release\bundle\nsis"
    if (Test-Path -LiteralPath $ExistingNsisDir -PathType Container) {
        Get-ChildItem -LiteralPath $ExistingNsisDir -Filter "*-setup.exe" -File | ForEach-Object {
            try {
                Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop
            } catch {
                throw "Target installer '$($_.FullName)' is currently open or locked by another process. Close the installer window before running build-windows.ps1 -Installer."
            }
        }
    }
}

$NormalizedBackendOrigin = "https://mppmp.pegacorn.dev"
if ($BackendOrigin) {
    $NormalizedBackendOrigin = $BackendOrigin.Trim().TrimEnd("/")
    if ($NormalizedBackendOrigin -notmatch '^https?://[A-Za-z0-9.\-:\[\]]+$') {
        throw "Invalid BackendOrigin '$BackendOrigin'. Expected http(s)://host[:port]."
    }
}

$tauriCmd = Join-Path $RepoRoot "studio\web\node_modules\.bin\tauri.cmd"
if (-not (Test-Path -LiteralPath $tauriCmd -PathType Leaf)) {
    throw "Missing Tauri CLI at $tauriCmd. Run 'pnpm --dir studio/web install' first."
}

$extraOrigins = "https://*.ts.net https://*.pegacorn.dev wss://*.pegacorn.dev https://*.r2.cloudflarestorage.com https://*.r2.dev"
if ($NormalizedBackendOrigin) {
    $wsOrigin = $NormalizedBackendOrigin -replace '^https://', 'wss://' -replace '^http://', 'ws://'
    $extraOrigins = "$extraOrigins $NormalizedBackendOrigin $wsOrigin"
}
$thinCsp = "default-src 'self' blob: http://127.0.0.1:* http://localhost:* asset: http://asset.localhost https://asset.localhost; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:* http://localhost:* https://i.ytimg.com https://*.ytimg.com asset: http://asset.localhost https://asset.localhost $extraOrigins; media-src 'self' data: blob: http://127.0.0.1:* http://localhost:* asset: http://asset.localhost https://asset.localhost $extraOrigins; connect-src 'self' http://127.0.0.1:* http://localhost:* ipc: http://ipc.localhost $extraOrigins"

New-Item -ItemType Directory -Force $BuildDir, $OutputRoot | Out-Null
$overlayPath = Join-Path $BuildDir "tauri-thin.json"
$overlayObj = @{
    app = @{
        security = @{
            csp = $thinCsp
        }
    }
    bundle = @{
        active = $true
        targets = @("nsis")
    }
}
$overlayJson = $overlayObj | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($overlayPath, $overlayJson, [System.Text.UTF8Encoding]::new($false))

$defaultTarget = Join-Path $RepoRoot "build-output"
if ($OutputRoot -ne $defaultTarget) {
    $env:CARGO_TARGET_DIR = $OutputRoot
} else {
    Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
}

$prevApiBaseUrl = $env:VITE_STUDIO_API_BASE_URL
$env:VITE_STUDIO_API_BASE_URL = $NormalizedBackendOrigin

$target = "x86_64-pc-windows-msvc"
Push-Location (Join-Path $RepoRoot "studio\src-tauri")
try {
    if ($Installer) {
        Write-Host "Building MPPMP thin-client NSIS installer via Tauri v2..."
        Invoke-BuildCommand $tauriCmd @("build", "--config", $overlayPath)
        $nsisDir = Join-Path $OutputRoot "release\bundle\nsis"
        $installers = Get-ChildItem -LiteralPath $nsisDir -Filter "*.exe" -File -ErrorAction SilentlyContinue
        if (-not $installers) {
            throw "No thin-client NSIS installer .exe produced under $nsisDir"
        }
        foreach ($inst in $installers) {
            $mb = [math]::Round($inst.Length / 1MB, 1)
            Write-Output "THIN_INSTALLER=$($inst.FullName) (${mb} MB)"
        }
        return
    }

    Write-Host "Building MPPMP thin-client portable desktop binary..."
    Invoke-BuildCommand $tauriCmd @("build", "--no-bundle", "--target", $target, "--config", $overlayPath)
    $packageName = "MPPMP-thin-windows-x64-" + (Get-Date -Format "yyyyMMdd-HHmmssfff")
    $staging = Join-Path $OutputRoot (".building-" + $packageName)
    $bundle = Join-Path $staging "MPPMP-thin"
    New-Item -ItemType Directory -Force $bundle | Out-Null

    $exeRoot = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { $defaultTarget }
    $exe = Join-Path $exeRoot "$target\release\MPPMP.exe"
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
        $exe = Join-Path $exeRoot "$target\release\moneyprinterpromaxplus.exe"
    }
    Copy-Item -LiteralPath $exe -Destination (Join-Path $bundle "MPPMP.exe") -Force
    if (-not $SkipArchive) {
        Invoke-BuildCommand "tar.exe" @("-a", "-cf", (Join-Path $staging "MPPMP-thin-windows-x64.zip"), "-C", $staging, "MPPMP-thin")
    }
    Rename-Item -LiteralPath $staging -NewName $packageName
    Write-Output "THIN_APP=$OutputRoot\$packageName\MPPMP-thin\MPPMP.exe"
} finally {
    if ($null -eq $prevApiBaseUrl) {
        Remove-Item Env:VITE_STUDIO_API_BASE_URL -ErrorAction SilentlyContinue
    } else {
        $env:VITE_STUDIO_API_BASE_URL = $prevApiBaseUrl
    }
    Pop-Location
}
