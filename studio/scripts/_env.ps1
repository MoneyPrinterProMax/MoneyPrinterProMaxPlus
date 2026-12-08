function Import-StudioEnvFile {
    param([string]$Path)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return
    }
    foreach ($rawLine in Get-Content -LiteralPath $Path -Encoding UTF8) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith("#")) {
            continue
        }
        $sep = $line.IndexOf("=")
        if ($sep -le 0) {
            continue
        }
        $key = $line.Substring(0, $sep).Trim()
        $val = $line.Substring($sep + 1).Trim()
        if ($val.Length -ge 2) {
            $first = $val[0]
            $last = $val[$val.Length - 1]
            if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
                $val = $val.Substring(1, $val.Length - 2)
            }
        }
        if ($key -and [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($key, "Process"))) {
            [Environment]::SetEnvironmentVariable($key, $val, "Process")
        }
    }
}

$script:PinnedFfmpegUrl = "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/ffmpeg-N-128227-g4811625b5f-win64-gpl-shared.zip"
$script:PinnedFfmpegSha256 = "3b1a38912999da560d048ccd91590c7e04dc73b75e478300c1053dce8b0689a6"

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
        if ($existingHash -ne $script:PinnedFfmpegSha256) {
            Remove-Item -LiteralPath $zipPath -Force
        }
    }
    if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) {
        Write-Host "Downloading pinned BtbN Win64 GPL Shared FFmpeg..."
        Invoke-WebRequest -Uri $script:PinnedFfmpegUrl -OutFile $zipPath -UseBasicParsing
    }

    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $script:PinnedFfmpegSha256) {
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        throw "FFmpeg archive SHA-256 mismatch: expected $($script:PinnedFfmpegSha256), got $actualHash"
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
        & tar.exe -xf $zipPath -C $extractDir
        if ($LASTEXITCODE -ne 0) {
            throw "tar.exe exited with code $LASTEXITCODE"
        }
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
