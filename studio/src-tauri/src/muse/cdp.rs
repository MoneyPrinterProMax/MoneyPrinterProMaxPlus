//! Isolated Edge/Chrome profile lifecycle, CDP automation, and Muse DOM execution.

use std::{
    collections::HashMap,
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use serde_json::{json, Value};
use tokio::{
    net::TcpStream,
    sync::{oneshot, Mutex},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};

use super::otp::{fetch_otp_snapshot, poll_fresh_otp};

pub const MUSE_NEW_URL: &str = "https://muse.ai/thread/new";

const MUSE_CORE_RAW: &str = include_str!("../../../extension/muse-bridge/muse_core.js");
const MUSE_DOM_RAW: &str = include_str!("../../../extension/muse-bridge/muse_dom.js");

const CHECKPOINT_TOKENS: &[&str] = &[
    "/checkpoints/",
    "confirm you're human",
    "confirm you\u{2019}re human",
    "verify you are human",
    "confirm your identity",
    "security check",
    "unusual activity",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "i'm not a robot",
];

const QUOTA_TOKENS: &[&str] = &["out of credits", "usage limit", "limit reached", "token limit"];
const STALL_GIVE_UP_SEC: f64 = 45.0;

#[derive(Debug, Clone)]
pub struct MuseDriverError {
    pub message: String,
    pub code: String,
    pub status_code: u16,
}

impl MuseDriverError {
    pub fn new(message: impl Into<String>, code: impl Into<String>, status_code: u16) -> Self {
        Self {
            message: message.into(),
            code: code.into(),
            status_code,
        }
    }
}

impl std::fmt::Display for MuseDriverError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

#[derive(Debug, Clone)]
pub struct BrowserHandle {
    pub cdp_port: u16,
    pub pid: u32,
}

#[derive(Debug, Clone)]
pub struct AutoLoginOutcome {
    pub profile_state: String,
    pub display_name: String,
    pub cookies: HashMap<String, String>,
    pub cookie_expires: HashMap<String, i64>,
    pub quota: Option<Value>,
    pub error: String,
}

#[derive(Debug, Clone)]
pub struct MediaOutput {
    pub filename: String,
    pub mime: String,
    pub width: Option<u64>,
    pub height: Option<u64>,
}

fn strip_js_exports(src: &str) -> String {
    src.lines()
        .map(|line| line.strip_prefix("export ").unwrap_or(line))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn shared_muse_js() -> &'static str {
    static CACHE: OnceLock<String> = OnceLock::new();
    CACHE.get_or_init(|| {
        let core = strip_js_exports(MUSE_CORE_RAW);
        let dom = strip_js_exports(MUSE_DOM_RAW);
        format!("{core}\n;\n{dom}")
    })
}

pub fn sanitize_profile_id(account_id: &str) -> Result<String, MuseDriverError> {
    let clean = account_id.trim();
    let valid = !clean.is_empty()
        && clean.len() <= 64
        && clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !valid {
        return Err(MuseDriverError::new(
            "account_id không hợp lệ",
            "INVALID_ACCOUNT_ID",
            400,
        ));
    }
    Ok(clean.to_string())
}

fn local_data_base() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

pub fn profiles_root() -> PathBuf {
    let dir = std::env::var_os("MPPMP_MUSE_PROFILES_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| local_data_base().join("MPPMP").join("muse-profiles"));
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn media_root() -> PathBuf {
    let dir = std::env::var_os("MPPMP_COMPANION_MEDIA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| local_data_base().join("MPPMP").join("companion-media"));
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn profile_dir_for(account_id: &str) -> Result<PathBuf, MuseDriverError> {
    let clean = sanitize_profile_id(account_id)?;
    Ok(profiles_root().join(clean))
}

pub fn random_hex(n_bytes: usize) -> String {
    let mut buf = vec![0u8; n_bytes];
    if getrandom::getrandom(&mut buf).is_err() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0xdeadbeef);
        for (idx, byte) in buf.iter_mut().enumerate() {
            *byte = ((nanos >> ((idx % 16) * 4)) & 0xff) as u8;
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_u64() -> u64 {
    let mut buf = [0u8; 8];
    if getrandom::getrandom(&mut buf).is_ok() {
        u64::from_le_bytes(buf)
    } else {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_nanos() as u64)
            .unwrap_or(0)
    }
}

pub fn jitter_ms(min_ms: u64, max_ms: u64) -> Duration {
    if max_ms <= min_ms {
        return Duration::from_millis(min_ms);
    }
    Duration::from_millis(min_ms + (random_u64() % (max_ms - min_ms + 1)))
}

async fn sleep_jitter_cancellable(
    min_ms: u64,
    max_ms: u64,
    cancel_flag: &AtomicBool,
) -> Result<(), MuseDriverError> {
    let total = jitter_ms(min_ms, max_ms);
    let start = Instant::now();
    while start.elapsed() < total {
        if cancel_flag.load(Ordering::Relaxed) {
            return Err(MuseDriverError::new("Đã hủy tác vụ", "cancelled", 499));
        }
        let rem = total.saturating_sub(start.elapsed());
        tokio::time::sleep(rem.min(Duration::from_millis(400))).await;
    }
    Ok(())
}

fn scan_browser_binary() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        for key in ["ProgramFiles(x86)", "ProgramFiles", "LocalAppData"] {
            if let Some(base) = std::env::var_os(key) {
                let b = PathBuf::from(base);
                candidates.push(b.join("Microsoft").join("Edge").join("Application").join("msedge.exe"));
                candidates.push(b.join("Google").join("Chrome").join("Application").join("chrome.exe"));
                candidates.push(b.join("Chromium").join("Application").join("chrome.exe"));
            }
        }
    }
    for cand in candidates {
        if cand.is_file() {
            return Some(cand);
        }
    }
    for name in ["msedge", "microsoft-edge", "google-chrome", "chromium"] {
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
                #[cfg(windows)]
                {
                    let exe = dir.join(format!("{name}.exe"));
                    if exe.is_file() {
                        return Some(exe);
                    }
                }
            }
        }
    }
    None
}

pub fn find_browser_binary() -> Option<PathBuf> {
    static BROWSER_BIN_CACHE: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    if let Ok(configured) = std::env::var("MUSE2API_CHROMIUM_PATH") {
        let p = PathBuf::from(configured.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    BROWSER_BIN_CACHE.get_or_init(scan_browser_binary).clone()
}

fn pick_free_port() -> Result<u16, MuseDriverError> {
    let sock = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| MuseDriverError::new(format!("Không mở được cổng nội bộ: {e}"), "port_error", 500))?;
    Ok(sock
        .local_addr()
        .map_err(|e| MuseDriverError::new(e.to_string(), "port_error", 500))?
        .port())
}

pub fn is_human_checkpoint(url: &str, body: &str) -> bool {
    let low = format!("{url}\n{body}").to_ascii_lowercase();
    CHECKPOINT_TOKENS.iter().any(|tok| low.contains(tok))
}

pub fn focus_pid_window(pid: u32, minimize: bool) -> bool {
    #[cfg(windows)]
    {
        crate::windows::focus_pid_windows(pid, minimize)
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, minimize);
        false
    }
}

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        crate::windows::is_process_alive(pid)
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        false
    }
}

pub fn terminate_pid_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000)
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output();
    }
}

pub fn purge_profile_dir(account_id: &str, pid: Option<u32>) -> bool {
    if let Some(p) = pid {
        terminate_pid_tree(p);
    }
    let Ok(pdir) = profile_dir_for(account_id) else {
        return false;
    };
    for _ in 0..6 {
        if !pdir.exists() {
            return true;
        }
        let _ = fs::remove_dir_all(&pdir);
        if !pdir.exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    !pdir.exists()
}

fn is_internal_extension_url(url: &str) -> bool {
    let low = url.trim().to_ascii_lowercase();
    low.starts_with("chrome-extension://")
        || low.starts_with("edge-extension://")
        || low.starts_with("devtools://")
}

fn seed_clean_profile_preferences(pdir: &Path) -> Result<(), MuseDriverError> {
    let marker = pdir.join(".mppmp_isolated");
    let def_dir = pdir.join("Default");
    if !marker.is_file()
        && (def_dir.join("Sync Data").exists() || def_dir.join("Extensions").exists())
    {
        let _ = fs::remove_dir_all(pdir);
    }
    fs::create_dir_all(&def_dir).map_err(|e| {
        MuseDriverError::new(
            format!("Không tạo được thư mục profile: {e}"),
            "profile_dir_error",
            500,
        )
    })?;
    let _ = fs::write(&marker, b"1");
    let _ = fs::write(pdir.join("First Run"), b"");

    for stale_dir in ["Sessions", "Sessions_Encrypted"] {
        let target = def_dir.join(stale_dir);
        if target.exists() {
            let _ = fs::remove_dir_all(&target);
        }
    }

    let prefs_path = def_dir.join("Preferences");
    let mut prefs = fs::read_to_string(&prefs_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));

    if let Some(root) = prefs.as_object_mut() {
        let prof = root
            .entry("profile")
            .or_insert_with(|| json!({}));
        if let Some(pmap) = prof.as_object_mut() {
            pmap.insert("exit_type".to_string(), json!("Normal"));
            pmap.insert("exited_cleanly".to_string(), json!(true));
        }
        root.insert(
            "session".to_string(),
            json!({"restore_on_startup": 5, "startup_urls": []}),
        );
        root.insert(
            "signin".to_string(),
            json!({"allowed": false, "allowed_on_next_startup": false}),
        );
        root.insert("sync".to_string(), json!({"requested": false}));
        let br = root.entry("browser").or_insert_with(|| json!({}));
        if let Some(bmap) = br.as_object_mut() {
            bmap.insert("has_seen_welcome_page".to_string(), json!(true));
            bmap.insert("show_hub_popup_on_download_start".to_string(), json!(false));
        }
    }

    let raw = serde_json::to_string(&prefs).unwrap_or_else(|_| "{}".to_string());
    let _ = fs::write(&prefs_path, raw);
    Ok(())
}

fn select_primary_page<'a>(pages: &[&'a Value]) -> Option<&'a Value> {
    pages
        .iter()
        .find(|t| {
            let u = t.get("url").and_then(|v| v.as_str()).unwrap_or("");
            u.contains("muse.ai")
                || u.contains("auth.meta.com")
                || u.contains("facebook.com/aymh")
                || u.contains("instagram.com/aymh")
        })
        .copied()
        .or_else(|| pages.first().copied())
}

