# Windows 11 Backend + Tailnet + Tauri Thin-Client Runbook

Runbook cho máy chủ **Windows 11 (`i5-12400F + AMD RX 6600`)** kết nối nội bộ qua **Tailscale Tailnet**, lưu state bằng **Valkey/Memurai** và backup lên **Cloudflare R2**.

## 1. Chuẩn bị máy chủ Windows 11

1. Cài đặt:
   - Python toolchain (`uv`) và đồng bộ `.venv`: `uv sync --frozen --python 3.12`
   - Driver **AMD Software: Adrenalin** mới nhất cho RX 6600 (`h264_amf`)
   - **Tailscale for Windows** (đăng nhập cùng tailnet với máy client)
   - **FFmpeg GPL shared** (đã tự tải cache nếu từng chạy `build-windows.ps1`, hoặc trỏ `-MediaToolsDirectory`)
2. Cấu hình `studio\.env` từ [studio/.env.example](../.env.example):
   - Tạo `STUDIO_SESSION_TOKEN` ngẫu nhiên (32+ ký tự hex).
   - Đặt `MPT_HOME` (ví dụ `D:\MPPM-Data`) nếu muốn tách dữ liệu khỏi thư mục repo.
3. Cấu hình `$MPT_HOME\config.toml` tham khảo [config.rx6600.example.toml](config.rx6600.example.toml):
   - `video_codec = "h264_amf"`
   - `max_concurrent_tasks = 2`
   - `video_clip_concurrency = 1`
   - `endpoint = ""` và `api_key = ""`

## 2. Database local (Valkey Docker hoặc Memurai Windows)

> **Quan trọng:** Upstream `app/services/state.py` giải mã dữ liệu Redis bằng `ast.literal_eval`. Bắt buộc chỉ bind `127.0.0.1:6379` và đặt mật khẩu mạnh; **không** expose cổng `6379` ra LAN hoặc Tailnet.

- **Cách A - Valkey (Docker Desktop):**
  ```powershell
  $env:VALKEY_PASSWORD = "<strong-password>"
  $env:VALKEY_DATA_DIR = "D:\MPPM-Data\redis-data"
  docker compose -f studio\deploy\docker-compose.valkey.yml up -d
  ```
- **Cách B - Memurai Developer (Windows service native, nhẹ RAM hơn Docker):**
  Cài Memurai, cấu hình `bind 127.0.0.1`, `requirepass <strong-password>`, `appendonly yes`, rồi điền cùng mật khẩu vào `redis_password` trong `config.toml`.

## 3. Whisper GPU trên RX 6600 (`whisper-server.exe` Vulkan)

1. Tải bản build **`whisper.cpp` Windows Vulkan** (`whisper-server.exe`) và model GGML (`ggml-phowhisper-large.bin` hoặc `ggml-large-v3.bin`).
2. Chạy server trên cổng `23263`:
   - Dùng `PhoWhisper-large` (ưu tiên độ chính xác tiếng Việt thuần, tự ngắt dòng `-MaxLen 42`):
     ```powershell
     .\studio\scripts\run-whisper-vulkan.ps1 -ServerExe "D:\Tools\whisper-vulkan\whisper-server.exe" -ModelPath "D:\Models\ggml-phowhisper-large.bin" -Language "vi" -DtwModel "large.v2" -MaxLen 42 -NoFlashAttn
     ```
   - Dùng `whisper-large-v3` (dấu câu chuẩn, đa ngôn ngữ / xen tiếng Anh):
     ```powershell
     .\studio\scripts\run-whisper-vulkan.ps1 -ServerExe "D:\Tools\whisper-vulkan\whisper-server.exe" -ModelPath "D:\Models\ggml-large-v3.bin" -Language "vi" -DtwModel "large.v3" -NoFlashAttn
     ```
   *(Lưu ý: Một số bản `whisper.cpp` mới xung đột `--dtw` với Flash Attention -> truyền `-NoFlashAttn` khi bật `-DtwModel`.)*
3. Trong `studio\.env`, đặt `STUDIO_WHISPER_URL=http://127.0.0.1:23263/inference` và đổi `subtitle_provider = "whisper"` trong `config.toml` khi muốn dùng Whisper thay vì `edge`.

## 4. Chạy Backend & Publish nội bộ qua Tailnet

1. Nhấp đúp `start-backend.bat` ở thư mục gốc repo (tự đọc `studio\.env` và chạy chế độ Remote nếu có `STUDIO_REMOTE_MODE=1`, giữ `--workers 1` vì `log_buffer` và `OAuth flow` lưu trong RAM) hoặc chạy bằng PowerShell:
   ```powershell
   .\start-backend.bat
   # Hoặc gọi trực tiếp:
   .\studio\scripts\run-backend.ps1
   ```
