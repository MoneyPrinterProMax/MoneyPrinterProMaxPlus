[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$MediaToolsDirectory,
    [string]$OutputRoot = "",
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
    if ($LASTEXITCODE -ge 8) {
        throw "Robocopy failed for $Source with code $LASTEXITCODE"
    }
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$BuildDir = Join-Path $RepoRoot "storage\studio-desktop\windows-x64"
if (-not $OutputRoot) {
    $OutputRoot = Join-Path $RepoRoot "build-output"
}
$OutputRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputRoot)
$Media = (Resolve-Path -LiteralPath $MediaToolsDirectory).Path
foreach ($file in "ffmpeg.exe", "ffprobe.exe") {
    if (-not (Test-Path -LiteralPath (Join-Path $Media $file) -PathType Leaf)) {
        throw "Missing $file in $Media"
    }
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
$crt = & $vswhere -latest -products "*" -find "VC\Redist\MSVC\**\x64\Microsoft.VC143.CRT\msvcp140.dll" |
    Where-Object { $_ -notmatch "\\onecore\\" } | Select-Object -First 1
if (-not $crt) {
    throw "Visual Studio x64 redistributable runtime was not found."
}
$crtDirectory = Split-Path -Parent $crt

Push-Location $RepoRoot
try {
    New-Item -ItemType Directory -Force $BuildDir | Out-Null
    $env:UV_NO_REGISTRY = "1"
    $env:UV_PROJECT_ENVIRONMENT = Join-Path $BuildDir "build-venv"
    $env:CARGO_TARGET_DIR = Join-Path $BuildDir "target"

    $pythonRequest = "3.12-windows-x86_64"
    Invoke-BuildCommand "uv" @("python", "install", $pythonRequest, "--no-bin")
    $basePython = & uv python find --managed-python $pythonRequest
    if ($LASTEXITCODE -ne 0 -or -not $basePython) {
        throw "Could not find managed Python 3.12 runtime."
    }
    Invoke-BuildCommand "uv" @("sync", "--frozen", "--no-dev", "--no-editable", "--reinstall-package", "mpt", "--python", $basePython)

    Write-Host "Building studio/web production bundle..."
    Invoke-BuildCommand "pnpm" @("--dir", "studio/web", "build")

    Write-Host "Building MoneyPrinterProMaxPlus Tauri desktop binary..."
    $target = "x86_64-pc-windows-msvc"
    Invoke-BuildCommand "cargo" @("build", "--locked", "--release", "--target", $target, "--manifest-path", "studio/src-tauri/Cargo.toml")

    $packageName = "MoneyPrinterProMaxPlus-windows-x64-" + (Get-Date -Format "yyyyMMdd-HHmmssfff")
    $staging = Join-Path $OutputRoot (".building-" + $packageName)
    $bundle = Join-Path $staging "MoneyPrinterProMaxPlus"
    $resources = Join-Path $bundle "resources"
    $pythonDest = Join-Path $resources "python"
    $toolsDest = Join-Path $resources "studio\backend\tools"
    New-Item -ItemType Directory -Force $pythonDest, $toolsDest | Out-Null

    $venvPython = Join-Path $env:UV_PROJECT_ENVIRONMENT "Scripts\python.exe"
    $runtime = & $venvPython -I -c "import sys; print(sys.base_prefix)"
    $packages = & $venvPython -I -c "import sysconfig; print(sysconfig.get_path('purelib'))"
    Copy-Tree $runtime $pythonDest @((Join-Path $runtime "Lib\site-packages"))
    Copy-Tree $packages (Join-Path $pythonDest "Lib\site-packages")

    Copy-Tree (Join-Path $RepoRoot "studio\backend") (Join-Path $resources "studio\backend") @((Join-Path $RepoRoot "studio\backend\tests"))
    Copy-Item (Join-Path $crtDirectory "*.dll") -Destination $bundle -Force
    Copy-Item (Join-Path $crtDirectory "*.dll") -Destination $pythonDest -Force
    foreach ($file in "ffmpeg.exe", "ffprobe.exe") {
        Copy-Item -LiteralPath (Join-Path $Media $file) -Destination $toolsDest -Force
    }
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
