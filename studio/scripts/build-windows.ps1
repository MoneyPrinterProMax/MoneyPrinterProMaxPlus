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

$PinnedFfmpegUrl = "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/ffmpeg-N-128227-g4811625b5f-win64-gpl-shared.zip"
$PinnedFfmpegSha256 = "3b1a38912999da560d048ccd91590c7e04dc73b75e478300c1053dce8b0689a6"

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

function Resolve-PinnedSharedFfmpeg {
    param([string]$CacheRoot)

    $cacheDir = Join-Path $CacheRoot "ffmpeg-btbn-win64-gpl-shared"
    $cacheBin = Join-Path $cacheDir "bin"
    $cachedFfmpeg = Join-Path $cacheBin "ffmpeg.exe"
    $cachedFfprobe = Join-Path $cacheBin "ffprobe.exe"
    $cachedDlls = if (Test-Path -LiteralPath $cacheBin -PathType Container) {
        @(Get-ChildItem -LiteralPath $cacheBin -Filter "*.dll" -File)
    } else {
        @()
    }
    if ((Test-Path -LiteralPath $cachedFfmpeg -PathType Leaf) -and
        (Test-Path -LiteralPath $cachedFfprobe -PathType Leaf) -and
        ($cachedDlls.Count -gt 0)) {
        Write-Host "Using cached shared GPL FFmpeg toolchain from $cacheBin"
        return $cacheBin
    }

    New-Item -ItemType Directory -Force $cacheDir | Out-Null
    $zipPath = Join-Path $cacheDir "ffmpeg-shared.zip"
    if (Test-Path -LiteralPath $zipPath -PathType Leaf) {
        $existingHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($existingHash -ne $PinnedFfmpegSha256) {
            Remove-Item -LiteralPath $zipPath -Force
        }
    }
    if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) {
        Write-Host "Downloading pinned BtbN Win64 GPL Shared FFmpeg..."
        Invoke-WebRequest -Uri $PinnedFfmpegUrl -OutFile $zipPath -UseBasicParsing
    }

    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $PinnedFfmpegSha256) {
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        throw "FFmpeg archive SHA-256 mismatch: expected $PinnedFfmpegSha256, got $actualHash"
    }

    $extractDir = Join-Path $cacheDir "extract"
    $tmpBin = Join-Path $cacheDir "bin.tmp"
    foreach ($dir in $extractDir, $tmpBin) {
        if (Test-Path -LiteralPath $dir) {
            Remove-Item -LiteralPath $dir -Recurse -Force
        }
    }
    New-Item -ItemType Directory -Force $extractDir, $tmpBin | Out-Null

    try {
        Invoke-BuildCommand "tar.exe" @("-xf", $zipPath, "-C", $extractDir)
        $binDir = Get-ChildItem -LiteralPath $extractDir -Directory |
            ForEach-Object { Join-Path $_.FullName "bin" } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Container } |
            Select-Object -First 1
        if (-not $binDir) {
            throw "Extracted FFmpeg archive did not contain a bin/ directory."
        }

        Copy-Item -LiteralPath (Join-Path $binDir "ffmpeg.exe") -Destination $tmpBin -Force
        Copy-Item -LiteralPath (Join-Path $binDir "ffprobe.exe") -Destination $tmpBin -Force
        Get-ChildItem -LiteralPath $binDir -Filter "*.dll" -File | ForEach-Object {
            Copy-Item -LiteralPath $_.FullName -Destination $tmpBin -Force
        }

        $rootDir = Split-Path -Parent $binDir
        $licenseFile = Get-ChildItem -LiteralPath $rootDir -Filter "LICENSE*" -File | Select-Object -First 1
        if ($licenseFile) {
            Copy-Item -LiteralPath $licenseFile.FullName -Destination (Join-Path $tmpBin "FFmpeg-LICENSE.txt") -Force
        }

        if (Test-Path -LiteralPath $cacheBin) {
            Remove-Item -LiteralPath $cacheBin -Recurse -Force
        }
        Move-Item -LiteralPath $tmpBin -Destination $cacheBin
    } finally {
        Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $tmpBin -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    }

    return $cacheBin
}