async fn close_extra_page_tabs_with_client(client: &reqwest::Client, cdp_port: u16) -> bool {
    let Ok(resp) = client
        .get(format!("http://127.0.0.1:{cdp_port}/json/list"))
        .send()
        .await
    else {
        return false;
    };
    let Ok(list) = resp.json::<Vec<Value>>().await else {
        return false;
    };
    let usable: Vec<&Value> = list
        .iter()
        .filter(|t| {
            t.get("type").and_then(|v| v.as_str()) == Some("page")
                && !is_internal_extension_url(t.get("url").and_then(|v| v.as_str()).unwrap_or(""))
                && t.get("webSocketDebuggerUrl")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
        })
        .collect();
    let keep_id = select_primary_page(&usable)
        .and_then(|p| p.get("id").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    if keep_id.is_empty() {
        return false;
    }
    for item in &list {
        if item.get("type").and_then(|v| v.as_str()) != Some("page") {
            continue;
        }
        let tid = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if !tid.is_empty() && tid != keep_id {
            let _ = client
                .get(format!("http://127.0.0.1:{cdp_port}/json/close/{tid}"))
                .send()
                .await;
        }
    }
    true
}

pub async fn close_extra_page_tabs_on_port(cdp_port: u16) -> bool {
    if let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
    {
        return close_extra_page_tabs_with_client(&client, cdp_port).await;
    }
    false
}

fn persisted_handle_path(pdir: &Path) -> PathBuf {
    pdir.join(".mppmp_browser.json")
}

fn save_handle_to_dir(pdir: &Path, handle: &BrowserHandle) {
    let _ = fs::create_dir_all(pdir);
    let raw = json!({
        "cdp_port": handle.cdp_port,
        "pid": handle.pid,
    })
    .to_string();
    let _ = fs::write(persisted_handle_path(pdir), raw);
}

fn load_handle_from_dir(pdir: &Path) -> Option<BrowserHandle> {
    let raw = fs::read_to_string(persisted_handle_path(pdir)).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let port_u64 = val.get("cdp_port").and_then(|v| v.as_u64())?;
    let cdp_port = u16::try_from(port_u64).ok().filter(|p| *p > 0)?;
    let pid = val
        .get("pid")
        .and_then(|v| v.as_u64())
        .and_then(|p| u32::try_from(p).ok())
        .unwrap_or(0);
    Some(BrowserHandle { cdp_port, pid })
}

pub fn save_persisted_browser_handle(account_id: &str, handle: &BrowserHandle) {
    if let Ok(pdir) = profile_dir_for(account_id) {
        save_handle_to_dir(&pdir, handle);
    }
}

pub fn load_persisted_browser_handle(account_id: &str) -> Option<BrowserHandle> {
    let pdir = profile_dir_for(account_id).ok()?;
    load_handle_from_dir(&pdir)
}

pub fn clear_persisted_browser_handle(account_id: &str) {
    if let Ok(pdir) = profile_dir_for(account_id) {
        let _ = fs::remove_file(persisted_handle_path(&pdir));
    }
}

/// Close a profile's Chromium process cleanly over CDP so cookies/storage flush, then reap PID.
pub async fn close_profile_browser(account_id: &str, handle: BrowserHandle) {
    let aid = account_id.to_string();
    clear_persisted_browser_handle(&aid);
    if handle.cdp_port == 0 && handle.pid == 0 {
        return;
    }
    let mut graceful_sent = false;
    if handle.cdp_port > 0 {
        if let Ok(Ok(cdp)) = tokio::time::timeout(
            Duration::from_millis(1500),
            open_page_cdp(handle.cdp_port),
        )
        .await
        {
            graceful_sent = cdp.call("Browser.close", json!({}), 1.5).await.is_ok();
            cdp.close().await;
        }
    }
    let pid = handle.pid;
    let _ = tokio::task::spawn_blocking(move || {
        let pdir = profile_dir_for(&aid).ok();
        if graceful_sent {
            let wait_end = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < wait_end {
                let pid_alive = pid > 0 && is_pid_alive(pid);
                let lock_held = pdir
                    .as_ref()
                    .map(|d| is_profile_lockfile_held(d))
                    .unwrap_or(false);
                if !pid_alive && !lock_held {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        if pid > 0 && is_pid_alive(pid) {
            terminate_pid_tree(pid);
        }
    })
    .await;
}

pub fn is_profile_lockfile_held(pdir: &Path) -> bool {
    let lf = pdir.join("lockfile");
    if !lf.exists() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&lf)
            .is_err()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn ensure_profile_dir_unlocked(account_id: &str, pdir: &Path) {
    if !is_profile_lockfile_held(pdir) {
        let _ = fs::remove_file(persisted_handle_path(pdir));
        return;
    }
    if let Some(saved) = load_persisted_browser_handle(account_id) {
        if saved.pid > 0 {
            terminate_pid_tree(saved.pid);
            let wait_end = Instant::now() + Duration::from_millis(800);
            while Instant::now() < wait_end && is_profile_lockfile_held(pdir) {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
    #[cfg(windows)]
    if is_profile_lockfile_held(pdir) && pdir.to_string_lossy().contains("muse-profiles") {
        use std::os::windows::process::CommandExt;
        let ps = "$t = $env:MPPMP_TARGET_PDIR; Get-CimInstance Win32_Process -Filter \"Name = 'msedge.exe' OR Name = 'chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($t) } | ForEach-Object { & taskkill /F /T /PID $_.ProcessId | Out-Null }";
        let _ = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", ps])
            .env("MPPMP_TARGET_PDIR", pdir.to_string_lossy().to_string())
            .creation_flags(0x0800_0000)
            .output();
        let wait_end = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < wait_end && is_profile_lockfile_held(pdir) {
            std::thread::sleep(Duration::from_millis(120));
        }
    }
    let _ = fs::remove_file(persisted_handle_path(pdir));
}

pub async fn resolve_browser_pid(cdp_port: u16) -> Option<u32> {
    if cdp_port == 0 {
        return None;
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .ok()?;
    let ver: Value = client
        .get(format!("http://127.0.0.1:{cdp_port}/json/version"))
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let ws_url = ver
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())?;
    let mut cfg = WebSocketConfig::default();
    cfg.max_message_size = Some(8 * 1024 * 1024);
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(4),
        connect_async_with_config(ws_url, Some(cfg), false),
    )
    .await
    .ok()?
    .ok()?;
    let req = json!({
        "id": 1,
        "method": "SystemInfo.getProcessInfo",
        "params": {},
    })
    .to_string();
    ws.send(Message::from(req)).await.ok()?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut found = None;
    while Instant::now() < deadline {
        let remain = deadline.saturating_duration_since(Instant::now());
        let Ok(Some(Ok(msg))) = tokio::time::timeout(remain, ws.next()).await else {
            break;
        };
        let Message::Text(text) = msg else { continue };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if val.get("id").and_then(|v| v.as_u64()) == Some(1) {
            if let Some(procs) = val
                .get("result")
                .and_then(|r| r.get("processInfo"))
                .and_then(|v| v.as_array())
            {
                found = procs.iter().find_map(|p| {
                    if p.get("type").and_then(|v| v.as_str()) == Some("browser") {
                        p.get("id")
                            .and_then(|v| v.as_u64())
                            .and_then(|n| u32::try_from(n).ok())
                    } else {
                        None
                    }
                });
            }
            break;
        }
    }
    let _ = ws.close(None).await;
    found
}

fn chromium_extra_flags_from_env() -> Vec<&'static str> {
    let no_sandbox = std::env::var("MUSE2API_CHROMIUM_NO_SANDBOX")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    if no_sandbox {
        vec!["--no-sandbox"]
    } else {
        Vec::new()
    }
}

pub async fn spawn_profile_browser(
    account_id: &str,
    minimized: bool,
) -> Result<BrowserHandle, MuseDriverError> {
    let aid_owned = account_id.to_string();
    let (port, mut child) = tokio::task::spawn_blocking(move || -> Result<(u16, std::process::Child), MuseDriverError> {
        let browser_bin = find_browser_binary().ok_or_else(|| {
            MuseDriverError::new(
                "Không tìm thấy Microsoft Edge hoặc Chrome trên máy",
                "missing_chromium",
                400,
            )
        })?;
        let pdir = profile_dir_for(&aid_owned)?;
        ensure_profile_dir_unlocked(&aid_owned, &pdir);
        seed_clean_profile_preferences(&pdir)?;
        let port = pick_free_port()?;

        let mut cmd = std::process::Command::new(browser_bin);
        cmd.args([
            format!("--user-data-dir={}", pdir.display()),
            format!("--remote-debugging-port={port}"),
            "--remote-allow-origins=*".to_string(),
            "--no-first-run".to_string(),
            "--no-default-browser-check".to_string(),
            "--disable-extensions".to_string(),
            "--disable-sync".to_string(),
            "--disable-background-mode".to_string(),
            "--edge-skip-compat-layer-relaunch".to_string(),
            "--hide-crash-restore-bubble".to_string(),
            "--disable-session-crashed-bubble".to_string(),
            "--disable-background-timer-throttling".to_string(),
            "--disable-renderer-backgrounding".to_string(),
            "--disable-backgrounding-occluded-windows".to_string(),
            "--disable-features=CalculateNativeWinOcclusion,msImplicitSignin,msEdgeAccountConsistency".to_string(),
            "--window-size=1100,820".to_string(),
        ]);
        for flag in chromium_extra_flags_from_env() {
            cmd.arg(flag);
        }
        if minimized {
            cmd.arg("--start-minimized");
        }
        cmd.arg(MUSE_NEW_URL)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0000_0200); // CREATE_NEW_PROCESS_GROUP
        }

        let child = cmd.spawn().map_err(|e| {
            MuseDriverError::new(
                format!("Không khởi chạy được trình duyệt Edge/Chrome: {e}"),
                "browser_spawn_failed",
                502,
            )
        })?;
        Ok((port, child))
    })
    .await
    .map_err(|e| MuseDriverError::new(format!("Lỗi tác vụ nền mở trình duyệt: {e}"), "spawn_join_error", 500))??;
    let pid = child.id();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .no_proxy()
        .build()
        .map_err(|e| MuseDriverError::new(e.to_string(), "http_error", 500))?;

    let deadline = Instant::now() + Duration::from_secs(18);
    let mut child_reaped = false;
    while Instant::now() < deadline {
        if !child_reaped {
            if let Ok(Some(status)) = child.try_wait() {
                child_reaped = true;
                if !status.success() {
                    return Err(MuseDriverError::new(
                        format!("Trình duyệt profile {account_id} thoát sớm ({status})"),
                        "browser_exited",
                        502,
                    ));
                }
            }
        }
        if let Ok(resp) = client.get(format!("http://127.0.0.1:{port}/json/list")).send().await {
            if resp.status().is_success() {
                if let Ok(list) = resp.json::<Vec<Value>>().await {
                    let has_usable = list.iter().any(|t| {
                        t.get("type").and_then(|v| v.as_str()) == Some("page")
                            && !is_internal_extension_url(
                                t.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                            )
                    });
                    if has_usable {
                        // Detach Child handle so Drop doesn't wait; we clean up via terminate_pid_tree.
                        if !child_reaped {
                            std::mem::forget(child);
                        }
                        let _ = close_extra_page_tabs_with_client(&client, port).await;
                        let real_pid = resolve_browser_pid(port).await.unwrap_or(pid);
                        let handle = BrowserHandle {
                            cdp_port: port,
                            pid: real_pid,
                        };
                        save_persisted_browser_handle(account_id, &handle);
                        if minimized {
                            if let Ok(cdp) = open_page_cdp(port).await {
                                cdp.set_window_minimized(true).await;
                                cdp.close().await;
                            }
                            focus_pid_window(real_pid, true);
                        }
                        return Ok(handle);
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    if !child_reaped {
        let _ = child.kill();
        let _ = child.wait();
        terminate_pid_tree(pid);
    }
    Err(MuseDriverError::new(
        "Hết thời gian chờ cổng CDP của trình duyệt",
        "cdp_timeout",
        504,
    ))
}

type WsSink = SplitSink<WebSocketStream<MaybeTlsStream<TcpStream>>, Message>;
type WsStream = SplitStream<WebSocketStream<MaybeTlsStream<TcpStream>>>;
type PendingMap = HashMap<u64, oneshot::Sender<Result<Value, MuseDriverError>>>;

pub struct CdpSession {
    pub target_id: String,
    writer: Arc<Mutex<WsSink>>,
    next_id: Arc<Mutex<u64>>,
    pending: Arc<Mutex<PendingMap>>,
    reader_task: tokio::task::JoinHandle<()>,
}

impl CdpSession {
    pub async fn connect(ws_url: &str, target_id: String) -> Result<Self, MuseDriverError> {
        let mut cfg = WebSocketConfig::default();
        cfg.max_message_size = Some(64 * 1024 * 1024);
        cfg.max_frame_size = Some(32 * 1024 * 1024);

        let (ws, _) = tokio::time::timeout(
            Duration::from_secs(10),
            connect_async_with_config(ws_url, Some(cfg), false),
        )
        .await
        .map_err(|_| MuseDriverError::new("Hết thời gian kết nối CDP", "cdp_timeout", 504))?
        .map_err(|e| MuseDriverError::new(format!("Lỗi kết nối CDP: {e}"), "cdp_error", 502))?;

        let (sink, stream): (WsSink, WsStream) = ws.split();
        let writer = Arc::new(Mutex::new(sink));
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);

        let reader_task = tokio::spawn(async move {
            let mut stream = stream;
            while let Some(item) = stream.next().await {
                let Ok(msg) = item else { break };
                let text = match msg {
                    Message::Text(t) => t.to_string(),
                    Message::Close(_) => break,
                    _ => continue,
                };
                let Ok(val) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                if let Some(cmd_id) = val.get("id").and_then(|v| v.as_u64()) {
                    let tx = {
                        let mut guard = pending_reader.lock().await;
                        guard.remove(&cmd_id)
                    };
                    if let Some(tx) = tx {
                        if let Some(err) = val.get("error") {
                            let msg = err
                                .get("message")
                                .and_then(|m| m.as_str())
                                .unwrap_or("CDP error")
                                .to_string();
                            let _ = tx.send(Err(MuseDriverError::new(msg, "cdp_error", 502)));
                        } else {
                            let res = val.get("result").cloned().unwrap_or_else(|| json!({}));
                            let _ = tx.send(Ok(res));
                        }
                    }
                }
            }
            let mut guard = pending_reader.lock().await;
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err(MuseDriverError::new(
                    "Phiên CDP đã đóng",
                    "cdp_closed",
                    502,
                )));
            }
        });

        let sess = Self {
            target_id,
            writer,
            next_id: Arc::new(Mutex::new(0)),
            pending,
            reader_task,
        };
        sess.call("Page.enable", json!({}), 15.0).await?;
        sess.call("Runtime.enable", json!({}), 15.0).await?;
        sess.call("DOM.enable", json!({}), 15.0).await?;
        let _ = sess
            .call(
                "Emulation.setFocusEmulationEnabled",
                json!({"enabled": true}),
                10.0,
            )
            .await;
        Ok(sess)
    }

    pub async fn close(self) {
        self.reader_task.abort();
        let mut w = self.writer.lock().await;
        let _ = w.close().await;
    }

    pub async fn call(
        &self,
        method: &str,
        params: Value,
        timeout_sec: f64,
    ) -> Result<Value, MuseDriverError> {
        let (tx, rx) = oneshot::channel();
        let cmd_id = {
            let mut id_guard = self.next_id.lock().await;
            *id_guard += 1;
            let id = *id_guard;
            self.pending.lock().await.insert(id, tx);
            id
        };
        let payload = json!({
            "id": cmd_id,
            "method": method,
            "params": params,
        })
        .to_string();

        {
            let mut w = self.writer.lock().await;
            if let Err(e) = w.send(Message::from(payload)).await {
                self.pending.lock().await.remove(&cmd_id);
                return Err(MuseDriverError::new(
                    format!("Lỗi gửi lệnh CDP: {e}"),
                    "cdp_closed",
                    502,
                ));
            }
        }

        match tokio::time::timeout(Duration::from_secs_f64(timeout_sec.max(1.0)), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(MuseDriverError::new("Phiên CDP đã đóng", "cdp_closed", 502)),
            Err(_) => {
                self.pending.lock().await.remove(&cmd_id);
                Err(MuseDriverError::new(
                    format!("CDP {method} quá thời gian chờ"),
                    "cdp_timeout",
                    504,
                ))
            }
        }
    }

    pub async fn eval_js(&self, expression: &str, timeout_sec: f64) -> Result<Value, MuseDriverError> {
        let res = self
            .call(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "returnByValue": true,
                    "awaitPromise": true,
                }),
                timeout_sec,
            )
            .await?;
        if let Some(exc) = res.get("exceptionDetails") {
            let desc = exc
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(|s| s.as_str())
                .or_else(|| exc.get("text").and_then(|s| s.as_str()))
                .unwrap_or("JS exception");
            let truncated: String = desc.chars().take(240).collect();
            return Err(MuseDriverError::new(truncated, "js_eval_error", 502));
        }
        Ok(res
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    pub async fn call_muse(
        &self,
        fn_name: &str,
        args: Value,
        timeout_sec: f64,
    ) -> Result<Value, MuseDriverError> {
        let shared = shared_muse_js();
        let args_json = serde_json::to_string(&args).unwrap_or_else(|_| "[]".to_string());
        let expr = format!("(async () => {{\n{shared}\nreturn await {fn_name}(...{args_json});\n}})()");
        self.eval_js(&expr, timeout_sec).await
    }

    pub async fn set_window_minimized(&self, minimized: bool) {
        if let Ok(win) = self
            .call(
                "Browser.getWindowForTarget",
                json!({"targetId": self.target_id}),
                5.0,
            )
            .await
        {
            if let Some(win_id) = win.get("windowId").and_then(|v| v.as_i64()) {
                let state = if minimized { "minimized" } else { "normal" };
                let _ = self
                    .call(
                        "Browser.setWindowBounds",
                        json!({"windowId": win_id, "bounds": {"windowState": state}}),
                        5.0,
                    )
                    .await;
            }
            if !minimized {
                let _ = self.call("Page.bringToFront", json!({}), 5.0).await;
            }
        }
    }
}

pub async fn open_page_cdp(cdp_port: u16) -> Result<CdpSession, MuseDriverError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(4))
        .no_proxy()
        .build()
        .map_err(|e| MuseDriverError::new(e.to_string(), "http_error", 500))?;
    let list: Vec<Value> = client
        .get(format!("http://127.0.0.1:{cdp_port}/json/list"))
        .send()
        .await
        .map_err(|e| MuseDriverError::new(format!("Không đọc được CDP target: {e}"), "cdp_no_tab", 502))?
        .json()
        .await
        .map_err(|e| MuseDriverError::new(e.to_string(), "cdp_no_tab", 502))?;

    let pages: Vec<&Value> = list
        .iter()
        .filter(|t| {
            t.get("type").and_then(|v| v.as_str()) == Some("page")
                && !is_internal_extension_url(t.get("url").and_then(|v| v.as_str()).unwrap_or(""))
                && t.get("webSocketDebuggerUrl")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
        })
        .collect();
    let chosen = select_primary_page(&pages).ok_or_else(|| {
        MuseDriverError::new(
            "Không tìm thấy tab trình duyệt khả dụng",
            "cdp_no_tab",
            502,
        )
    })?;
    let ws_url = chosen["webSocketDebuggerUrl"].as_str().unwrap_or("");
    let target_id = chosen
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    CdpSession::connect(ws_url, target_id).await
}

fn sanitize_display_name(raw: &str) -> String {
    let trimmed: String = raw.trim().chars().take(80).collect();
    let low = trimmed.to_ascii_lowercase();
    if low.is_empty()
        || low.starts_with("muse avatar")
        || matches!(
            low.as_str(),
            "avatar"
                | "muse"
                | "profile"
                | "user"
                | "account"
                | "settings"
                | "menu"
                | "more"
                | "home"
                | "chat"
                | "new chat"
        )
    {
        return String::new();
    }
    trimmed
}

async fn read_profile_cookies_and_identity(
    cdp: &CdpSession,
) -> (HashMap<String, String>, HashMap<String, i64>, String) {
    let mut cookies = HashMap::new();
    let mut expires = HashMap::new();
    if let Ok(raw) = cdp
        .call("Network.getCookies", json!({"urls": ["https://muse.ai"]}), 10.0)
        .await
    {
        if let Some(arr) = raw.get("cookies").and_then(|v| v.as_array()) {
            for item in arr {
                let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                let val = item.get("value").and_then(|v| v.as_str()).unwrap_or("").trim();
                if name.is_empty() || val.is_empty() {
                    continue;
                }
                cookies.insert(name.to_string(), val.to_string());
                if let Some(exp) = item.get("expires").and_then(|v| v.as_f64()) {
                    if exp > 0.0 {
                        expires.insert(name.to_string(), exp as i64);
                    }
                }
            }
        }
    }

    let raw_name = cdp
        .eval_js(
            r#"(async () => {
              try {
                const r = await fetch('/api/session', { credentials: 'include' });
                if (r.ok) {
                  const d = await r.json();
                  const cand = d?.user?.name || d?.name || d?.user_name || d?.profile?.name || d?.user?.email || '';
                  if (cand) return String(cand).trim();
                }
              } catch {}
              const av = document.querySelector('[data-testid*="profile" i], [data-testid*="user" i]');
              return av ? (av.getAttribute('aria-label') || av.innerText || '').trim().slice(0, 80) : '';
            })()"#,
            8.0,
        )
        .await
        .ok()
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .unwrap_or_default();
    let display_name = sanitize_display_name(&raw_name);

    (cookies, expires, display_name)
}

async fn read_dom_snapshot(cdp: &CdpSession) -> Value {
    cdp.eval_js(
        r#"(() => {
          const body = document.body ? document.body.innerText : '';
          const inputEl = document.querySelector('textarea, [contenteditable="true"][role="textbox"], div[contenteditable="true"][data-lexical-editor]');
          const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])'))
            .filter(el => el.getClientRects().length > 0)
            .map(el => ({
              type: el.type || 'text',
              aria: el.getAttribute('aria-label') || '',
              placeholder: el.getAttribute('placeholder') || '',
              name: el.getAttribute('name') || '',
              autocomplete: el.getAttribute('autocomplete') || '',
              inputMode: el.getAttribute('inputmode') || '',
              maxLength: Number.isFinite(el.maxLength) ? el.maxLength : -1,
              value: el.value || '',
            }));
          const btns = Array.from(document.querySelectorAll('button, [role="button"], a')).map(el => ({
            text: (el.innerText || '').trim(),
            aria: el.getAttribute('aria-label') || '',
            disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
          })).filter(b => b.text || b.aria);
          return { url: location.href, readyState: document.readyState, body: body.slice(0, 3000), hasComposer: Boolean(inputEl), inputs, btns };
        })()"#,
        10.0,
    )
    .await
    .unwrap_or_else(|_| json!({}))
}

