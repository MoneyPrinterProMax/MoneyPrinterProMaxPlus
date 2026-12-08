[CmdletBinding()]
param(
    [string]$MediaToolsDirectory = "",
    [string]$OutputRoot = "",
    [switch]$Installer,
    [switch]$SkipArchive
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

function Copy-Tree {
    param([string]$Source, [string]$Destination, [string[]]$Exclude = @())
    & robocopy.exe $Source $Destination /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NP /XF "*.pyc" /XD __pycache__ @Exclude
    $rc = $LASTEXITCODE
    $global:LASTEXITCODE = 0
    if ($rc -ge 8) {
        throw "Robocopy failed for $Source with code $rc"
    }
}

if ($env:OS -ne "Windows_NT") {
    throw "Run this script on Windows."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$BuildDir = Join-Path $RepoRoot "storage\studio-desktop\windows-x64"
if (-not $OutputRoot) {
    $OutputRoot = Join-Path $RepoRoot "build-output"
}
$OutputRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputRoot)

if (-not $MediaToolsDirectory) {
    $ffCmd = Get-Command "ffmpeg.exe" -ErrorAction SilentlyContinue
    if (-not $ffCmd) {
        throw "Missing ffmpeg.exe on PATH. Pass -MediaToolsDirectory <dir>."
    }
    $MediaToolsDirectory = Split-Path -Parent $ffCmd.Source
}
$Media = (Resolve-Path -LiteralPath $MediaToolsDirectory).Path
foreach ($file in "ffmpeg.exe", "ffprobe.exe") {
    if (-not (Test-Path -LiteralPath (Join-Path $Media $file) -PathType Leaf)) {
        throw "Missing $file in $Media"
    }
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) {
    throw "Visual Studio Installer vswhere.exe not found."
}
$crt = & $vswhere -all -products "*" -find "VC\Redist\MSVC\**\x64\Microsoft.VC*.CRT\msvcp140.dll" |
    Where-Object { $_ -notmatch "\\onecore\\" } | Select-Object -First 1
if (-not $crt) {
    throw "Visual Studio x64 redistributable runtime (msvcp140.dll) was not found."
}
$crtDirectory = Split-Path -Parent $crt

Push-Location $RepoRoot
try {
    New-Item -ItemType Directory -Force $BuildDir | Out-Null
    $env:UV_NO_REGISTRY = "1"
    $env:UV_PROJECT_ENVIRONMENT = Join-Path $BuildDir "build-venv"

    $pythonRequest = "3.12-windows-x86_64"
    $basePython = & uv python find --managed-python $pythonRequest 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $basePython) {
        $global:LASTEXITCODE = 0
        Invoke-BuildCommand "uv" @("python", "install", $pythonRequest, "--no-bin")
        $basePython = & uv python find --managed-python $pythonRequest
        if ($LASTEXITCODE -ne 0 -or -not $basePython) {
            throw "Could not find managed Python 3.12 runtime."
        }
    }
    $global:LASTEXITCODE = 0

    Write-Host "Syncing isolated Python 3.12 production environment..."
    Invoke-BuildCommand "uv" @("sync", "--frozen", "--no-dev", "--no-editable", "--reinstall-package", "mpt", "--python", $basePython)

    $StageDir = Join-Path $BuildDir "stage"
    if (Test-Path -LiteralPath $StageDir) {
        Remove-Item -LiteralPath $StageDir -Recurse -Force
    }
    $stagePython = Join-Path $StageDir "python"
    $stageBackend = Join-Path $StageDir "studio\backend"
    $stageTools = Join-Path $stageBackend "tools"
    $stageCrt = Join-Path $StageDir "crt"
    New-Item -ItemType Directory -Force $stagePython, $stageTools, $stageCrt | Out-Null

    $venvPython = Join-Path $env:UV_PROJECT_ENVIRONMENT "Scripts\python.exe"
    $runtime = & $venvPython -I -c "import sys; print(sys.base_prefix)"
    $packages = & $venvPython -I -c "import sysconfig; print(sysconfig.get_path('purelib'))"
    if ($LASTEXITCODE -ne 0 -or -not $runtime -or -not $packages) {
        throw "Could not resolve staged Python base_prefix or purelib."
    }

    Write-Host "Staging Python 3.12 runtime and locked dependencies..."
    Copy-Tree $runtime $stagePython @((Join-Path $runtime "Lib\site-packages"))
    $siteDest = Join-Path $stagePython "Lib\site-packages"
    Copy-Tree $packages $siteDest
    Get-ChildItem $siteDest -Directory -Filter "mpt-*.dist-info" | ForEach-Object {
        $metadata = Join-Path $_.FullName "direct_url.json"
        if (Test-Path -LiteralPath $metadata) {
            Remove-Item -LiteralPath $metadata -Force
        }
    }

    Write-Host "Staging Studio sidecar, FFmpeg tools, and MSVC CRT DLLs..."
    Copy-Tree (Join-Path $RepoRoot "studio\backend") $stageBackend @((Join-Path $RepoRoot "studio\backend\tests"))
    foreach ($file in "ffmpeg.exe", "ffprobe.exe") {
        Copy-Item -LiteralPath (Join-Path $Media $file) -Destination $stageTools -Force
    }
    Copy-Item (Join-Path $crtDirectory "*.dll") -Destination $stagePython -Force
    Copy-Item (Join-Path $crtDirectory "*.dll") -Destination $stageCrt -Force

    Write-Host "Smoke-testing staged Python sidecar imports..."
    $smokeHome = Join-Path $BuildDir "smoke-home"
    New-Item -ItemType Directory -Force $smokeHome | Out-Null
    $prevMptHome = $env:MPT_HOME
    $env:MPT_HOME = $smokeHome
    try {
        $probeCmd = "import sys; sys.path.insert(0, sys.argv[1]); import app.asgi, app.paths, studio.backend.server; assert app.paths.config_template().is_file(); print('STAGE_PYTHON_OK')"
        & (Join-Path $stagePython "python.exe") -I -B -u -X utf8 -c $probeCmd $StageDir
        if ($LASTEXITCODE -ne 0) {
            throw "Staged Python import smoke test failed with code $LASTEXITCODE"
        }
    } finally {
        if ($null -eq $prevMptHome) { Remove-Item Env:MPT_HOME -ErrorAction SilentlyContinue } else { $env:MPT_HOME = $prevMptHome }
        Remove-Item -LiteralPath $smokeHome -Recurse -Force -ErrorAction SilentlyContinue
    }

    if ($Installer) {
        New-Item -ItemType Directory -Force $OutputRoot | Out-Null
        $defaultTarget = Join-Path $RepoRoot "build-output"
        if ($OutputRoot -ne $defaultTarget) {
            $env:CARGO_TARGET_DIR = $OutputRoot
        } else {
            Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
        }

        $overlayPath = Join-Path $BuildDir "tauri-bundle.json"
        $overlayObj = @{
            bundle = @{
                active = $true
                targets = @("nsis")
                resources = @{
                    (($stagePython -replace "\\", "/")) = "python"
                    (($stageBackend -replace "\\", "/")) = "studio/backend"
                    ((($stageCrt -replace "\\", "/") + "/*.dll")) = "./"
                }
            }
        }
        $overlayJson = $overlayObj | ConvertTo-Json -Depth 6
        [System.IO.File]::WriteAllText($overlayPath, $overlayJson, [System.Text.UTF8Encoding]::new($false))

        $tauriCmd = Join-Path $RepoRoot "studio\web\node_modules\.bin\tauri.cmd"
        if (-not (Test-Path -LiteralPath $tauriCmd -PathType Leaf)) {
            throw "Missing Tauri CLI at $tauriCmd. Run 'pnpm --dir studio/web install' first."
        }

        Write-Host "Building self-contained NSIS installer via Tauri v2..."
        Push-Location (Join-Path $RepoRoot "studio\src-tauri")
        try {
            Invoke-BuildCommand $tauriCmd @("build", "--config", $overlayPath)
        } finally {
            Pop-Location
        }

        $nsisDir = Join-Path $OutputRoot "release\bundle\nsis"
        $installers = Get-ChildItem -LiteralPath $nsisDir -Filter "*.exe" -File -ErrorAction SilentlyContinue
        if (-not $installers) {
            throw "No NSIS installer .exe produced under $nsisDir"
        }
        foreach ($inst in $installers) {
            $mb = [math]::Round($inst.Length / 1MB, 1)
            Write-Output "INSTALLER=$($inst.FullName) (${mb} MB)"
        }
        return
    }

    $env:CARGO_TARGET_DIR = Join-Path $BuildDir "target"
    Write-Host "Building studio/web production bundle..."
    Invoke-BuildCommand "pnpm" @("--dir", "studio/web", "build")

    Write-Host "Building MoneyPrinterProMaxPlus Tauri desktop binary..."
    $target = "x86_64-pc-windows-msvc"
    Invoke-BuildCommand "cargo" @("build", "--locked", "--release", "--target", $target, "--manifest-path", "studio/src-tauri/Cargo.toml")

    $packageName = "MoneyPrinterProMaxPlus-windows-x64-" + (Get-Date -Format "yyyyMMdd-HHmmssfff")
    New-Item -ItemType Directory -Force $OutputRoot | Out-Null
    $staging = Join-Path $OutputRoot (".building-" + $packageName)
    $bundle = Join-Path $staging "MoneyPrinterProMaxPlus"
    New-Item -ItemType Directory -Force $bundle | Out-Null

    Copy-Tree $stagePython (Join-Path $bundle "python")
    Copy-Tree $stageBackend (Join-Path $bundle "studio\backend")
    Copy-Item (Join-Path $stageCrt "*.dll") -Destination $bundle -Force
    $exe = Join-Path $env:CARGO_TARGET_DIR "$target\release\moneyprinterpromaxplus.exe"
    Copy-Item -LiteralPath $exe -Destination (Join-Path $bundle "MoneyPrinterProMaxPlus.exe") -Force

    if (-not $SkipArchive) {
        Invoke-BuildCommand "tar.exe" @("-a", "-cf", (Join-Path $staging "MoneyPrinterProMaxPlus-windows-x64.zip"), "-C", $staging, "MoneyPrinterProMaxPlus")
    }
    Rename-Item -LiteralPath $staging -NewName $packageName
    Write-Output "APP=$OutputRoot\$packageName\MoneyPrinterProMaxPlus\MoneyPrinterProMaxPlus.exe"
} finally {
    Pop-Location
}