function Copy-MediaTools {
    param([string]$SourceDir, [string]$DestinationDir)

    foreach ($file in "ffmpeg.exe", "ffprobe.exe") {
        $srcPath = Join-Path $SourceDir $file
        if (-not (Test-Path -LiteralPath $srcPath -PathType Leaf)) {
            throw "Missing $file in $SourceDir"
        }
        Copy-Item -LiteralPath $srcPath -Destination $DestinationDir -Force
    }

    Get-ChildItem -LiteralPath $SourceDir -Filter "*.dll" -File |
        Where-Object { $_.Name -notlike "ffplay*" } |
        ForEach-Object {
            Copy-Item -LiteralPath $_.FullName -Destination $DestinationDir -Force
        }

    $licenseCandidates = @()
    $namedLicense = Join-Path $SourceDir "FFmpeg-LICENSE.txt"
    if (Test-Path -LiteralPath $namedLicense -PathType Leaf) {
        $licenseCandidates += Get-Item -LiteralPath $namedLicense
    }
    $licenseCandidates += Get-ChildItem -LiteralPath $SourceDir -Filter "LICENSE*" -File -ErrorAction SilentlyContinue
    $parentDir = Split-Path -Parent $SourceDir
    if ($parentDir -and (Test-Path -LiteralPath $parentDir -PathType Container)) {
        $licenseCandidates += Get-ChildItem -LiteralPath $parentDir -Filter "LICENSE*" -File -ErrorAction SilentlyContinue
    }
    $license = $licenseCandidates | Select-Object -First 1
    if ($license) {
        Copy-Item -LiteralPath $license.FullName -Destination (Join-Path $DestinationDir "FFmpeg-LICENSE.txt") -Force
    }
}