async fn click_button_matching(cdp: &CdpSession, regex_js: &str) -> bool {
    let expr = format!(
        r#"(() => {{
          const rx = {regex_js};
          const visible = (e) => e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
          const cands = Array.from(document.querySelectorAll('button, [role="button"], a')).filter(e => visible(e) && !e.disabled);
          const hit = cands.find(e => rx.test((e.innerText || '').trim()) || rx.test((e.getAttribute('aria-label') || '').trim()));
          if (!hit) return false;
          hit.click();
          return true;
        }})()"#
    );
    cdp.eval_js(&expr, 8.0)
        .await
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

pub async fn type_into_react_input(cdp: &CdpSession, selector_js: &str, value: &str) -> bool {
    let probe_expr = format!(
        r#"(() => {{
          const list = Array.from(document.querySelectorAll('*'));
          void list;
          const el = {selector_js};
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return {{ ready: false }};
          if (location.hostname.endsWith('muse.ai')) {{
            const hydrated = Object.keys(el).some(k => k.startsWith('__react'));
            if (!hydrated) return {{ ready: false }};
          }}
          el.scrollIntoView({{ block: 'center', inline: 'center' }});
          const r2 = el.getBoundingClientRect();
          return {{
            ready: true,
            x: r2.left + r2.width / 2,
            y: r2.top + r2.height / 2,
            len: (el.value || '').length,
          }};
        }})()"#
    );

    let mut coords: Option<(f64, f64, usize)> = None;
    for _ in 0..20 {
        if let Ok(val) = cdp.eval_js(&probe_expr, 8.0).await {
            if val.get("ready").and_then(|v| v.as_bool()) == Some(true) {
                let x = val.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let y = val.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let len = val.get("len").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if x > 0.0 && y > 0.0 {
                    coords = Some((x, y, len));
                    break;
                }
            } else if val.is_null() {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }

    let Some((x, y, len)) = coords else {
        return false;
    };

    let _ = cdp
        .call(
            "Emulation.setFocusEmulationEnabled",
            json!({"enabled": true}),
            8.0,
        )
        .await;

    let jx = x + ((random_u64() % 5) as f64 - 2.0);
    let jy = y + ((random_u64() % 5) as f64 - 2.0);
    for (idx, ev_type) in ["mousePressed", "mouseReleased"].iter().enumerate() {
        if idx > 0 {
            tokio::time::sleep(jitter_ms(45, 110)).await;
        }
        if cdp
            .call(
                "Input.dispatchMouseEvent",
                json!({
                    "type": ev_type,
                    "x": jx,
                    "y": jy,
                    "button": "left",
                    "clickCount": 1
                }),
                8.0,
            )
            .await
            .is_err()
        {
            return false;
        }
    }

    if len > 0 {
        let sel_expr = format!(
            "(() => {{ const el = {selector_js}; if (el) {{ el.focus(); if (typeof el.select === 'function') el.select(); }} }})()"
        );
        let _ = cdp.eval_js(&sel_expr, 5.0).await;
        for ev_type in ["keyDown", "keyUp"] {
            let _ = cdp
                .call(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": ev_type,
                        "windowsVirtualKeyCode": 8,
                        "key": "Backspace",
                        "code": "Backspace"
                    }),
                    5.0,
                )
                .await;
        }
    }

    for ch in value.chars() {
        let mut buf = [0u8; 4];
        let s = ch.encode_utf8(&mut buf);
        if cdp
            .call(
                "Input.dispatchKeyEvent",
                json!({
                    "type": "char",
                    "text": s,
                    "unmodifiedText": s
                }),
                8.0,
            )
            .await
            .is_err()
        {
            return false;
        }
        tokio::time::sleep(jitter_ms(35, 95)).await;
    }
    tokio::time::sleep(jitter_ms(480, 980)).await;
    true
}

