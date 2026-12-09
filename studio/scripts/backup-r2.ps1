[CmdletBinding()]
param(
    [string]$MptHome = "",
    [string]$R2Remote = "",
    [string]$Bucket = "",
    [string]$RedisDataDir = "",
    [string]$CryptRemote = "",
    [switch]$Sync,
    [switch]$ExcludeCombined,
    [string]$BwLimit = "",
    [switch]$DryRun,
    [string]$EnvFile = ""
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

$rcloneCmd = Get-Command "rclone" -ErrorAction SilentlyContinue
if (-not $rcloneCmd) {
    throw "rclone not found on PATH. Install with 'winget install Rclone.Rclone'."
}

$resolvedHome = if ($MptHome) { $MptHome } elseif ($env:MPT_HOME) { $env:MPT_HOME } else { $RepoRoot }
$resolvedHome = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($resolvedHome)
New-Item -ItemType Directory -Force $resolvedHome | Out-Null

$resolvedRemote = if ($R2Remote) { $R2Remote } elseif ($env:R2_REMOTE) { $env:R2_REMOTE } else { "r2" }
$resolvedBucket = if ($Bucket) { $Bucket } elseif ($env:R2_BUCKET) { $env:R2_BUCKET } else { "" }
if (-not $resolvedBucket) {
    throw "Missing R2 bucket name. Pass -Bucket or set R2_BUCKET."
}

$modeName = if ($Sync) { "sync" } else { "copy" }
$stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmss")
$lockPath = Join-Path $resolvedHome ".backup-r2.lock"
$statusPath = Join-Path $resolvedHome "backup-status.json"
$stageDir = $null
$lockHandle = $null
$backupOk = $false
$backupError = ""

function Invoke-RcloneStep {
    param([string[]]$Arguments)
    $fullArgs = @($Arguments)
    if ($BwLimit) {
        $fullArgs += @("--bwlimit", $BwLimit)
    }
    if ($DryRun) {
        $fullArgs += "--dry-run"
    }
    & $rcloneCmd.Source @fullArgs
    if ($LASTEXITCODE -ne 0) {
        throw "rclone failed with exit code $LASTEXITCODE"
    }
}

function Write-BackupStatus {
    param([bool]$Ok, [string]$ErrorText)
    $payload = @{
        last_run_utc = (Get-Date).ToUniversalTime().ToString("o")
        ok = $Ok
        mode = $modeName
        dry_run = [bool]$DryRun
        error = $ErrorText
    } | ConvertTo-Json -Compress
    $tmpPath = "$statusPath.tmp"
    [System.IO.File]::WriteAllText($tmpPath, $payload, [System.Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $tmpPath -Destination $statusPath -Force
}

try {
    try {
        $lockHandle = [System.IO.File]::Open(
            $lockPath,
            [System.IO.FileMode]::CreateNew,
            [System.IO.FileAccess]::Write,
            [System.IO.FileShare]::None
        )
        $lockBytes = [System.Text.Encoding]::UTF8.GetBytes("pid=$PID`nstarted=$((Get-Date).ToUniversalTime().ToString('o'))`n")
        $lockHandle.Write($lockBytes, 0, $lockBytes.Length)
        $lockHandle.Dispose()
        $lockHandle = $null
    } catch {
        throw "Another R2 backup is already running (lock exists at $lockPath)."
    }

    $storageDir = Join-Path $resolvedHome "storage"
    $baseDest = "${resolvedRemote}:${resolvedBucket}"

    $tasksSrc = Join-Path $storageDir "tasks"
    if (Test-Path -LiteralPath $tasksSrc -PathType Container) {
        $taskArgs = @($modeName, $tasksSrc, "$baseDest/tasks", "--exclude", "temp-clip-*.mp4", "--exclude", ".*", "--exclude", "*.tmp")
        if ($ExcludeCombined) {
            $taskArgs += @("--exclude", "combined-*.mp4")
        }
        if ($Sync) {
            $taskArgs += @("--backup-dir", "$baseDest/archive/$stamp/tasks")
        }
        Invoke-RcloneStep -Arguments $taskArgs
    }

    $materialsSrc = Join-Path $storageDir "local_videos"
    if (Test-Path -LiteralPath $materialsSrc -PathType Container) {
        $matArgs = @($modeName, $materialsSrc, "$baseDest/local_videos", "--exclude", ".material-upload-*", "--exclude", ".*")
        if ($Sync) {
            $matArgs += @("--backup-dir", "$baseDest/archive/$stamp/local_videos")
        }
        Invoke-RcloneStep -Arguments $matArgs
    }

    $bgmSrc = Join-Path $storageDir "bgm"
    if (Test-Path -LiteralPath $bgmSrc -PathType Container) {
        $bgmArgs = @($modeName, $bgmSrc, "$baseDest/bgm", "--exclude", ".*")
        if ($Sync) {
            $bgmArgs += @("--backup-dir", "$baseDest/archive/$stamp/bgm")
        }
        Invoke-RcloneStep -Arguments $bgmArgs
    }

    $studioSrc = Join-Path $storageDir "studio"
    if (Test-Path -LiteralPath $studioSrc -PathType Container) {
        $studioArgs = @($modeName, $studioSrc, "$baseDest/studio", "--exclude", "*.lock", "--exclude", "*.tmp", "--exclude", ".*")
        if ($Sync) {
            $studioArgs += @("--backup-dir", "$baseDest/archive/$stamp/studio")
        }
        Invoke-RcloneStep -Arguments $studioArgs
    }

    $configPath = Join-Path $resolvedHome "config.toml"
    if ($RedisDataDir -and (Test-Path -LiteralPath $configPath -PathType Leaf)) {
        $rdbSrc = Join-Path $RedisDataDir "dump.rdb"
        if ($DryRun) {
            Write-Host "[DryRun] Redis BGSAVE skipped; checking $rdbSrc"
        } else {
            $bgsavePy = @'
import sys
import time
import tomllib
import redis

with open(sys.argv[1], "rb") as f:
    cfg = tomllib.load(f)
app_cfg = cfg.get("app", {})
if not app_cfg.get("enable_redis"):
    print("REDIS_DISABLED")
    sys.exit(0)

client = redis.StrictRedis(
    host=app_cfg.get("redis_host", "127.0.0.1"),
    port=int(app_cfg.get("redis_port", 6379)),
    db=int(app_cfg.get("redis_db", 0)),
    password=app_cfg.get("redis_password") or None,
    socket_timeout=10,
)
before = client.lastsave()
time.sleep(1.1)
client.bgsave()
deadline = time.monotonic() + 120.0
while time.monotonic() < deadline:
    info = client.info("persistence")
    if client.lastsave() > before and not info.get("rdb_bgsave_in_progress", 0):
        status = info.get("rdb_last_bgsave_status", "ok")
        if status != "ok":
            raise RuntimeError(f"Redis BGSAVE failed: {status}")
        print("REDIS_BGSAVE_OK")
        sys.exit(0)
    time.sleep(0.5)
raise TimeoutError("Timed out waiting for Redis BGSAVE")
'@
            Push-Location $RepoRoot
            try {
                & uv run --python 3.12 python -c $bgsavePy $configPath
                if ($LASTEXITCODE -ne 0) {
                    throw "Redis BGSAVE command failed with exit code $LASTEXITCODE"
                }
            } finally {
                Pop-Location
            }
            if (Test-Path -LiteralPath $rdbSrc -PathType Leaf) {
                $stageDir = Join-Path ([System.IO.Path]::GetTempPath()) "mppm-rdb-$stamp"
                New-Item -ItemType Directory -Force $stageDir | Out-Null
                $stagedRdb = Join-Path $stageDir "dump.rdb"
                Copy-Item -LiteralPath $rdbSrc -Destination $stagedRdb -Force
                Invoke-RcloneStep -Arguments @("copyto", $stagedRdb, "$baseDest/redis/dump-$stamp.rdb")
                Invoke-RcloneStep -Arguments @("copyto", $stagedRdb, "$baseDest/redis/latest/dump.rdb")
            }
        }
    }

    if ($CryptRemote) {
        $cryptPrefix = $CryptRemote.TrimEnd(":")
        if (Test-Path -LiteralPath $configPath -PathType Leaf) {
            Invoke-RcloneStep -Arguments @("copyto", $configPath, "${cryptPrefix}:config/config.toml")
        }
        $authDir = Join-Path $storageDir "auth"
        if (Test-Path -LiteralPath $authDir -PathType Container) {
            Invoke-RcloneStep -Arguments @("copy", $authDir, "${cryptPrefix}:auth")
        }
    }

    $backupOk = $true
    Write-Host "R2 backup completed ($modeName, dry_run=$DryRun)."
} catch {
    $backupOk = $false
    $backupError = $_.Exception.Message
    throw
} finally {
    if ($lockHandle) {
        $lockHandle.Dispose()
    }
    if (-not $DryRun) {
        try {
            Write-BackupStatus -Ok $backupOk -ErrorText $backupError
        } catch {
            Write-Warning "Failed to write backup-status.json: $($_.Exception.Message)"
        }
    }
    if ($stageDir -and (Test-Path -LiteralPath $stageDir)) {
        Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $lockPath -PathType Leaf) {
        Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
    }
}