if ($env:OS -ne "Windows_NT") {
    throw "Run this script on Windows."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$BuildDir = Join-Path $RepoRoot "storage\studio-desktop\windows-x64"
$CacheRoot = Join-Path $RepoRoot "storage\studio-desktop\cache"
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

$NormalizedBackendOrigin = ""
if ($BackendOrigin) {
    $NormalizedBackendOrigin = $BackendOrigin.Trim().TrimEnd("/")
    if ($NormalizedBackendOrigin -notmatch '^https?://[A-Za-z0-9.\-:\[\]]+$') {
        throw "Invalid BackendOrigin '$BackendOrigin'. Expected http(s)://host[:port]."
    }
}

if ($ThinClient) {
    $tauriCmd = Join-Path $RepoRoot "studio\web\node_modules\.bin\tauri.cmd"
    if (-not (Test-Path -LiteralPath $tauriCmd -PathType Leaf)) {
        throw "Missing Tauri CLI at $tauriCmd. Run 'pnpm --dir studio/web install' first."
    }

    $extraOrigins = "https://*.ts.net"
    if ($NormalizedBackendOrigin) {
        $extraOrigins = "$extraOrigins $NormalizedBackendOrigin"
    }
    $thinCsp = "default-src 'self' http://127.0.0.1:* asset: http://asset.localhost https://asset.localhost; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: asset: http://asset.localhost https://asset.localhost; media-src 'self' data: blob: http://127.0.0.1:* asset: http://asset.localhost https://asset.localhost $extraOrigins; connect-src 'self' http://127.0.0.1:* ipc: http://ipc.localhost $extraOrigins"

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

    $target = "x86_64-pc-windows-msvc"
    Push-Location (Join-Path $RepoRoot "studio\src-tauri")
    try {
        if ($Installer) {
            Write-Host "Building MoneyPrinterProMaxPlus thin-client NSIS installer via Tauri v2..."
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

        Write-Host "Building MoneyPrinterProMaxPlus thin-client portable desktop binary..."
        Invoke-BuildCommand $tauriCmd @("build", "--no-bundle", "--target", $target, "--config", $overlayPath)
        $packageName = "MoneyPrinterProMaxPlus-thin-windows-x64-" + (Get-Date -Format "yyyyMMdd-HHmmssfff")
        $staging = Join-Path $OutputRoot (".building-" + $packageName)
        $bundle = Join-Path $staging "MoneyPrinterProMaxPlus-thin"
        New-Item -ItemType Directory -Force $bundle | Out-Null

        $exeRoot = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { $defaultTarget }
        $exe = Join-Path $exeRoot "$target\release\moneyprinterpromaxplus.exe"
        Copy-Item -LiteralPath $exe -Destination (Join-Path $bundle "MoneyPrinterProMaxPlus.exe") -Force
        if (-not $SkipArchive) {
            Invoke-BuildCommand "tar.exe" @("-a", "-cf", (Join-Path $staging "MoneyPrinterProMaxPlus-thin-windows-x64.zip"), "-C", $staging, "MoneyPrinterProMaxPlus-thin")
        }
        Rename-Item -LiteralPath $staging -NewName $packageName
        Write-Output "THIN_APP=$OutputRoot\$packageName\MoneyPrinterProMaxPlus-thin\MoneyPrinterProMaxPlus.exe"
        return
    } finally {
        Pop-Location
    }
}

if ($MediaToolsDirectory) {
    $Media = (Resolve-Path -LiteralPath $MediaToolsDirectory).Path
    foreach ($file in "ffmpeg.exe", "ffprobe.exe") {
        if (-not (Test-Path -LiteralPath (Join-Path $Media $file) -PathType Leaf)) {
            throw "Missing $file in $Media"
        }
    }
} else {
    $Media = Resolve-PinnedSharedFfmpeg -CacheRoot $CacheRoot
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

    Write-Host "Pruning unused WebUI stack, duplicate FFmpeg binary, and headless stdlib extras from staged Python..."
    $pruneScript = @'
import ast
import importlib.metadata as md
import os
import pathlib
import shutil
import sys
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

repo_root = pathlib.Path(sys.argv[1]).resolve()
stage_python = pathlib.Path(sys.argv[2]).resolve()
site_dest = (stage_python / "Lib" / "site-packages").resolve()

dists = {}
for d in md.distributions(path=[str(site_dest)]):
    name = d.metadata["Name"] if d.metadata else None
    if name:
        dists[canonicalize_name(name)] = d

pkg_to_dist = {}
for name, d in dists.items():
    top_level = d.read_text("top_level.txt") or ""
    for line in top_level.splitlines():
        mod = line.strip()
        if mod:
            pkg_to_dist.setdefault(mod, set()).add(name)
    for f in d.files or []:
        parts = f.parts
        if not parts or parts[0] == ".." or parts[0].endswith((".dist-info", ".data", ".pth")):
            continue
        if len(parts) > 1:
            top = parts[0]
        elif parts[0].endswith(".py"):
            top = parts[0][:-3]
        elif parts[0].endswith(".pyd"):
            top = parts[0].split(".", 1)[0]
        else:
            continue
        pkg_to_dist.setdefault(top, set()).add(name)

code_imports = set()
scan_targets = [
    site_dest / "app",
    repo_root / "studio" / "backend",
    repo_root / "cli.py",
]
for target in scan_targets:
    if not target.exists():
        continue
    files = [target] if target.is_file() else list(target.rglob("*.py"))
    for py_file in files:
        if "tests" in py_file.relative_to(target if target.is_dir() else target.parent).parts:
            continue
        tree = ast.parse(py_file.read_text(encoding="utf-8", errors="replace"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    code_imports.add(alias.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                code_imports.add(node.module.split(".")[0])

excluded_roots = {"streamlit", "streamlit-tour"}
env = {
    "python_version": "3.12",
    "sys_platform": "win32",
    "os_name": "nt",
    "platform_system": "Windows",
    "platform_machine": "AMD64",
}

def active_reqs(dist_name, extras=()):
    d = dists.get(dist_name)
    if not d:
        return []
    out = []
    for raw in d.requires or []:
        req = Requirement(raw)
        dep_name = canonicalize_name(req.name)
        if req.marker:
            if not extras:
                if not req.marker.evaluate({**env, "extra": ""}):
                    continue
            elif not any(req.marker.evaluate({**env, "extra": ex}) for ex in ("", *extras)):
                continue
        out.append((dep_name, tuple(req.extras)))
    return out

roots = []
for dep_name, dep_extras in active_reqs("mpt"):
    if dep_name not in excluded_roots:
        roots.append((dep_name, dep_extras))
for mod in code_imports:
    for dep_name in pkg_to_dist.get(mod, ()):
        if dep_name not in excluded_roots and dep_name != "mpt":
            roots.append((dep_name, ()))

keep = {"mpt"}
visited = set()
stack = list(roots)
while stack:
    dep_name, dep_extras = stack.pop()
    if (dep_name, dep_extras) in visited or dep_name not in dists:
        continue
    visited.add((dep_name, dep_extras))
    keep.add(dep_name)
    for child_name, child_extras in active_reqs(dep_name, dep_extras):
        stack.append((child_name, child_extras))

keep_files = set()
for name in keep:
    d = dists.get(name)
    if not d:
        continue
    for f in d.files or []:
        resolved = (site_dest / f).resolve()
        if resolved.is_relative_to(site_dest):
            keep_files.add(resolved)

pruned_dists = sorted(set(dists) - keep)
for name in pruned_dists:
    d = dists[name]
    for f in d.files or []:
        resolved = (site_dest / f).resolve()
        if resolved.is_relative_to(site_dest) and resolved not in keep_files:
            if resolved.is_file() or resolved.is_symlink():
                resolved.unlink()
    dist_info = getattr(d, "_path", None)
    if dist_info is not None:
        dist_res = pathlib.Path(dist_info).resolve()
        if dist_res.is_relative_to(site_dest) and dist_res.exists():
            shutil.rmtree(dist_res, ignore_errors=True)

shutil.rmtree(site_dest / "webui", ignore_errors=True)

img_bin_dir = site_dest / "imageio_ffmpeg" / "binaries"
if img_bin_dir.is_dir():
    for exe in img_bin_dir.glob("ffmpeg*.exe"):
        exe.unlink()

for rel_dir in (
    "tcl",
    "include",
    "libs",
    "Lib/tkinter",
    "Lib/idlelib",
    "Lib/turtledemo",
    "Lib/ensurepip",
    "Lib/venv",
):
    target_dir = stage_python / rel_dir
    if target_dir.exists():
        shutil.rmtree(target_dir, ignore_errors=True)

for rel_file in (
    "Lib/turtle.py",
    "DLLs/tcl86t.dll",
    "DLLs/tk86t.dll",
    "DLLs/_tkinter.pyd",
):
    target_file = stage_python / rel_file
    if target_file.is_file():
        target_file.unlink()

for root, dirs, files in os.walk(site_dest, topdown=True):
    root_path = pathlib.Path(root)
    for dname in ("tests", "__pycache__"):
        if dname in dirs:
            shutil.rmtree(root_path / dname, ignore_errors=True)
            dirs.remove(dname)
    for fname in files:
        if fname.endswith(".pyc"):
            (root_path / fname).unlink()

for root, dirs, files in os.walk(site_dest, topdown=False):
    root_path = pathlib.Path(root)
    if root_path != site_dest and not any(root_path.iterdir()):
        root_path.rmdir()

stage_bytes = sum(f.stat().st_size for f in stage_python.rglob("*") if f.is_file())
print(f"STAGE_PRUNE_OK pruned_dists={len(pruned_dists)} stage_mb={stage_bytes / (1024 * 1024):.1f}")
'@
    Invoke-BuildCommand $venvPython @("-I", "-B", "-X", "utf8", "-c", $pruneScript, $RepoRoot, $stagePython)

    Write-Host "Staging Studio sidecar, FFmpeg tools, and MSVC CRT DLLs..."
    Copy-Tree (Join-Path $RepoRoot "studio\backend") $stageBackend @((Join-Path $RepoRoot "studio\backend\tests"))
    Copy-MediaTools -SourceDir $Media -DestinationDir $stageTools
    Copy-Item (Join-Path $crtDirectory "*.dll") -Destination $stagePython -Force
    Copy-Item (Join-Path $crtDirectory "*.dll") -Destination $stageCrt -Force

    Write-Host "Smoke-testing isolated FFmpeg tools and full staged Python module imports..."
    $smokeHome = Join-Path $BuildDir "smoke-home"
    New-Item -ItemType Directory -Force $smokeHome | Out-Null
    $prevMptHome = $env:MPT_HOME
    $prevPath = $env:PATH
    $env:MPT_HOME = $smokeHome
    $system32 = Join-Path $env:SystemRoot "System32"
    try {
        $env:PATH = $system32
        $ffmpegExe = Join-Path $stageTools "ffmpeg.exe"
        $ffprobeExe = Join-Path $stageTools "ffprobe.exe"
        $encoderOut = & $ffmpegExe -hide_banner -encoders
        if ($LASTEXITCODE -ne 0) {
            throw "Staged ffmpeg.exe failed with code $LASTEXITCODE"
        }
        $encoderText = $encoderOut -join "`n"
        foreach ($codec in "libx264", "h264_nvenc", "h264_amf", "h264_qsv", "aac", "libmp3lame") {
            if ($encoderText -notmatch [regex]::Escape($codec)) {
                throw "Staged ffmpeg.exe is missing required encoder: $codec"
            }
        }
        & $ffprobeExe -version | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Staged ffprobe.exe failed with code $LASTEXITCODE"
        }

        $env:PATH = "$stageTools;$system32"
        $probeCmd = @'
import importlib
import os
import pathlib
import pkgutil
import sys

stage_dir = pathlib.Path(sys.argv[1]).resolve()
sys.path.insert(0, str(stage_dir))

import studio.backend.server as studio_server
studio_server._configure_runtime_env(
    desktop=True,
    storage_default=str(pathlib.Path(os.environ["MPT_HOME"]) / "storage"),
)

expected_ffmpeg = (stage_dir / "studio" / "backend" / "tools" / "ffmpeg.exe").resolve()
assert pathlib.Path(os.environ["IMAGEIO_FFMPEG_EXE"]).resolve() == expected_ffmpeg

import imageio_ffmpeg
from app import paths
from app.utils import utils

assert pathlib.Path(imageio_ffmpeg.get_ffmpeg_exe()).resolve() == pathlib.Path(utils.get_ffmpeg_binary()).resolve()
assert utils.check_ffmpeg_ready() is True

import app
import studio.backend
loaded = 0
for pkg in (app, studio.backend):
    for modinfo in pkgutil.walk_packages(pkg.__path__, pkg.__name__ + "."):
        if ".tests" in modinfo.name:
            continue
        importlib.import_module(modinfo.name)
        loaded += 1

for dep in (
    "faster_whisper",
    "onnxruntime",
    "ctranslate2",
    "av",
    "moviepy",
    "khatt",
    "litellm",
    "pydub",
    "edge_tts",
    "google.genai",
):
    importlib.import_module(dep)

studio_server.create_studio_app("smoke-token")
assert paths.config_template().is_file()
print(f"STAGE_PYTHON_OK modules={loaded}")
'@
        Invoke-BuildCommand (Join-Path $stagePython "python.exe") @("-I", "-B", "-u", "-X", "utf8", "-c", $probeCmd, $StageDir)
    } finally {
        if ($null -eq $prevMptHome) { Remove-Item Env:MPT_HOME -ErrorAction SilentlyContinue } else { $env:MPT_HOME = $prevMptHome }
        $env:PATH = $prevPath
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