pub async fn auto_login_profile(
    handle: &BrowserHandle,
    email: &str,
    otp_url: &str,
    otp_pin: &str,
) -> Result<AutoLoginOutcome, MuseDriverError> {
    let clean_email = email.trim().to_ascii_lowercase();
    let cdp = open_page_cdp(handle.cdp_port).await?;

    let mut snap = read_dom_snapshot(&cdp).await;
    let url0 = snap.get("url").and_then(|v| v.as_str()).unwrap_or("");
    if !url0.contains("muse.ai") && !url0.contains("auth.meta.com") {
        let _ = cdp
            .call("Page.navigate", json!({"url": MUSE_NEW_URL}), 15.0)
            .await;
        tokio::time::sleep(jitter_ms(3000, 4400)).await;
        snap = read_dom_snapshot(&cdp).await;
    }

    for _ in 0..15 {
        let url_now = snap.get("url").and_then(|v| v.as_str()).unwrap_or("");
        let body_now = snap.get("body").and_then(|v| v.as_str()).unwrap_or("");
        if is_human_checkpoint(url_now, body_now) {
            cdp.close().await;
            return Ok(AutoLoginOutcome {
                profile_state: "needs_manual_action".to_string(),
                display_name: String::new(),
                cookies: HashMap::new(),
                cookie_expires: HashMap::new(),
                quota: None,
                error: "Cần xác minh con người trên Meta/Muse".to_string(),
            });
        }
        if url_now.contains("muse.ai") && snap.get("hasComposer").and_then(|v| v.as_bool()) == Some(true) {
            let (cookies, expires, disp) = read_profile_cookies_and_identity(&cdp).await;
            if cookies.contains_key("hatch_sess") && cookies.contains_key("hatch_native_auth_device") {
                let quota = read_usage_quota_from_page(&cdp).await;
                cdp.close().await;
                return Ok(AutoLoginOutcome {
                    profile_state: "active".to_string(),
                    display_name: disp,
                    cookies,
                    cookie_expires: expires,
                    quota: Some(quota),
                    error: String::new(),
                });
            }
        }
        let has_inputs = snap
            .get("inputs")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        if has_inputs || url_now.contains("auth.meta.com") {
            break;
        }
        tokio::time::sleep(jitter_ms(1100, 1700)).await;
        snap = read_dom_snapshot(&cdp).await;
    }

    if snap.get("url").and_then(|v| v.as_str()).unwrap_or("").contains("muse.ai") {
        if let Ok(pst) = cdp.call_muse("domPageState", json!([]), 10.0).await {
            if pst.get("hasInput").and_then(|v| v.as_bool()) == Some(false) {
                let low_head = pst.get("head").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
                if low_head.contains("not available in your country")
                    || low_head.contains("unsupported region")
                    || low_head.contains("unavailable in your region")
                {
                    cdp.close().await;
                    return Ok(AutoLoginOutcome {
                        profile_state: "error".to_string(),
                        display_name: String::new(),
                        cookies: HashMap::new(),
                        cookie_expires: HashMap::new(),
                        quota: None,
                        error: "muse.ai chặn vùng mạng hiện tại (bật VPN US)".to_string(),
                    });
                }
            }
        }
    }

    if clean_email.is_empty() || otp_url.trim().is_empty() {
        cdp.close().await;
        return Ok(AutoLoginOutcome {
            profile_state: "needs_manual_action".to_string(),
            display_name: String::new(),
            cookies: HashMap::new(),
            cookie_expires: HashMap::new(),
            quota: None,
            error: "Chưa cấu hình email hoặc link OTP".to_string(),
        });
    }

    let mut baseline = fetch_otp_snapshot(&clean_email, otp_url, otp_pin)
        .await
        .unwrap_or_default();
    let mut otp_submitted = false;
    let mut email_submitted = false;

    for _ in 0..32 {
        snap = read_dom_snapshot(&cdp).await;
        let url_now = snap.get("url").and_then(|v| v.as_str()).unwrap_or("");
        let body_now = snap.get("body").and_then(|v| v.as_str()).unwrap_or("");
        if is_human_checkpoint(url_now, body_now) {
            cdp.close().await;
            return Ok(AutoLoginOutcome {
                profile_state: "needs_manual_action".to_string(),
                display_name: String::new(),
                cookies: HashMap::new(),
                cookie_expires: HashMap::new(),
                quota: None,
                error: "Gặp xác minh con người - bấm Hiện cửa sổ để xử lý".to_string(),
            });
        }

        if url_now.contains("muse.ai") && snap.get("hasComposer").and_then(|v| v.as_bool()) == Some(true) {
            let (cookies, expires, disp) = read_profile_cookies_and_identity(&cdp).await;
            if cookies.contains_key("hatch_sess") {
                tokio::time::sleep(jitter_ms(1100, 1600)).await;
                let quota = read_usage_quota_from_page(&cdp).await;
                cdp.close().await;
                return Ok(AutoLoginOutcome {
                    profile_state: "active".to_string(),
                    display_name: disp,
                    cookies,
                    cookie_expires: expires,
                    quota: Some(quota),
                    error: String::new(),
                });
            }
        }

        let empty_inputs = Vec::new();
        let inputs = snap.get("inputs").and_then(|v| v.as_array()).unwrap_or(&empty_inputs);
        let body_low = body_now.to_ascii_lowercase();
        let single_digit_boxes = inputs
            .iter()
            .filter(|inp| inp.get("maxLength").and_then(|v| v.as_i64()) == Some(1))
            .count();
        let is_code_screen = inputs.iter().any(|inp| {
            let aria = inp.get("aria").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            let ph = inp.get("placeholder").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            let ac = inp.get("autocomplete").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            let im = inp.get("inputMode").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            aria.contains("code")
                || aria.contains("otp")
                || aria.contains("pin")
                || ph.contains("code")
                || ph.contains("otp")
                || ac == "one-time-code"
                || (im == "numeric" && !inputs.is_empty())
        }) || single_digit_boxes >= 4
            || body_low.contains("resend code")
            || body_low.contains("confirmation code")
            || body_low.contains("verification code")
            || body_low.contains("enter the code")
            || body_low.contains("6-digit")
            || body_low.contains("we sent a code");

        if is_code_screen && !otp_submitted {
            let code = match poll_fresh_otp(&clean_email, otp_url, otp_pin, &baseline, 55.0).await {
                Ok(c) => c,
                Err(e) => {
                    cdp.close().await;
                    return Ok(AutoLoginOutcome {
                        profile_state: "error".to_string(),
                        display_name: String::new(),
                        cookies: HashMap::new(),
                        cookie_expires: HashMap::new(),
                        quota: None,
                        error: e,
                    });
                }
            };
            let ok_fill = type_into_react_input(
                &cdp,
                r#"document.querySelector('input[autocomplete="one-time-code"], input[aria-label*="code" i], input[placeholder*="code" i], input[inputmode="numeric"], input[maxlength="1"], input[type="tel"], input[type="text"]')"#,
                &code,
            )
            .await;
            if !ok_fill {
                cdp.close().await;
                return Ok(AutoLoginOutcome {
                    profile_state: "error".to_string(),
                    display_name: String::new(),
                    cookies: HashMap::new(),
                    cookie_expires: HashMap::new(),
                    quota: None,
                    error: "Không tìm thấy ô nhập mã OTP".to_string(),
                });
            }
            if !click_button_matching(&cdp, "/^(Continue|Next|Submit|Verify|Confirm)$/i").await {
                for ev_type in ["keyDown", "keyUp"] {
                    let _ = cdp
                        .call(
                            "Input.dispatchKeyEvent",
                            json!({
                                "type": ev_type,
                                "windowsVirtualKeyCode": 13,
                                "key": "Enter",
                                "code": "Enter"
                            }),
                            5.0,
                        )
                        .await;
                }
            }
            otp_submitted = true;
            tokio::time::sleep(jitter_ms(3000, 4400)).await;
            continue;
        }

        if body_low.contains("save your login info") {
            click_button_matching(&cdp, "/^(Save|Not now)$/i").await;
            tokio::time::sleep(jitter_ms(2600, 3800)).await;
            continue;
        }

        let has_email_input = inputs.iter().any(|inp| {
            let tp = inp.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let aria = inp.get("aria").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            let ph = inp.get("placeholder").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            let ac = inp.get("autocomplete").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            (tp == "text" || tp == "email")
                && (ph.contains("email")
                    || aria.contains("email")
                    || ph.contains("mobile")
                    || ac.contains("username")
                    || ac.contains("email"))
        });
        if has_email_input && !email_submitted {
            if let Ok(fresh_base) = fetch_otp_snapshot(&clean_email, otp_url, otp_pin).await {
                baseline = fresh_base;
            }
            let ok_em = type_into_react_input(
                &cdp,
                r#"document.querySelector('input[type="email"], input[placeholder*="email" i], input[aria-label*="email" i], input[autocomplete*="username" i], input[type="text"]')"#,
                &clean_email,
            )
            .await;
            if !ok_em {
                cdp.close().await;
                return Ok(AutoLoginOutcome {
                    profile_state: "error".to_string(),
                    display_name: String::new(),
                    cookies: HashMap::new(),
                    cookie_expires: HashMap::new(),
                    quota: None,
                    error: "Không tìm thấy ô nhập email".to_string(),
                });
            }
            if !click_button_matching(&cdp, "/^(Continue|Next|Log in|Submit)$/i").await {
                for ev_type in ["keyDown", "keyUp"] {
                    let _ = cdp
                        .call(
                            "Input.dispatchKeyEvent",
                            json!({
                                "type": ev_type,
                                "windowsVirtualKeyCode": 13,
                                "key": "Enter",
                                "code": "Enter"
                            }),
                            5.0,
                        )
                        .await;
                }
            }
            email_submitted = true;
            tokio::time::sleep(jitter_ms(2600, 3800)).await;
            continue;
        }

        if !has_email_input && !is_code_screen {
            if click_button_matching(&cdp, "/use mobile number or email address|use phone or email|continue with email/i").await {
                tokio::time::sleep(jitter_ms(1400, 2200)).await;
                continue;
            }
            if click_button_matching(&cdp, "/use another account/i").await {
                tokio::time::sleep(jitter_ms(1400, 2200)).await;
                continue;
            }
            if (url_now.contains("muse.ai") && (email_submitted || otp_submitted || inputs.is_empty()))
                && click_button_matching(&cdp, "/^(Continue|Accept|Agree|Get started|Next|Skip|Log in)$/i").await
            {
                tokio::time::sleep(jitter_ms(2000, 3000)).await;
                continue;
            }
        }
        if otp_submitted && click_button_matching(&cdp, "/^(Continue|Next|Submit)$/i").await {
            tokio::time::sleep(jitter_ms(2000, 3000)).await;
            continue;
        }

        tokio::time::sleep(jitter_ms(1100, 1700)).await;
    }

    cdp.close().await;
    Ok(AutoLoginOutcome {
        profile_state: "needs_manual_action".to_string(),
        display_name: String::new(),
        cookies: HashMap::new(),
        cookie_expires: HashMap::new(),
        quota: None,
        error: "Chưa hoàn tất đăng nhập tự động - hãy bấm Hiện cửa sổ".to_string(),
    })
}

pub fn build_cdp_cookie_params(
    cookies: &HashMap<String, String>,
    cookie_expires: &HashMap<String, i64>,
    now_sec: i64,
) -> Vec<Value> {
    let mut out = Vec::new();
    for (name, value) in cookies {
        let clean_name = name.trim();
        if clean_name.is_empty() || value.is_empty() {
            continue;
        }
        let raw_exp = cookie_expires.get(name).copied().unwrap_or(0);
        let expires = if raw_exp > now_sec + 3600 {
            raw_exp as f64
        } else {
            (now_sec + 30 * 86_400) as f64
        };
        let is_host_prefix = clean_name.starts_with("__Host-");
        out.push(json!({
            "url": "https://muse.ai/",
            "name": clean_name,
            "value": value,
            "path": "/",
            "secure": true,
            "httpOnly": clean_name == "hatch_sess" || is_host_prefix,
            "expires": expires,
        }));
    }
    out
}

async fn wait_document_ready(cdp: &CdpSession, timeout: Duration, settle_ms: u64) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if matches!(
            cdp.eval_js("document.readyState", 5.0)
                .await
                .ok()
                .and_then(|v| v.as_str().map(|s| s == "complete")),
            Some(true)
        ) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    tokio::time::sleep(Duration::from_millis(settle_ms)).await;
}

pub async fn inject_profile_cookies(
    handle: &BrowserHandle,
    cookies: &HashMap<String, String>,
    cookie_expires: &HashMap<String, i64>,
    force: bool,
) -> Result<(), MuseDriverError> {
    let Some(expected_sess) = cookies.get("hatch_sess").filter(|v| !v.is_empty()) else {
        return Ok(());
    };
    let cdp = open_page_cdp(handle.cdp_port).await?;
    if !force {
        if let Ok(raw) = cdp
            .call("Network.getCookies", json!({"urls": ["https://muse.ai"]}), 10.0)
            .await
        {
            let matched = raw
                .get("cookies")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter().any(|item| {
                        item.get("name").and_then(|v| v.as_str()) == Some("hatch_sess")
                            && item.get("value").and_then(|v| v.as_str()) == Some(expected_sess.as_str())
                    })
                })
                .unwrap_or(false);
            if matched {
                cdp.close().await;
                return Ok(());
            }
        }
    }
    let now_sec = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let params = build_cdp_cookie_params(cookies, cookie_expires, now_sec);
    if params.is_empty() {
        cdp.close().await;
        return Ok(());
    }
    let _ = cdp.call("Network.enable", json!({}), 5.0).await;
    if let Err(err) = cdp
        .call("Network.setCookies", json!({"cookies": params}), 10.0)
        .await
    {
        cdp.close().await;
        return Err(err);
    }
    let _ = cdp
        .call("Page.navigate", json!({"url": MUSE_NEW_URL}), 15.0)
        .await;
    wait_document_ready(&cdp, Duration::from_secs(8), 800).await;
    cdp.close().await;
    Ok(())
}

pub async fn check_manual_login_settled(handle: &BrowserHandle) -> Option<AutoLoginOutcome> {
    let Ok(cdp) = open_page_cdp(handle.cdp_port).await else {
        return None;
    };
    let snap = read_dom_snapshot(&cdp).await;
    let url_now = snap.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let body_now = snap.get("body").and_then(|v| v.as_str()).unwrap_or("");
    if is_human_checkpoint(url_now, body_now) {
        cdp.close().await;
        return None;
    }
    if url_now.contains("muse.ai") && snap.get("hasComposer").and_then(|v| v.as_bool()) == Some(true) {
        let (cookies, expires, disp) = read_profile_cookies_and_identity(&cdp).await;
        if cookies.contains_key("hatch_sess") {
            let quota = read_usage_quota_from_page(&cdp).await;
            cdp.close().await;
            return Some(AutoLoginOutcome {
                profile_state: "active".to_string(),
                display_name: disp,
                cookies,
                cookie_expires: expires,
                quota: Some(quota),
                error: String::new(),
            });
        }
    }
    cdp.close().await;
    None
}

#[derive(Debug, Clone)]
struct ParsedRefImage {
    mime: String,
    filename: String,
    b64: String,
    bytes: Vec<u8>,
}

fn parse_reference_data_urls(refs: &[String]) -> Result<Vec<ParsedRefImage>, MuseDriverError> {
    let mut out = Vec::new();
    for raw in refs.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let Some(rest) = raw.strip_prefix("data:") else {
            continue;
        };
        let Some((meta, b64)) = rest.split_once(";base64,") else {
            continue;
        };
        let mut meta_parts = meta.split(';');
        let mime_part = meta_parts
            .next()
            .unwrap_or("image/png")
            .trim()
            .to_ascii_lowercase();
        let custom_name = meta_parts.find_map(|part| {
            let trimmed = part.trim();
            trimmed
                .strip_prefix("name=")
                .or_else(|| trimmed.strip_prefix("NAME="))
                .map(|v| v.trim())
        });
        let ext = if mime_part.contains("video/mp4") {
            "mp4"
        } else if mime_part.contains("video/webm") {
            "webm"
        } else if mime_part.contains("video/quicktime") {
            "mov"
        } else if mime_part.contains("text/plain") {
            "txt"
        } else if mime_part.contains("jpeg") || mime_part.contains("jpg") {
            "jpg"
        } else if mime_part.contains("webp") {
            "webp"
        } else {
            "png"
        };
        let clean_b64: String = b64.trim().chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = BASE64
            .decode(&clean_b64)
            .map_err(|e| MuseDriverError::new(format!("Tệp tham chiếu base64 lỗi: {e}"), "bad_ref_image", 400))?;
        let mime = if mime_part.is_empty() {
            format!("image/{ext}")
        } else {
            mime_part
        };
        let idx = out.len();
        let sanitized_name = custom_name
            .map(|n| {
                n.chars()
                    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
                    .take(64)
                    .collect::<String>()
            })
            .filter(|n| !n.is_empty() && !n.starts_with('.'));
        let filename = match sanitized_name {
            Some(n) if n.to_ascii_lowercase().ends_with(&format!(".{ext}")) => n,
            Some(n) => format!("{n}.{ext}"),
            None => format!("ref_{idx}.{ext}"),
        };
        out.push(ParsedRefImage {
            mime,
            filename,
            b64: clean_b64,
            bytes,
        });
    }
    Ok(out)
}