2. Expose HTTPS nội bộ bằng **Tailscale Serve** (tự cấp cert TLS `https://<host>.<tailnet>.ts.net`, chỉ mở trong Tailnet - tuyệt đối **không** dùng `tailscale funnel`):
   ```powershell
   tailscale serve --bg http://127.0.0.1:23262
   tailscale serve status
   ```
3. Mẫu Tailscale ACL giới hạn quyền truy cập (thay tag/user theo tailnet của bạn):
   ```json
   {
     "acls": [
       {
         "action": "accept",
         "src": ["group:studio-users"],
         "dst": ["tag:mppm-server:443"]
       }
     ]
   }
   ```

## 5. Build Tauri Thin-Client cho máy khách

Build bản Desktop gọn nhẹ (~10-20 MB, không kèm Python/FFmpeg, CSP mở `https://*.ts.net`):

```powershell
# Portable
.\studio\scripts\build-windows.ps1

# Bộ cài NSIS
.\studio\scripts\build-windows.ps1 -Installer
```

*(Nếu kết nối trực tiếp IP Tailscale `http://100.x.y.z:23262` không qua `tailscale serve`, thêm `-BackendOrigin "http://100.x.y.z:23262"` khi build.)*

Mở app trên máy client -> nhập `https://<host>.<tailnet>.ts.net` và `STUDIO_SESSION_TOKEN` -> dùng bình thường.

## 6. Backup lên Cloudflare R2 (`rclone`)

1. Cài `rclone`: `winget install Rclone.Rclone`
2. Cấu hình remote `r2` (`rclone config`, loại `s3`, provider `Cloudflare`) lưu ở `%APPDATA%\rclone\rclone.conf`.
   *(Tùy chọn: tạo thêm remote `r2-crypt` kiểu `crypt` bọc `r2:<bucket>/secrets` nếu muốn sao lưu mã hóa `config.toml` và `storage/auth/`.)*
3. Kiểm thử an toàn (`-DryRun`):
   ```powershell
   .\studio\scripts\backup-r2.ps1 -Bucket "mppm-backup" -RedisDataDir "D:\MPPM-Data\redis-data" -DryRun
   ```
4. Chạy backup thật (mặc định `copy` an toàn; thêm `-CryptRemote "r2-crypt"` nếu đã cấu hình mã hóa):
   ```powershell
   .\studio\scripts\backup-r2.ps1 -Bucket "mppm-backup" -RedisDataDir "D:\MPPM-Data\redis-data"
   ```
5. Tạo lịch chạy tự động (Windows Task Scheduler):
   ```powershell
   schtasks /Create /TN "MPPM-R2-Backup" /SC DAILY /ST 03:00 /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Projects\MoneyPrinterProMax\studio\scripts\backup-r2.ps1 -Bucket mppm-backup -RedisDataDir D:\MPPM-Data\redis-data" /F
   ```
6. Nên bật **R2 Lifecycle Rule** xóa object dưới prefix `redis/` và `archive/` sau **30 ngày** để tránh phình chi phí lưu trữ.

### Quy trình khôi phục (Restore)

```powershell
# 1. Dừng backend & Redis/Valkey trước khi chép dump.rdb
docker compose -f studio\deploy\docker-compose.valkey.yml down

# 2. Tải dump.rdb mới nhất và dữ liệu media về MPT_HOME
rclone copyto r2:mppm-backup/redis/latest/dump.rdb D:\MPPM-Data\redis-data\dump.rdb
rclone copy r2:mppm-backup/tasks D:\MPPM-Data\storage\tasks
rclone copy r2:mppm-backup/local_videos D:\MPPM-Data\storage\local_videos
rclone copy r2:mppm-backup/bgm D:\MPPM-Data\storage\bgm

# 3. Khởi động lại Valkey và Backend
docker compose -f studio\deploy\docker-compose.valkey.yml up -d
.\studio\scripts\run-backend.ps1
```

## 7. Triển khai VPS Cloud Gateway (Coolify) + SQLite WAL + Cloudflare R2 + Pegacorn MFA

Mô hình tách 2 node: **VPS Gateway** (`STUDIO_ROLE=gateway`) chạy 24/7 phục vụ PWA Web, `/mcp` Streamable HTTP, điều phối AI API & lưu trữ SQLite + Cloudflare R2; **Windows RX 6600 Worker** chạy `studio/backend/worker_agent.py` kéo job nặng qua Tailnet/HTTPS.