pub fn sanitize_muse_thread_url(raw: &str) -> String {
    let base = raw
        .trim()
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/');
    let Some(slug) = base.strip_prefix("https://muse.ai/thread/") else {
        return String::new();
    };
    if slug.is_empty()
        || slug.eq_ignore_ascii_case("new")
        || !slug
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return String::new();
    }
    base.to_string()
}

async fn await_thread_surface(
    cdp: &CdpSession,
    target_url: &str,
    require_existing: bool,
    timeout_sec: f64,
) -> Result<bool, MuseDriverError> {
    let _ = cdp.call_muse("domCloseQuotaDialog", json!([]), 8.0).await;
    let need_nav = if require_existing {
        let cur = cdp
            .call_muse("domPageState", json!([]), 8.0)
            .await
            .unwrap_or_else(|_| json!({}));
        let cur_href = cur.get("href").and_then(|v| v.as_str()).unwrap_or("");
        sanitize_muse_thread_url(cur_href) != target_url
    } else {
        true
    };
    if need_nav {
        cdp.call("Page.navigate", json!({"url": target_url}), 15.0)
            .await?;
    }
    let nav_start = Instant::now();
    let deadline = nav_start + Duration::from_secs_f64(timeout_sec);
    let mut wake_at: Option<Instant> = None;
    let mut ready_on_target = false;
    let mut last_vm_conn = false;

    while Instant::now() < deadline {
        tokio::time::sleep(jitter_ms(380, 620)).await;
        let st = cdp
            .call_muse("domPageState", json!([]), 10.0)
            .await
            .unwrap_or_else(|_| json!({}));
        let url_now = st.get("href").and_then(|v| v.as_str()).unwrap_or("");
        let path = st.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let head = st.get("head").and_then(|v| v.as_str()).unwrap_or("");
        if is_human_checkpoint(url_now, head) {
            return Err(MuseDriverError::new(
                "Tài khoản gặp xác minh con người - bấm Hiện cửa sổ để hoàn tất",
                "upstream_auth_error",
                401,
            ));
        }
        let has_input = st.get("hasInput").and_then(|v| v.as_bool()).unwrap_or(false);
        if !has_input {
            let low = head.to_ascii_lowercase();
            if low.contains("not available in your country")
                || low.contains("unsupported region")
                || low.contains("unavailable in your region")
            {
                return Err(MuseDriverError::new(
                    "muse.ai chặn vùng mạng (kiểm tra VPN US)",
                    "upstream_region_blocked",
                    403,
                ));
            }
            if url_now.contains("auth.meta.com")
                || low.contains("log in")
                || low.contains("sign in")
                || low.contains("use another account")
            {
                return Err(MuseDriverError::new(
                    "Phiên muse.ai hết hạn - cần đăng nhập lại",
                    "upstream_auth_error",
                    401,
                ));
            }
            continue;
        }
        let ready = st.get("ready").and_then(|v| v.as_bool()).unwrap_or(false);
        let connecting = st.get("connecting").and_then(|v| v.as_bool()).unwrap_or(false);
        let warming = st.get("warmingUp").and_then(|v| v.as_bool()).unwrap_or(false);
        let idle_vm = st.get("idleVm").and_then(|v| v.as_bool()).unwrap_or(false);
        let vm_conn = st.get("vmConnected").and_then(|v| v.as_bool()).unwrap_or(false);
        last_vm_conn = vm_conn;

        if require_existing
            && ready
            && path == "/thread/new"
            && nav_start.elapsed() > Duration::from_millis(1500)
        {
            return Ok(false);
        }
        let path_ok = if require_existing {
            path.starts_with("/thread/") && path != "/thread/new"
        } else {
            path == "/thread/new"
        };
        if (ready && path_ok)
            || (wake_at.is_some_and(|w| w.elapsed() > Duration::from_secs(18))
                && idle_vm
                && !warming
                && has_input
                && path_ok)
        {
            ready_on_target = true;
            break;
        }
        if wake_at.is_none() && connecting && nav_start.elapsed() > Duration::from_millis(2500) {
            wake_at = Some(Instant::now());
            if let Ok(wake) = cdp.call_muse("domRenewSessionInPage", json!([]), 10.0).await {
                let status = wake.get("status").and_then(|v| v.as_u64()).unwrap_or(200);
                if status == 401 || status == 403 {
                    return Err(MuseDriverError::new(
                        "Phiên muse.ai hết hạn khi đánh thức VM",
                        "upstream_auth_error",
                        status as u16,
                    ));
                }
            }
        }
    }
    if !ready_on_target {
        if require_existing {
            return Ok(false);
        }
        return Err(MuseDriverError::new(
            "Trang muse.ai chưa sẵn sàng để sinh media",
            "cdp_page_not_ready",
            502,
        ));
    }

    let vm_start = Instant::now();
    let vm_deadline = vm_start + Duration::from_secs(20);
    let mut vm_connected = last_vm_conn;
    while !vm_connected && Instant::now() < vm_deadline {
        if wake_at.is_none() && vm_start.elapsed() > Duration::from_secs(3) {
            wake_at = Some(Instant::now());
            if let Ok(wake) = cdp.call_muse("domRenewSessionInPage", json!([]), 10.0).await {
                let status = wake.get("status").and_then(|v| v.as_u64()).unwrap_or(200);
                if status == 401 || status == 403 {
                    return Err(MuseDriverError::new(
                        "Phiên muse.ai hết hạn khi đánh thức VM",
                        "upstream_auth_error",
                        status as u16,
                    ));
                }
            }
        }
        tokio::time::sleep(jitter_ms(380, 620)).await;
        if let Ok(st) = cdp.call_muse("domPageState", json!([]), 10.0).await {
            vm_connected = st.get("vmConnected").and_then(|v| v.as_bool()).unwrap_or(false);
        }
    }
    let _ = cdp.call_muse("domCloseQuotaDialog", json!([]), 8.0).await;
    let _ = cdp.call_muse("domResetCapturedMedia", json!([]), 5.0).await;
    tokio::time::sleep(jitter_ms(900, 1850)).await;
    Ok(true)
}

async fn ensure_ready_thread(cdp: &CdpSession, timeout_sec: f64) -> Result<(), MuseDriverError> {
    let _ = await_thread_surface(cdp, MUSE_NEW_URL, false, timeout_sec).await?;
    Ok(())
}

async fn ensure_existing_thread(
    cdp: &CdpSession,
    thread_url: &str,
    timeout_sec: f64,
) -> Result<bool, MuseDriverError> {
    let clean = sanitize_muse_thread_url(thread_url);
    if clean.is_empty() {
        return Ok(false);
    }
    await_thread_surface(cdp, &clean, true, timeout_sec).await
}