1. **Tạo Cloudflare R2 Bucket & CORS Policy:**
   Mở **Cloudflare R2 -> Bucket Settings -> CORS Policy** và thêm rule cho phép browser mobile/desktop tải clip trực tiếp bằng Presigned URL:
   ```json
   [
     {
       "AllowedOrigins": ["https://mppmp.pegacorn.dev"],
       "AllowedMethods": ["GET", "HEAD", "PUT"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
2. **Tạo Tenant trên Pegacorn MFA Service (`service.mfa`, port `23242`):**
   ```bash
   docker exec pegacorn-mfa pnpm tenant:upsert \
     --id mppmp \
     --name "MoneyPrinterProMaxPlus" \
     --issuer "MPPMP Studio" \
     --rp-id mppmp.pegacorn.dev \
     --rp-name "MPPMP Studio" \
     --origins "https://mppmp.pegacorn.dev"
   ```
   Lưu `MFA_API_KEY` (in một lần) và đặt `MFA_SERVICE_URL=http://pegacorn-mfa:23242` khi chạy chung VPS trên mạng Docker `coolify` (nếu gọi ngoài VPS dùng `https://mfa.pegacorn.dev` kèm `MFA_CF_CLIENT_ID` và `MFA_CF_CLIENT_SECRET`).
3. **Deploy trên Coolify (`https://mppmp.pegacorn.dev`):**
   - Chọn **Dockerfile** -> trỏ tới [studio/deploy/Dockerfile.gateway](Dockerfile.gateway) (hoặc dùng [docker-compose.vps.yml](docker-compose.vps.yml)) và gắn container vào mạng Docker `coolify`.
   - Gắn Persistent Storage tại `/data` (chứa `/data/studio.db` SQLite WAL và `.master.key`).
   - Thiết lập biến môi trường dựa trên [studio/.env.vps.example](../.env.vps.example): `STUDIO_ENV=production`, `STUDIO_ROLE=gateway`, `STUDIO_REQUIRE_AUTH=1`, `STUDIO_ENFORCE_2FA=1`, `STUDIO_COOKIE_SECURE=true`, `STUDIO_CORS_ORIGINS=https://mppmp.pegacorn.dev`, `STUDIO_MASTER_KEY`, `STUDIO_MFA_JWT_SECRET`, `STUDIO_ADMIN_USERNAME=admin`, `STUDIO_ADMIN_PASSWORD` (chỉ đặt trong Coolify, không commit Git), cùng R2 & MFA credentials.
   - Đặt `--workers 1` để giữ SSE/task log buffer đồng bộ trên một tiến trình.
4. **Seed / xoay mật khẩu admin & reset 2FA khẩn cấp (`auth_cli.py`):**
   Không có chức năng tự đăng ký trên web. Tài khoản admin đầu tiên được tự động seed khi khởi động nếu đặt `STUDIO_ADMIN_USERNAME` + `STUDIO_ADMIN_PASSWORD`, hoặc thao tác thủ công trên container:
   ```bash
   # Seed hoặc xoay mật khẩu admin (thu hồi toàn bộ phiên cũ)
   docker exec -e STUDIO_ADMIN_USERNAME=admin -e STUDIO_ADMIN_PASSWORD='<strong-password>' <gateway-container> \
     uv run --python 3.12 python -m studio.backend.auth_cli seed-admin --reset-password

   # Reset 2FA khẩn cấp (chạy cả trên gateway lẫn pegacorn-mfa)
   docker exec <gateway-container> uv run --python 3.12 python -m studio.backend.auth_cli reset-2fa admin
   docker exec pegacorn-mfa pnpm subject:reset mppmp <user_id> --clear-passkeys
   ```
5. **Kết nối Extension trình duyệt (`MPPMP Muse Bridge`) & Windows Worker (`STUDIO_ROLE=worker`, RX 6600 / Whisper):**
   - Để chạy `muse2api` qua trình duyệt cá nhân (đang bật HMA VPN và đăng nhập `https://muse.ai`, VPS đã gỡ Chromium): mở `Cài đặt -> Module -> muse2api` -> tải **Extension (.zip)**, nạp unpacked trong Edge/Chrome (`Developer mode -> Load unpacked`), rồi dán **Mã kết nối** 1-click vào popup Extension.
   - Khi cần kéo job FFmpeg RX 6600 / Whisper từ xa, tạo token loại `Worker Windows` (`mppm_wrk_...`) trong `Cài đặt -> Bảo mật & 2FA`, sau đó chạy trên máy Windows:
     ```powershell
     $env:STUDIO_GATEWAY_URL = "https://mppmp.pegacorn.dev"
     $env:STUDIO_WORKER_TOKEN = "mppm_wrk_..."
     uv run --python 3.12 python studio/backend/worker_agent.py
     ```
     Hoặc cấu hình `STUDIO_GATEWAY_URL` và `STUDIO_WORKER_TOKEN` trong `studio\.env` rồi chạy 1-click `.\start-worker.bat`.