async fn attach_reference_files(cdp: &CdpSession, refs: &[String]) -> Result<(), MuseDriverError> {
    let parsed = parse_reference_data_urls(refs)?;
    if parsed.is_empty() {
        return Ok(());
    }
    let tmp_dir = tempfile::Builder::new()
        .prefix("mppm-cmp-")
        .tempdir()
        .map_err(|e| MuseDriverError::new(e.to_string(), "tempdir_error", 500))?;
    let mut tmp_paths = Vec::with_capacity(parsed.len());
    let mut dom_items = Vec::with_capacity(parsed.len());
    for item in &parsed {
        let out = tmp_dir.path().join(&item.filename);
        fs::write(&out, &item.bytes)
            .map_err(|e| MuseDriverError::new(e.to_string(), "write_ref_error", 500))?;
        tmp_paths.push(out.to_string_lossy().to_string());
        dom_items.push(json!({
            "b64": item.b64,
            "mime": item.mime,
            "filename": item.filename,
        }));
    }

    let mut obj_id = String::new();
    let find_deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < find_deadline {
        if let Ok(eval_res) = cdp
            .call(
                "Runtime.evaluate",
                json!({
                    "expression": r#"(() => {
                      return Array.from(document.querySelectorAll('input[type="file"]'))
                        .find(el => !el.closest('[role="dialog"], [aria-modal="true"]'))
                        || document.querySelector('input[type="file"]');
                    })()"#,
                    "returnByValue": false,
                }),
                10.0,
            )
            .await
        {
            if let Some(oid) = eval_res
                .get("result")
                .and_then(|r| r.get("objectId"))
                .and_then(|s| s.as_str())
            {
                if !oid.is_empty() {
                    obj_id = oid.to_string();
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    // Pass Runtime objectId directly because DOM.requestNode fails with nodeId=0 without DOM.getDocument.
    tokio::time::sleep(jitter_ms(350, 750)).await;
    let mut attached = false;
    if !obj_id.is_empty() {
        attached = cdp
            .call(
                "DOM.setFileInputFiles",
                json!({"objectId": obj_id, "files": tmp_paths}),
                20.0,
            )
            .await
            .is_ok();
    }
    if !attached {
        if let Ok(dom_res) = cdp
            .call_muse("domAttachFiles", json!([dom_items.clone()]), 15.0)
            .await
        {
            attached = dom_res.get("ok").and_then(|b| b.as_bool()) == Some(true);
        }
    }
    if !attached {
        return Err(MuseDriverError::new(
            "Không tìm thấy input đính kèm tệp trên muse.ai",
            "no_file_input",
            502,
        ));
    }

    let has_video = parsed.iter().any(|p| p.mime.starts_with("video/"));
    let wait_start = Instant::now();
    let wait_deadline = wait_start + Duration::from_secs(if has_video { 45 } else { 20 });
    let mut reattached = false;
    while Instant::now() < wait_deadline {
        tokio::time::sleep(jitter_ms(320, 520)).await;
        let att = cdp
            .call_muse("domComposerAttachmentState", json!([]), 8.0)
            .await
            .unwrap_or_else(|_| json!({}));
        let cnt = att.get("previewCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let uploading = att.get("uploading").and_then(|v| v.as_bool()).unwrap_or(false);
        if cnt >= parsed.len() && !uploading {
            tokio::time::sleep(jitter_ms(1800, 3100)).await;
            return Ok(());
        }
        if !reattached && cnt == 0 && wait_start.elapsed() >= Duration::from_secs(5) {
            reattached = true;
            let _ = cdp
                .call_muse("domAttachFiles", json!([dom_items.clone()]), 15.0)
                .await;
        }
    }
    tokio::time::sleep(jitter_ms(1800, 3100)).await;
    Ok(())
}

async fn send_prompt_cdp(cdp: &CdpSession, prompt: &str) -> Result<(), MuseDriverError> {
    tokio::time::sleep(jitter_ms(300, 650)).await;
    let filled = cdp.call_muse("domFillText", json!([prompt]), 12.0).await?;
    if filled.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let err = filled.get("err").and_then(|v| v.as_str()).unwrap_or("");
        return Err(MuseDriverError::new(
            format!("Không nhập được prompt vào muse.ai: {err}"),
            "prompt_fill_failed",
            502,
        ));
    }
    tokio::time::sleep(jitter_ms(850, 1750)).await;
    let deadline = Instant::now() + Duration::from_secs(12);
    while Instant::now() < deadline {
        let res = cdp
            .call_muse("domClickSend", json!([]), 8.0)
            .await
            .unwrap_or(Value::Null);
        if res.as_str() == Some("clicked") {
            return Ok(());
        }
        tokio::time::sleep(jitter_ms(280, 480)).await;
    }
    let _ = cdp.call_muse("domSubmitEnter", json!([]), 8.0).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let empty = cdp
        .call_muse("domIsInputEmpty", json!([]), 8.0)
        .await
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !empty {
        return Err(MuseDriverError::new(
            "Không tìm thấy nút Gửi trên muse.ai",
            "send_failed",
            502,
        ));
    }
    Ok(())
}

async fn upgrade_video_from_viewer(cdp: &CdpSession) -> Option<Value> {
    let opened = cdp
        .call_muse("domOpenVideoViewer", json!([]), 8.0)
        .await
        .ok()
        .and_then(|v| v.as_str().map(|s| s == "clicked"))
        .unwrap_or(false);
    if !opened {
        return None;
    }
    let mut picked: Option<Value> = None;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if let Ok(found) = cdp.call_muse("domViewerVideo", json!([]), 8.0).await {
            let src = found.get("src").and_then(|v| v.as_str()).unwrap_or("");
            let vw = found.get("w").and_then(|v| v.as_u64()).unwrap_or(0);
            let vh = found.get("h").and_then(|v| v.as_u64()).unwrap_or(0);
            if !src.is_empty() {
                picked = Some(json!({
                    "src": src,
                    "kind": "video",
                    "w": vw,
                    "h": vh,
                }));
                break;
            }
        }
    }
    let _ = cdp.call_muse("domCloseFullresViewer", json!([]), 5.0).await;
    picked
}

async fn probe_media(
    cdp: &CdpSession,
    kind: &str,
    base_atts: usize,
    base_perf: usize,
    allow_click: bool,
) -> Option<Value> {
    if kind == "video" {
        if let Some(viewer_vid) = upgrade_video_from_viewer(cdp).await {
            return Some(viewer_vid);
        }
    }
    let shared = shared_muse_js();
    let pre = cdp
        .call_muse("domLastBubbleMedia", json!([kind, base_perf]), 12.0)
        .await
        .ok()?;
    let links_json = serde_json::to_string(pre.get("links").unwrap_or(&json!([]))).ok()?;
    let kind_json = serde_json::to_string(kind).ok()?;
    let pick_expr = format!("(() => {{ {shared}; return pickMediaUrl({links_json}, {kind_json}); }})()");
    if let Ok(url_val) = cdp.eval_js(&pick_expr, 10.0).await {
        if let Some(u) = url_val.as_str() {
            if !u.is_empty() {
                return Some(json!({"src": u, "w": 0, "h": 0}));
            }
        }
    }

    let _ = cdp
        .call_muse("domHydratePendingVideo", json!([base_atts, allow_click]), 12.0)
        .await;
    tokio::time::sleep(Duration::from_millis(2200)).await;

    if let Ok(st2) = cdp.call_muse("domChatState", json!([]), 12.0).await {
        if let Some(atts) = st2.get("attachments").and_then(|v| v.as_array()) {
            for att in atts.iter().skip(base_atts) {
                let att_kind = att.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                let att_src = att.get("src").and_then(|v| v.as_str()).unwrap_or("");
                if att_kind == kind && !att_src.is_empty() {
                    return Some(att.clone());
                }
            }
        }
    }

    let post = cdp
        .call_muse("domLastBubbleMedia", json!([kind, base_perf]), 12.0)
        .await
        .ok()?;
    let post_links_json = serde_json::to_string(post.get("links").unwrap_or(&json!([]))).ok()?;
    let post_expr =
        format!("(() => {{ {shared}; return pickMediaUrl({post_links_json}, {kind_json}); }})()");
    if let Ok(url_val) = cdp.eval_js(&post_expr, 10.0).await {
        if let Some(u) = url_val.as_str() {
            if !u.is_empty() {
                return Some(json!({"src": u, "w": 0, "h": 0}));
            }
        }
    }
    None
}

pub async fn run_media_over_cdp<F>(
    handle: &BrowserHandle,
    kind: &str,
    prompt: &str,
    size: &str,
    duration: Value,
    refs: &[String],
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<MediaOutput, MuseDriverError>
where
    F: FnMut(u8),
{
    let timeout_sec = if kind == "video" { 500.0 } else { 240.0 };
    let grace_sec = if kind == "video" { 20.0 } else { 8.0 };

    let cdp = open_page_cdp(handle.cdp_port).await?;
    let res = run_media_inner(
        &cdp,
        kind,
        prompt,
        size,
        duration,
        refs,
        timeout_sec,
        grace_sec,
        cancel_flag,
        &mut on_progress,
    )
    .await;
    cdp.close().await;
    res
}

#[allow(clippy::too_many_arguments)]
async fn run_media_inner<F>(
    cdp: &CdpSession,
    kind: &str,
    prompt: &str,
    size: &str,
    duration: Value,
    refs: &[String],
    timeout_sec: f64,
    grace_sec: f64,
    cancel_flag: &AtomicBool,
    on_progress: &mut F,
) -> Result<MediaOutput, MuseDriverError>
where
    F: FnMut(u8),
{
    ensure_ready_thread(cdp, 75.0).await?;
    let shared = shared_muse_js();
    let prompt_json = serde_json::to_string(prompt).unwrap_or_else(|_| "\"\"".to_string());
    let kind_json = serde_json::to_string(kind).unwrap_or_else(|_| "\"video\"".to_string());
    let size_json = serde_json::to_string(size).unwrap_or_else(|_| "\"\"".to_string());
    let dur_json = serde_json::to_string(&duration).unwrap_or_else(|_| "null".to_string());
    let build_expr = format!(
        "(() => {{ {shared}; return buildMediaPrompt({prompt_json}, {kind_json}, {size_json}, {dur_json}); }})()"
    );
    let shared_prompt = cdp
        .eval_js(&build_expr, 10.0)
        .await
        .ok()
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .unwrap_or_else(|| prompt.to_string());

    let base = cdp
        .call_muse("domChatState", json!([]), 12.0)
        .await
        .unwrap_or_else(|_| json!({}));
    attach_reference_files(cdp, refs).await?;
    send_prompt_cdp(cdp, &shared_prompt).await?;

    let mut base_count = base.get("agentCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let mut base_atts = base
        .get("attachments")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let mut base_perf = base.get("perfCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let mut started_at = Instant::now();
    let mut still_sending_since: Option<Instant> = None;
    let mut pending_since: Option<Instant> = None;
    let mut text_done_at: Option<Instant> = None;
    let mut retried_delivery = false;
    let mut retried_missing = false;
    let mut overload_retries = 0usize;
    let mut asked = false;
    let mut probed_text_reply = false;
    let mut empty_bubble_since: Option<Instant> = None;
    let mut hydrate_idx = 0usize;
    let chosen_att: Value;

    loop {
        if cancel_flag.load(Ordering::Relaxed) {
            let _ = cdp.call_muse("domClickStop", json!([]), 5.0).await;
            return Err(MuseDriverError::new("Đã hủy tác vụ", "cancelled", 499));
        }
        let elapsed = started_at.elapsed().as_secs_f64();
        if elapsed >= timeout_sec {
            return Err(MuseDriverError::new(
                format!("Sinh {kind} trên muse.ai quá thời gian chờ"),
                "timeout",
                504,
            ));
        }
        on_progress(((elapsed / timeout_sec) * 100.0).min(95.0) as u8);

        tokio::time::sleep(jitter_ms(1100, 1750)).await;
        let st = cdp
            .call_muse("domChatState", json!([]), 15.0)
            .await
            .unwrap_or_else(|_| json!({}));
        let last_html_json =
            serde_json::to_string(st.get("lastHtml").unwrap_or(&json!(""))).unwrap_or_else(|_| "\"\"".to_string());
        let last_text_json =
            serde_json::to_string(st.get("lastText").unwrap_or(&json!(""))).unwrap_or_else(|_| "\"\"".to_string());
        let text_expr =
            format!("(() => {{ {shared}; return htmlBubbleToText({last_html_json}, {last_text_json}); }})()");
        let clean_text = cdp
            .eval_js(&text_expr, 10.0)
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();

        let low_text = clean_text.to_ascii_lowercase();
        let tail_low = st
            .get("tail")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let generating = st.get("generating").and_then(|v| v.as_bool()).unwrap_or(false);

        if let Some(qhit) = QUOTA_TOKENS
            .iter()
            .find(|h| tail_low.contains(**h) && low_text.contains(**h))
        {
            if !generating {
                return Err(MuseDriverError::new(
                    format!("Tài khoản muse.ai hết quota ({qhit})"),
                    "upstream_quota_exhausted",
                    429,
                ));
            }
        }

        let empty_atts = Vec::new();
        let all_atts = st.get("attachments").and_then(|v| v.as_array()).unwrap_or(&empty_atts);
        let new_atts: Vec<&Value> = all_atts.iter().skip(base_atts).collect();
        if let Some(fresh) = new_atts.iter().find(|a| {
            a.get("kind").and_then(|v| v.as_str()) == Some(kind)
                && a.get("src")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
        }) {
            chosen_att = (*fresh).clone();
            break;
        }

        let has_pending = new_atts.iter().any(|a| {
            a.get("kind").and_then(|v| v.as_str()) == Some(kind)
                || a.get("tid").and_then(|v| v.as_str()).unwrap_or("").contains(kind)
        });
        let agent_cnt = st.get("agentCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let has_new_agent = agent_cnt > base_count;
        let no_prog = !has_new_agent && !has_pending;

        if st.get("stillSending").and_then(|v| v.as_bool()).unwrap_or(false) && no_prog {
            if still_sending_since.is_none() {
                still_sending_since = Some(Instant::now());
            }
        } else {
            still_sending_since = None;
        }

        let delivery_failed = st.get("deliveryFailed").and_then(|v| v.as_bool()).unwrap_or(false);
        let sending_stuck = still_sending_since
            .map(|t| t.elapsed().as_secs_f64() >= 28.0)
            .unwrap_or(false);
        if (delivery_failed && no_prog && !generating) || sending_stuck {
            let _ = cdp.call_muse("domClickStop", json!([]), 5.0).await;
            if retried_delivery {
                return Err(MuseDriverError::new(
                    "muse.ai kẹt gửi tin nhắn (Still sending)",
                    "delivery_failed",
                    502,
                ));
            }
            retried_delivery = true;
            still_sending_since = None;
            empty_bubble_since = None;
            text_done_at = None;
            pending_since = None;
            hydrate_idx = 0;
            probed_text_reply = false;
            ensure_ready_thread(cdp, 75.0).await?;
            let base2 = cdp
                .call_muse("domChatState", json!([]), 12.0)
                .await
                .unwrap_or_else(|_| json!({}));
            base_count = base2.get("agentCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            base_atts = base2
                .get("attachments")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            base_perf = base2.get("perfCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            attach_reference_files(cdp, refs).await?;
            send_prompt_cdp(cdp, &shared_prompt).await?;
            started_at = Instant::now();
            continue;
        }

        let missing_imgs = st
            .get("missingImagesReply")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if has_new_agent && missing_imgs && !generating && !refs.is_empty() {
            let _ = cdp.call_muse("domClickStop", json!([]), 5.0).await;
            if retried_missing {
                return Err(MuseDriverError::new(
                    "muse.ai không nhận được ảnh tham chiếu",
                    "missing_refs",
                    502,
                ));
            }
            retried_missing = true;
            empty_bubble_since = None;
            text_done_at = None;
            pending_since = None;
            hydrate_idx = 0;
            probed_text_reply = false;
            ensure_ready_thread(cdp, 75.0).await?;
            let base2 = cdp
                .call_muse("domChatState", json!([]), 12.0)
                .await
                .unwrap_or_else(|_| json!({}));
            base_count = base2.get("agentCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            base_atts = base2
                .get("attachments")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            base_perf = base2.get("perfCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            attach_reference_files(cdp, refs).await?;
            send_prompt_cdp(cdp, &shared_prompt).await?;
            started_at = Instant::now();
            continue;
        }

        if st.get("approval").and_then(|v| v.as_bool()).unwrap_or(false) {
            let _ = cdp.call_muse("domDenyApprovals", json!([]), 8.0).await;
            text_done_at = None;
            continue;
        }

        if no_prog && !generating {
            if elapsed > STALL_GIVE_UP_SEC
                && (tail_low.contains("still sending") || tail_low.contains("connecting..."))
            {
                return Err(MuseDriverError::new(
                    "Không gian muse.ai bị treo Connecting...",
                    "vm_stalled",
                    502,
                ));
            }
            if elapsed > 60.0 {
                return Err(MuseDriverError::new(
                    "muse.ai không bắt đầu tạo cảnh sau 60s",
                    "start_timeout",
                    504,
                ));
            }
        }

        if has_new_agent && !clean_text.is_empty() && !generating {
            let clean_json = serde_json::to_string(&clean_text).unwrap_or_else(|_| "\"\"".to_string());
            let ref_expr =
                format!("(() => {{ {shared}; return detectMediaRefusal({clean_json}, {kind_json}); }})()");
            if let Ok(refusal) = cdp.eval_js(&ref_expr, 8.0).await {
                if let Some(msg) = refusal.as_str() {
                    if !msg.is_empty() {
                        return Err(MuseDriverError::new(
                            msg.to_string(),
                            "upstream_feature_unavailable",
                            403,
                        ));
                    }
                }
            }
        }

        let retryable_failure = st
            .get("retryableFailure")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let is_transient_fail = if retryable_failure {
            true
        } else if has_new_agent && !clean_text.is_empty() && !generating {
            let clean_json =
                serde_json::to_string(&clean_text).unwrap_or_else(|_| "\"\"".to_string());
            let expr =
                format!("(() => {{ {shared}; return isTransientMediaFailure({clean_json}); }})()");
            cdp.eval_js(&expr, 8.0)
                .await
                .ok()
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        } else {
            false
        };
        if has_new_agent && !generating && !has_pending && is_transient_fail {
            if overload_retries >= 2 {
                let snip: String = clean_text.chars().take(180).collect();
                return Err(MuseDriverError::new(
                    format!("Mô hình muse.ai đang quá tải sau 2 lần tự thử lại: {snip}"),
                    "upstream_overloaded",
                    503,
                ));
            }
            let (b_min, b_max) = if overload_retries == 0 {
                (8_000_u64, 13_500)
            } else {
                (18_000_u64, 26_000)
            };
            if let Err(err) = sleep_jitter_cancellable(b_min, b_max, cancel_flag).await {
                let _ = cdp.call_muse("domClickStop", json!([]), 5.0).await;
                return Err(err);
            }
            overload_retries += 1;
            base_count = agent_cnt;
            base_atts = all_atts.len();
            base_perf = st
                .get("perfCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(base_perf as u64) as usize;
            still_sending_since = None;
            empty_bubble_since = None;
            text_done_at = None;
            pending_since = None;
            hydrate_idx = 0;
            probed_text_reply = false;
            started_at = Instant::now();
            tokio::time::sleep(jitter_ms(500, 1100)).await;
            let clicked = cdp
                .call_muse("domClickRetryGeneration", json!([]), 8.0)
                .await
                .ok()
                .and_then(|v| v.get("clicked").and_then(|b| b.as_bool()))
                .unwrap_or(false);
            if !clicked {
                send_prompt_cdp(cdp, &format!("Retry generating the {kind}.")).await?;
            }
            continue;
        }

        if has_pending {
            empty_bubble_since = None;
            text_done_at = None;
            if generating {
                pending_since = None;
                continue;
            }
            let ps = *pending_since.get_or_insert_with(Instant::now);
            let pend_elapsed = ps.elapsed().as_secs_f64();
            let delays = [1.2, 6.0, 14.0, 25.0, 40.0];
            if hydrate_idx < delays.len() && pend_elapsed >= delays[hydrate_idx] {
                let allow_click = hydrate_idx >= 1;
                hydrate_idx += 1;
                if let Some(found) = probe_media(cdp, kind, base_atts, base_perf, allow_click).await {
                    chosen_att = found;
                    break;
                }
            }
            let fs_failed = st
                .get("fsDownloadFailed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if kind == "video" && (fs_failed || pend_elapsed > 65.0) {
                return Err(MuseDriverError::new(
                    "Phiên VM muse.ai hết hạn mức tải video (Stream reset)",
                    "upstream_quota_exhausted",
                    429,
                ));
            }
            continue;
        }
        pending_since = None;

        if has_new_agent && clean_text.is_empty() && !generating {
            let ebs = *empty_bubble_since.get_or_insert_with(Instant::now);
            if ebs.elapsed().as_secs_f64() >= 5.0 {
                if let Some(found) = probe_media(cdp, kind, base_atts, base_perf, true).await {
                    chosen_att = found;
                    break;
                }
                if !asked {
                    asked = true;
                    empty_bubble_since = None;
                    text_done_at = None;
                    pending_since = None;
                    hydrate_idx = 0;
                    probed_text_reply = false;
                    base_count = agent_cnt;
                    tokio::time::sleep(jitter_ms(700, 1400)).await;
                    send_prompt_cdp(
                        cdp,
                        &format!("Please attach the final {kind} file here in the chat, as a single attachment."),
                    )
                    .await?;
                    continue;
                }
                return Err(MuseDriverError::new(
                    format!("muse.ai trả về phản hồi rỗng không có tệp {kind}"),
                    "empty_media_reply",
                    502,
                ));
            }
            continue;
        }
        empty_bubble_since = None;

        if (has_new_agent || !clean_text.is_empty()) && !generating {
            let tda = *text_done_at.get_or_insert_with(Instant::now);
            if kind == "video"
                && !probed_text_reply
                && tda.elapsed().as_secs_f64() >= 4.0
            {
                probed_text_reply = true;
                if let Some(found) = probe_media(cdp, kind, base_atts, base_perf, false).await {
                    chosen_att = found;
                    break;
                }
            }
            if tda.elapsed().as_secs_f64() >= grace_sec {
                if let Some(found) = probe_media(cdp, kind, base_atts, base_perf, true).await {
                    chosen_att = found;
                    break;
                }
                if !asked {
                    asked = true;
                    text_done_at = None;
                    pending_since = None;
                    hydrate_idx = 0;
                    probed_text_reply = false;
                    base_count = agent_cnt;
                    tokio::time::sleep(jitter_ms(700, 1400)).await;
                    send_prompt_cdp(
                        cdp,
                        &format!("Please attach the final {kind} file here in the chat, as a single attachment."),
                    )
                    .await?;
                    continue;
                }
                let snip: String = clean_text.chars().take(200).collect();
                return Err(MuseDriverError::new(
                    format!("muse.ai chỉ trả lời chữ mà không xuất {kind}: {snip}"),
                    "text_only_reply",
                    502,
                ));
            }
        } else {
            text_done_at = None;
        }
    }

async fn upgrade_image_to_fullres(cdp: &CdpSession, preview_att: &Value) -> (bool, Option<Value>) {
    let opened = cdp
        .call_muse("domOpenFullresPreview", json!([]), 8.0)
        .await
        .ok()
        .and_then(|v| v.as_str().map(|s| s == "clicked"))
        .unwrap_or(false);
    if !opened {
        return (false, None);
    }
    let pw = preview_att.get("w").and_then(|v| v.as_u64()).unwrap_or(0);
    let ph = preview_att.get("h").and_then(|v| v.as_u64()).unwrap_or(0);
    let preview_area = pw.saturating_mul(ph);
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if let Ok(found) = cdp.call_muse("domViewerFullresImg", json!([]), 8.0).await {
            let src = found.get("src").and_then(|v| v.as_str()).unwrap_or("");
            let fw = found.get("w").and_then(|v| v.as_u64()).unwrap_or(0);
            let fh = found.get("h").and_then(|v| v.as_u64()).unwrap_or(0);
            if !src.is_empty() && fw.saturating_mul(fh) > preview_area {
                return (true, Some(found));
            }
        }
    }
    (true, None)
}

    let chosen_src = chosen_att
        .get("src")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut final_att = chosen_att.clone();
    let mut dl = json!({});
    let mut viewer_opened = false;
    if kind == "image" {
        let (opened, full_att) = upgrade_image_to_fullres(cdp, &chosen_att).await;
        viewer_opened = opened;
        if let Some(fa) = full_att {
            if let Some(full_src) = fa.get("src").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let full_dl = cdp
                    .call_muse("domFetchAsBase64", json!([full_src, kind]), 110.0)
                    .await
                    .unwrap_or_else(|_| json!({}));
                if full_dl.get("ok").and_then(|v| v.as_bool()) == Some(true)
                    && !full_dl.get("b64").and_then(|v| v.as_str()).unwrap_or("").is_empty()
                {
                    dl = full_dl;
                    final_att = fa;
                }
            }
        }
    }
    if dl.get("ok").and_then(|v| v.as_bool()) != Some(true) && !chosen_src.is_empty() {
        dl = cdp
            .call_muse("domFetchAsBase64", json!([chosen_src, kind]), 110.0)
            .await
            .unwrap_or_else(|_| json!({}));
    }
    if (dl.get("ok").and_then(|v| v.as_bool()) != Some(true)
        || dl.get("b64").and_then(|v| v.as_str()).unwrap_or("").is_empty())
        && kind == "video"
    {
        if let Some(viewer_att) = upgrade_video_from_viewer(cdp).await {
            if let Some(vsrc) = viewer_att.get("src").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let viewer_dl = cdp
                    .call_muse("domFetchAsBase64", json!([vsrc, kind]), 110.0)
                    .await
                    .unwrap_or_else(|_| json!({}));
                if viewer_dl.get("ok").and_then(|v| v.as_bool()) == Some(true)
                    && !viewer_dl.get("b64").and_then(|v| v.as_str()).unwrap_or("").is_empty()
                {
                    dl = viewer_dl;
                    final_att = viewer_att;
                }
            }
        }
    }
    if (dl.get("ok").and_then(|v| v.as_bool()) != Some(true)
        || dl.get("b64").and_then(|v| v.as_str()).unwrap_or("").is_empty())
        && kind == "video"
    {
        if let Some(retry) = probe_media(cdp, kind, base_atts, base_perf, true).await {
            if let Some(rsrc) = retry.get("src").and_then(|v| v.as_str()) {
                if !rsrc.is_empty() {
                    dl = cdp
                        .call_muse("domFetchAsBase64", json!([rsrc, kind]), 110.0)
                        .await
                        .unwrap_or_else(|_| json!({}));
                }
            }
        }
    }
    if viewer_opened {
        let _ = cdp.call_muse("domCloseFullresViewer", json!([]), 5.0).await;
    }
    if kind == "video" {
        let _ = cdp.call_muse("domCloseQuotaDialog", json!([]), 5.0).await;
    }
    if dl.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let err = dl.get("err").and_then(|v| v.as_str()).unwrap_or("unknown");
        return Err(MuseDriverError::new(
            format!("Tải {kind} từ muse.ai thất bại: {err}"),
            "download_failed",
            502,
        ));
    }

    let b64 = dl.get("b64").and_then(|v| v.as_str()).unwrap_or("");
    let raw_bytes = BASE64
        .decode(b64)
        .map_err(|e| MuseDriverError::new(format!("Lỗi giải mã {kind}: {e}"), "decode_failed", 502))?;
    if raw_bytes.is_empty() {
        return Err(MuseDriverError::new(
            format!("Tệp {kind} từ muse.ai rỗng"),
            "empty_media",
            502,
        ));
    }

    let default_mime = if kind == "video" { "video/mp4" } else { "image/png" };
    let mime = dl
        .get("mime")
        .and_then(|v| v.as_str())
        .unwrap_or(default_mime)
        .to_ascii_lowercase();
    let hex = random_hex(8);
    let fname = if kind == "video" {
        let ext = if mime.contains("webm") {
            "webm"
        } else if mime.contains("quicktime") {
            "mov"
        } else {
            "mp4"
        };
        format!("vid_{hex}.{ext}")
    } else {
        let ext = if mime.contains("jpeg") || mime.contains("jpg") {
            "jpg"
        } else if mime.contains("webp") {
            "webp"
        } else {
            "png"
        };
        format!("img_{hex}.{ext}")
    };

    let mroot = media_root();
    fs::write(mroot.join(&fname), &raw_bytes)
        .map_err(|e| MuseDriverError::new(e.to_string(), "write_media_failed", 500))?;
    prune_media_dir(&mroot, 40);
    on_progress(100);

    Ok(MediaOutput {
        filename: fname,
        mime,
        width: final_att.get("w").and_then(|v| v.as_u64()),
        height: final_att.get("h").and_then(|v| v.as_u64()),
    })
}

fn prune_media_dir(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let modified = meta.modified().unwrap_or(UNIX_EPOCH);
            Some((modified, e.path()))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = fs::remove_file(path);
    }
}

pub struct AccountInspectOutcome {
    pub quota: Value,
    pub display_name: String,
    pub cookies: HashMap<String, String>,
    pub cookie_expires: HashMap<String, i64>,
}

async fn read_usage_dialog_parsed(cdp: &CdpSession, shared_js: &str) -> (bool, Value) {
    let txt = cdp
        .call_muse("domReadQuotaDialog", json!([]), 5.0)
        .await
        .ok()
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .unwrap_or_default();
    if txt.trim().is_empty() {
        return (false, json!({"found": false}));
    }
    let txt_json = serde_json::to_string(&txt).unwrap_or_else(|_| "\"\"".to_string());
    let expr = format!("(() => {{ {shared_js}; return parseUsageText({txt_json}); }})()");
    if let Ok(parsed) = cdp.eval_js(&expr, 5.0).await {
        if parsed.is_object() {
            return (true, parsed);
        }
    }
    (true, json!({"found": false}))
}

async fn read_usage_quota_from_page(cdp: &CdpSession) -> Value {
    let shared = shared_muse_js();
    let mut out = json!({"found": false});
    let mut last_err = "settings entry not found";

    for attempt in 0..3 {
        if attempt > 0 {
            let _ = cdp.call_muse("domCloseQuotaDialog", json!([]), 5.0).await;
            tokio::time::sleep(jitter_ms(450, 750)).await;
        } else {
            tokio::time::sleep(jitter_ms(350, 650)).await;
        }

        let entry_wait = if attempt == 0 {
            Duration::from_secs(6)
        } else {
            Duration::from_millis(2500)
        };
        let entry_deadline = Instant::now() + entry_wait;
        let mut clicked_entry = false;
        let mut dialog_visible = false;

        while Instant::now() < entry_deadline {
            let (has_dialog, parsed) = read_usage_dialog_parsed(cdp, &shared).await;
            if parsed.get("found").and_then(|v| v.as_bool()) == Some(true) {
                out = parsed;
                break;
            }
            if has_dialog {
                dialog_visible = true;
                break;
            }
            if cdp
                .call_muse("domClickQuotaEntry", json!([]), 8.0)
                .await
                .ok()
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                clicked_entry = true;
                break;
            }
            tokio::time::sleep(jitter_ms(350, 550)).await;
        }

        if out.get("found").and_then(|v| v.as_bool()) == Some(true) {
            break;
        }
        if !clicked_entry && !dialog_visible {
            last_err = "settings entry not found";
            continue;
        }

        let mut opened = dialog_visible;
        if !opened {
            let menu_deadline = Instant::now() + Duration::from_secs(4);
            while Instant::now() < menu_deadline {
                tokio::time::sleep(jitter_ms(220, 380)).await;
                let (has_dialog, parsed) = read_usage_dialog_parsed(cdp, &shared).await;
                if parsed.get("found").and_then(|v| v.as_bool()) == Some(true) {
                    out = parsed;
                    opened = true;
                    break;
                }
                if has_dialog {
                    opened = true;
                    break;
                }
                if cdp
                    .call_muse("domClickQuotaMenuItem", json!([]), 5.0)
                    .await
                    .ok()
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    opened = true;
                    break;
                }
            }
        }

        if out.get("found").and_then(|v| v.as_bool()) == Some(true) {
            break;
        }
        if !opened {
            last_err = "settings menu item not found";
            continue;
        }

        last_err = "usage dialog empty";
        let read_deadline = Instant::now() + Duration::from_secs(7);
        while Instant::now() < read_deadline {
            tokio::time::sleep(jitter_ms(300, 520)).await;
            let (_, parsed) = read_usage_dialog_parsed(cdp, &shared).await;
            if parsed.is_object() {
                out = parsed;
                if out.get("found").and_then(|v| v.as_bool()) == Some(true) {
                    break;
                }
            }
        }
        if out.get("found").and_then(|v| v.as_bool()) == Some(true) {
            break;
        }
    }

    let _ = cdp.call_muse("domCloseQuotaDialog", json!([]), 5.0).await;
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let found = out.get("found").and_then(|v| v.as_bool()) == Some(true);
    if let Some(obj) = out.as_object_mut() {
        obj.insert("source".to_string(), json!("companion"));
        obj.insert("checked_at".to_string(), json!(now_secs));
        if !found {
            obj.insert("error".to_string(), json!(last_err));
        }
    }
    out
}

async fn inspect_account_inner(cdp: &CdpSession) -> Result<AccountInspectOutcome, MuseDriverError> {
    ensure_ready_thread(cdp, 30.0).await?;
    let (cookies, cookie_expires, display_name) = read_profile_cookies_and_identity(cdp).await;
    let quota = read_usage_quota_from_page(cdp).await;
    Ok(AccountInspectOutcome {
        quota,
        display_name,
        cookies,
        cookie_expires,
    })
}

pub async fn inspect_account_over_cdp(
    handle: &BrowserHandle,
) -> Result<AccountInspectOutcome, MuseDriverError> {
    let cdp = open_page_cdp(handle.cdp_port).await?;
    let res = inspect_account_inner(&cdp).await;
    cdp.close().await;
    res
}

pub async fn run_chat_session_over_cdp(
    handle: &BrowserHandle,
    messages: Value,
    resume_thread_url: Option<&str>,
) -> Result<(String, String), MuseDriverError> {
    let cdp = open_page_cdp(handle.cdp_port).await?;
    let res = run_chat_session_inner(&cdp, messages, resume_thread_url).await;
    cdp.close().await;
    res
}

async fn run_chat_session_inner(
    cdp: &CdpSession,
    messages: Value,
    resume_thread_url: Option<&str>,
) -> Result<(String, String), MuseDriverError> {
    let shared = shared_muse_js();
    let msgs_json = serde_json::to_string(&messages).unwrap_or_else(|_| "[]".to_string());
    let resumed = if let Some(url) = resume_thread_url {
        ensure_existing_thread(cdp, url, 45.0).await?
    } else {
        false
    };
    if !resumed {
        ensure_ready_thread(cdp, 75.0).await?;
    }

    let js_fn = if resumed {
        "extractLatestUserTurn"
    } else {
        "flattenChatMessages"
    };
    let flat_expr = format!("(() => {{ {shared}; return {js_fn}({msgs_json}); }})()");
    let flat = cdp.eval_js(&flat_expr, 10.0).await?;
    let prompt_text = flat
        .get("text")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Describe this image.")
        .to_string();
    let mut refs: Vec<String> = flat
        .get("images")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    if let Some(txt_atts) = flat.get("attachments").and_then(|v| v.as_array()) {
        for att in txt_atts {
            if let Some(du) = att.get("dataUrl").and_then(|v| v.as_str()) {
                if !du.is_empty() {
                    refs.push(du.to_string());
                }
            }
        }
    }

    let base = cdp
        .call_muse("domChatState", json!([]), 12.0)
        .await
        .unwrap_or_else(|_| json!({}));
    attach_reference_files(cdp, &refs).await?;
    send_prompt_cdp(cdp, &prompt_text).await?;

    let base_count = base.get("agentCount").and_then(|v| v.as_u64()).unwrap_or(0);
    let deadline = Instant::now() + Duration::from_secs(180);
    let mut last_txt = String::new();
    let mut stable = 0u32;

    while Instant::now() < deadline {
        tokio::time::sleep(jitter_ms(420, 720)).await;
        let st = cdp
            .call_muse("domChatState", json!([]), 12.0)
            .await
            .unwrap_or_else(|_| json!({}));
        if st.get("approval").and_then(|v| v.as_bool()).unwrap_or(false) {
            let _ = cdp.call_muse("domDenyApprovals", json!([]), 5.0).await;
            continue;
        }
        let generating = st.get("generating").and_then(|v| v.as_bool()).unwrap_or(false);
        let html_json =
            serde_json::to_string(st.get("lastHtml").unwrap_or(&json!(""))).unwrap_or_else(|_| "\"\"".to_string());
        let txt_json =
            serde_json::to_string(st.get("lastText").unwrap_or(&json!(""))).unwrap_or_else(|_| "\"\"".to_string());
        let expr = format!("(() => {{ {shared}; return htmlBubbleToText({html_json}, {txt_json}); }})()");
        let txt = cdp
            .eval_js(&expr, 10.0)
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        let low_text = txt.to_ascii_lowercase();
        let tail_low = st
            .get("tail")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if let Some(qhit) = QUOTA_TOKENS
            .iter()
            .find(|h| tail_low.contains(**h) && low_text.contains(**h))
        {
            if !generating {
                return Err(MuseDriverError::new(
                    format!("Tài khoản muse.ai hết quota ({qhit})"),
                    "upstream_quota_exhausted",
                    429,
                ));
            }
        }
        if st.get("agentCount").and_then(|v| v.as_u64()).unwrap_or(0) <= base_count {
            continue;
        }
        if txt.is_empty() {
            continue;
        }
        if txt != last_txt {
            last_txt = txt;
            stable = 0;
            continue;
        }
        stable += 1;
        if (!generating && stable >= 3) || stable >= 200 {
            let mut thread_url = sanitize_muse_thread_url(
                st.get("href").and_then(|v| v.as_str()).unwrap_or(""),
            );
            if thread_url.is_empty() {
                if let Ok(page_st) = cdp.call_muse("domPageState", json!([]), 5.0).await {
                    thread_url = sanitize_muse_thread_url(
                        page_st.get("href").and_then(|v| v.as_str()).unwrap_or(""),
                    );
                }
            }
            return Ok((last_txt, thread_url));
        }
    }
    Err(MuseDriverError::new(
        "muse.ai chat phản hồi quá thời gian chờ",
        "timeout",
        504,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embeds_and_strips_exports_from_shared_muse_js() {
        let js = shared_muse_js();
        assert!(js.contains("function domPageState()"));
        assert!(js.contains("function buildMediaPrompt("));
        assert!(js.contains("function domClickRetryGeneration("));
        assert!(js.contains("function domOpenFullresPreview()"));
        assert!(js.contains("function domViewerFullresImg()"));
        assert!(js.contains("function domCloseFullresViewer()"));
        assert!(js.contains("function domOpenVideoViewer()"));
        assert!(js.contains("function domViewerVideo()"));
        assert!(js.contains("function isTransientMediaFailure("));
        assert!(js.contains("function domResetCapturedMedia()"));
        assert!(js.contains("function sanitizeMuseThreadUrl("));
        assert!(js.contains("function extractLatestUserTurn("));
        assert!(!js.lines().any(|l| l.starts_with("export ")));
    }

    #[test]
    fn sanitizes_muse_thread_urls() {
        assert_eq!(
            sanitize_muse_thread_url("https://muse.ai/thread/abc_123/?utm=1#top"),
            "https://muse.ai/thread/abc_123"
        );
        assert_eq!(sanitize_muse_thread_url("https://muse.ai/thread/new"), "");
        assert_eq!(sanitize_muse_thread_url("https://evil.com/thread/abc"), "");
        assert_eq!(sanitize_muse_thread_url("https://muse.ai/thread/abc/../x"), "");
    }

    #[test]
    fn detects_human_verification_checkpoints_without_bypassing() {
        assert!(is_human_checkpoint(
            "https://auth.meta.com/checkpoints/?next=...",
            "Confirm you're human"
        ));
        assert!(is_human_checkpoint("https://muse.ai/thread/new", "Please verify you are human"));
        assert!(!is_human_checkpoint("https://muse.ai/thread/new", "Ready to generate"));
    }

    #[test]
    fn validates_profile_id_strictly() {
        assert!(sanitize_profile_id("acc_01abcXYZ-9").is_ok());
        assert!(sanitize_profile_id("../escape").is_err());
        assert!(sanitize_profile_id("").is_err());
    }

    #[test]
    fn seeds_isolated_edge_prefs_without_restoring_old_tabs() {
        let tmp = std::env::temp_dir().join(format!("mppm_test_prefs_{}", random_hex(6)));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("Default").join("Sync Data")).unwrap();
        fs::create_dir_all(tmp.join("Default").join("Sessions")).unwrap();
        seed_clean_profile_preferences(&tmp).unwrap();

        assert!(tmp.join(".mppmp_isolated").is_file());
        assert!(tmp.join("First Run").is_file());
        assert!(!tmp.join("Default").join("Sync Data").exists());
        assert!(!tmp.join("Default").join("Sessions").exists());
        let raw = fs::read_to_string(tmp.join("Default").join("Preferences")).unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["session"]["restore_on_startup"], 5);
        assert_eq!(parsed["profile"]["exit_type"], "Normal");
        assert_eq!(parsed["signin"]["allowed"], false);
        assert_eq!(parsed["sync"]["requested"], false);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn detects_live_and_dead_pids() {
        assert!(!is_pid_alive(0));
        #[cfg(windows)]
        assert!(is_pid_alive(std::process::id()));
    }

    #[test]
    fn builds_cdp_cookie_params_preserving_host_prefix_rules() {
        let now_sec = 1_700_000_000;
        let mut cookies = HashMap::new();
        cookies.insert("hatch_sess".to_string(), "sess_abc".to_string());
        cookies.insert("__Host-hatch_one_tap".to_string(), "tap_xyz".to_string());
        cookies.insert("_fbp".to_string(), "fb_123".to_string());

        let mut expires = HashMap::new();
        expires.insert("hatch_sess".to_string(), now_sec + 90_000);
        expires.insert("_fbp".to_string(), now_sec + 100);

        let params = build_cdp_cookie_params(&cookies, &expires, now_sec);
        assert_eq!(params.len(), 3);

        let sess = params.iter().find(|p| p["name"] == "hatch_sess").unwrap();
        assert_eq!(sess["url"], "https://muse.ai/");
        assert_eq!(sess["httpOnly"], true);
        assert_eq!(sess["secure"], true);
        assert!(sess.get("domain").is_none());
        assert_eq!(sess["expires"], (now_sec + 90_000) as f64);

        let host_tap = params.iter().find(|p| p["name"] == "__Host-hatch_one_tap").unwrap();
        assert_eq!(host_tap["httpOnly"], true);
        assert_eq!(host_tap["secure"], true);
        assert_eq!(host_tap["path"], "/");
        assert!(host_tap.get("domain").is_none());
        assert_eq!(host_tap["expires"], (now_sec + 30 * 86_400) as f64);

        let fbp = params.iter().find(|p| p["name"] == "_fbp").unwrap();
        assert_eq!(fbp["httpOnly"], false);
        assert_eq!(fbp["expires"], (now_sec + 30 * 86_400) as f64);
    }

    #[test]
    fn parses_reference_data_urls_for_cdp_and_dom_fallback() {
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
        let refs = vec![
            "".to_string(),
            "https://example.com/ignored.png".to_string(),
            format!("data:image/png;base64,{png_b64}"),
            format!("data:image/jpeg;base64,{png_b64}"),
            format!("data:image/webp;base64,{png_b64}"),
            "data:text/plain;name=conversation_history.txt;base64,SGVsbG8=".to_string(),
            "data:video/mp4;name=ref_cover.mp4;base64,AAAA".to_string(),
        ];
        let parsed = parse_reference_data_urls(&refs).unwrap();
        assert_eq!(parsed.len(), 5);
        assert_eq!(parsed[0].mime, "image/png");
        assert_eq!(parsed[0].filename, "ref_0.png");
        assert_eq!(parsed[0].b64, png_b64);
        assert!(!parsed[0].bytes.is_empty());

        assert_eq!(parsed[1].mime, "image/jpeg");
        assert_eq!(parsed[1].filename, "ref_1.jpg");

        assert_eq!(parsed[2].mime, "image/webp");
        assert_eq!(parsed[2].filename, "ref_2.webp");

        assert_eq!(parsed[3].mime, "text/plain");
        assert_eq!(parsed[3].filename, "conversation_history.txt");
        assert_eq!(parsed[3].bytes, b"Hello");

        assert_eq!(parsed[4].mime, "video/mp4");
        assert_eq!(parsed[4].filename, "ref_cover.mp4");
        assert!(!parsed[4].bytes.is_empty());
    }

    #[test]
    fn generates_bounded_jitter_durations() {
        assert_eq!(jitter_ms(500, 500), Duration::from_millis(500));
        for _ in 0..32 {
            let d = jitter_ms(800, 1600);
            assert!(d >= Duration::from_millis(800));
            assert!(d <= Duration::from_millis(1600));
        }
    }

    #[test]
    fn persists_and_detects_profile_lockfile_state() {
        let tmp = std::env::temp_dir().join(format!("mppm_test_lock_{}", random_hex(6)));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let h = BrowserHandle {
            cdp_port: 56763,
            pid: 14668,
        };
        save_handle_to_dir(&tmp, &h);
        let loaded = load_handle_from_dir(&tmp).unwrap();
        assert_eq!(loaded.cdp_port, 56763);
        assert_eq!(loaded.pid, 14668);

        let lf = tmp.join("lockfile");
        assert!(!is_profile_lockfile_held(&tmp));
        fs::write(&lf, b"").unwrap();
        assert!(!is_profile_lockfile_held(&tmp));

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let guard = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&lf)
                .unwrap();
            assert!(is_profile_lockfile_held(&tmp));
            drop(guard);
            assert!(!is_profile_lockfile_held(&tmp));
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn filters_generic_muse_avatar_display_names() {
        assert_eq!(sanitize_display_name("Muse avatar"), "");
        assert_eq!(sanitize_display_name("  muse avatar  "), "");
        assert_eq!(sanitize_display_name("Avatar"), "");
        assert_eq!(sanitize_display_name("Profile"), "");
        assert_eq!(sanitize_display_name("Gabriel Thompson"), "Gabriel Thompson");
    }
}
