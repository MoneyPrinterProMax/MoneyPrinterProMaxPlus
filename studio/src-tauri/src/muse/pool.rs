//! Native Rust multi-profile Muse coordinator and Studio Gateway WebSocket tunnel.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    net::TcpStream,
    runtime::Runtime,
    sync::{Mutex, Notify, Semaphore},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        http::HeaderValue,
        protocol::WebSocketConfig,
        Message,
    },
    MaybeTlsStream, WebSocketStream,
};
use url::Url;

use super::{
    cdp::{
        auto_login_profile, check_manual_login_settled, close_extra_page_tabs_on_port,
        close_profile_browser, find_browser_binary, focus_pid_window, inject_profile_cookies,
        inspect_account_over_cdp, is_pid_alive, jitter_ms, load_persisted_browser_handle,
        media_root, open_page_cdp, purge_profile_dir, random_hex, resolve_browser_pid,
        run_chat_session_over_cdp, run_media_over_cdp, sanitize_profile_id,
        save_persisted_browser_handle, spawn_profile_browser, terminate_pid_tree,
        AutoLoginOutcome, BrowserHandle, MuseDriverError,
    },
    otp::extract_otp_host,
};

const INSTALLED_VERSION: &str = "1.1.5-tauri-ext";
const DEFAULT_PINNED_COMMIT: &str = "6450d10c433306e88cbd8954a8bb461096b338e6";
const IDLE_BROWSER_TIMEOUT: Duration = Duration::from_secs(180);
const MANUAL_FOCUS_PROTECTION: Duration = Duration::from_secs(900);
const IDLE_SWEEP_INTERVAL: Duration = Duration::from_secs(30);
const QUOTA_COOLDOWN_FALLBACK_SECS: f64 = 7.0 * 86_400.0;
const MAX_RESETS_AT_HORIZON_SECS: f64 = 14.0 * 86_400.0;

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let m_i = m as i64;
    let d_i = d as i64;
    let y = y - if m_i <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m_i + if m_i > 2 { -3 } else { 9 }) + 2) / 5 + d_i - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m as u32, d as u32)
}

fn parse_month_token(tok: &str) -> Option<u32> {
    match tok {
        "jan" | "january" => Some(1),
        "feb" | "february" => Some(2),
        "mar" | "march" => Some(3),
        "apr" | "april" => Some(4),
        "may" => Some(5),
        "jun" | "june" => Some(6),
        "jul" | "july" => Some(7),
        "aug" | "august" => Some(8),
        "sep" | "sept" | "september" => Some(9),
        "oct" | "october" => Some(10),
        "nov" | "november" => Some(11),
        "dec" | "december" => Some(12),
        _ => None,
    }
}

fn parse_weekday_token(tok: &str) -> Option<i64> {
    match tok {
        "mon" | "monday" => Some(0),
        "tue" | "tues" | "tuesday" => Some(1),
        "wed" | "wednesday" => Some(2),
        "thu" | "thur" | "thurs" | "thursday" => Some(3),
        "fri" | "friday" => Some(4),
        "sat" | "saturday" => Some(5),
        "sun" | "sunday" => Some(6),
        _ => None,
    }
}

fn parse_day_token(tok: &str) -> Option<u32> {
    let trimmed = tok
        .trim_end_matches("st")
        .trim_end_matches("nd")
        .trim_end_matches("rd")
        .trim_end_matches("th");
    let v: u32 = trimmed.parse().ok()?;
    if (1..=31).contains(&v) {
        Some(v)
    } else {
        None
    }
}

fn parse_year_token(tok: &str) -> Option<i64> {
    if tok.len() == 4 {
        let y: i64 = tok.parse().ok()?;
        if (2020..=2100).contains(&y) {
            return Some(y);
        }
    }
    None
}

fn valid_reset_epoch(y: i64, m: u32, d: u32) -> Option<f64> {
    let days = days_from_civil(y, m, d);
    if civil_from_days(days) != (y, m, d) {
        return None;
    }
    // Midnight US Pacific (08:00 UTC) avoids unlocking slightly ahead of reset.
    Some((days * 86_400 + 28_800) as f64)
}

pub(crate) fn parse_resets_at_epoch(resets_at: &str, now_secs: f64) -> Option<f64> {
    let clean = resets_at.trim();
    if clean.is_empty() {
        return None;
    }
    let now_days = (now_secs.floor() as i64).div_euclid(86_400);
    let (cur_year, _, _) = civil_from_days(now_days);

    let iso_re = regex::Regex::new(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b").ok();
    if let Some(cap) = iso_re.as_ref().and_then(|re| re.captures(clean)) {
        let y: i64 = cap[1].parse().ok()?;
        let m: u32 = cap[2].parse().ok()?;
        let d: u32 = cap[3].parse().ok()?;
        if let Some(ts) = valid_reset_epoch(y, m, d) {
            if ts > now_secs && (ts - now_secs) <= MAX_RESETS_AT_HORIZON_SECS {
                return Some(ts);
            }
        }
        return None;
    }

    let cjk_re = regex::Regex::new(r"(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]").ok();
    if let Some(cap) = cjk_re.as_ref().and_then(|re| re.captures(clean)) {
        let exp_year: Option<i64> = cap.get(1).and_then(|m| m.as_str().parse().ok());
        let m: u32 = cap[2].parse().ok()?;
        let d: u32 = cap[3].parse().ok()?;
        let mut y = exp_year.unwrap_or(cur_year);
        let mut ts = valid_reset_epoch(y, m, d)?;
        if exp_year.is_none() && ts <= now_secs {
            y += 1;
            ts = valid_reset_epoch(y, m, d)?;
        }
        if ts > now_secs && (ts - now_secs) <= MAX_RESETS_AT_HORIZON_SECS {
            return Some(ts);
        }
        return None;
    }

    let lower = clean.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    let mut month: Option<u32> = None;
    let mut day: Option<u32> = None;
    let mut explicit_year: Option<i64> = None;
    let mut weekday: Option<i64> = None;
    for tok in tokens {
        if month.is_none() {
            if let Some(m) = parse_month_token(tok) {
                month = Some(m);
                continue;
            }
        }
        if explicit_year.is_none() {
            if let Some(y) = parse_year_token(tok) {
                explicit_year = Some(y);
                continue;
            }
        }
        if day.is_none() {
            if let Some(d) = parse_day_token(tok) {
                day = Some(d);
                continue;
            }
        }
        if weekday.is_none() {
            weekday = parse_weekday_token(tok);
        }
    }

    if let (Some(m), Some(d)) = (month, day) {
        let mut y = explicit_year.unwrap_or(cur_year);
        let mut ts = valid_reset_epoch(y, m, d)?;
        if explicit_year.is_none() && ts <= now_secs {
            y += 1;
            ts = valid_reset_epoch(y, m, d)?;
        }
        if ts > now_secs && (ts - now_secs) <= MAX_RESETS_AT_HORIZON_SECS {
            return Some(ts);
        }
        return None;
    }

    if let Some(target_wd) = weekday {
        let cur_wd = (now_days + 3).rem_euclid(7);
        let mut delta = (target_wd - cur_wd).rem_euclid(7);
        if delta == 0 {
            delta = 7;
        }
        let ts = ((now_days + delta) * 86_400 + 28_800) as f64;
        if ts > now_secs && (ts - now_secs) <= MAX_RESETS_AT_HORIZON_SECS {
            return Some(ts);
        }
    }
    None
}

pub(crate) fn compute_cooldown_until(exhausted_at: f64, quota: Option<&Value>) -> f64 {
    let base = if exhausted_at > 0.0 {
        exhausted_at
    } else {
        now_secs() as f64
    };
    if let Some(resets) = quota
        .and_then(|q| q.get("resets_at"))
        .and_then(|v| v.as_str())
    {
        if let Some(ts) = parse_resets_at_epoch(resets, base) {
            return ts;
        }
    }
    base + QUOTA_COOLDOWN_FALLBACK_SECS
}

type TunnelSink = SplitSink<WebSocketStream<MaybeTlsStream<TcpStream>>, Message>;
type TunnelStream = SplitStream<WebSocketStream<MaybeTlsStream<TcpStream>>>;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedWorkerConfig {
    #[serde(default)]
    gateway_url: String,
    #[serde(default)]
    worker_token: String,
    #[serde(default)]
    worker_id: String,
    #[serde(default)]
    hostname: String,
    #[serde(default)]
    manual_disconnect: bool,
    #[serde(default = "default_true")]
    desktop_notifications_enabled: bool,
}

impl Default for PersistedWorkerConfig {
    fn default() -> Self {
        Self {
            gateway_url: String::new(),
            worker_token: String::new(),
            worker_id: String::new(),
            hostname: String::new(),
            manual_disconnect: false,
            desktop_notifications_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMuseWorkerState {
    pub connected: bool,
    pub gateway_url: String,
    pub worker_id: String,
    pub has_token: bool,
    pub last_error: String,
    pub chromium_available: bool,
    pub profile_count: usize,
    pub ready_count: usize,
    pub manual_action_count: usize,
    pub busy_task_count: usize,
}

#[derive(Debug, Clone)]
struct ProfileRuntime {
    id: String,
    order: usize,
    label: String,
    email: String,
    otp_url: String,
    otp_pin: String,
    auth_mode: String,
    enabled: bool,
    profile_state: String,
    display_name: String,
    quota_exhausted: bool,
    quota_exhausted_at: f64,
    cooldown_until: f64,
    quota: Option<Value>,
    last_error: String,
    cookies: HashMap<String, String>,
    cookie_expires: HashMap<String, i64>,
    cookies_dirty: bool,
    busy: bool,
    handle: Option<BrowserHandle>,
    login_running: bool,
    watcher_running: bool,
    last_finished_at: Option<Instant>,
    manual_focused_at: Option<Instant>,
}

impl ProfileRuntime {
    fn is_in_quota_cooldown(&self, now: f64) -> bool {
        self.quota_exhausted && (self.cooldown_until <= 0.0 || now < self.cooldown_until)
    }

    fn expire_cooldown_if_due(&mut self, now: f64) -> bool {
        if self.quota_exhausted && self.cooldown_until > 0.0 && now >= self.cooldown_until {
            self.quota_exhausted = false;
            self.quota_exhausted_at = 0.0;
            self.cooldown_until = 0.0;
            if self.profile_state == "quota_exhausted" {
                self.profile_state = "active".to_string();
            }
            self.last_error.clear();
            return true;
        }
        false
    }

    fn can_close_browser(&self, respect_manual_focus: bool, now: Instant) -> bool {
        if self.handle.is_none()
            || self.busy
            || self.login_running
            || self.watcher_running
            || self.profile_state == "needs_manual_action"
        {
            return false;
        }
        if respect_manual_focus {
            if let Some(focused_at) = self.manual_focused_at {
                if now.saturating_duration_since(focused_at) < MANUAL_FOCUS_PROTECTION {
                    return false;
                }
            }
        }
        true
    }

    fn is_healthy_for_work(&self, now: f64) -> bool {
        self.enabled
            && !self.is_in_quota_cooldown(now)
            && (self.profile_state == "active" || self.profile_state == "busy")
            && (self.auth_mode != "cookie" || self.cookies.contains_key("hatch_sess"))
    }

    fn can_auto_promote_from_standby(&self, now: f64) -> bool {
        !self.enabled
            && self.auth_mode == "cookie"
            && !self.is_in_quota_cooldown(now)
            && (self.profile_state == "active" || self.profile_state == "busy")
            && self.cookies.contains_key("hatch_sess")
    }

    fn effective_state(&self) -> &str {
        if self.busy {
            "busy"
        } else if self.quota_exhausted {
            "quota_exhausted"
        } else {
            &self.profile_state
        }
    }

    fn to_sync_payload(&self) -> Value {
        json!({
            "id": self.id,
            "label": self.label,
            "enabled": self.enabled,
            "auth_mode": self.auth_mode,
            "display_name": self.display_name,
            "email": self.email,
            "otp_host": extract_otp_host(&self.otp_url),
            "profile_state": self.effective_state(),
            "quota_exhausted": self.quota_exhausted,
            "quota_exhausted_at": self.quota_exhausted_at,
            "cooldown_until": self.cooldown_until,
            "quota": self.quota,
            "last_error": self.last_error,
            "cookies": self.cookies,
            "cookie_expires": self.cookie_expires,
            "status": if self.quota_exhausted { "cooling" } else { "active" },
        })
    }

    fn to_admin_view(&self) -> Value {
        json!({
            "id": self.id,
            "label": self.label,
            "enabled": self.enabled,
            "status": if self.quota_exhausted { "cooling" } else { "active" },
            "profile_state": self.effective_state(),
            "display_name": self.display_name,
            "email": self.email,
            "quota_exhausted": self.quota_exhausted,
            "quota_exhausted_at": self.quota_exhausted_at,
            "cooldown_until": self.cooldown_until,
            "last_error": self.last_error,
            "meta": {
                "quota": self.quota,
                "source": "companion",
            },
        })
    }
}

#[derive(Debug, Clone)]
struct MediaTaskRecord {
    id: String,
    object: String,
    status: String,
    progress: u8,
    created_at: u64,
    model: String,
    result: Option<Value>,
    error: Option<Value>,
    cancel_flag: Arc<AtomicBool>,
}

impl MediaTaskRecord {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "object": self.object,
            "status": self.status,
            "progress": self.progress,
            "created_at": self.created_at,
            "model": self.model,
            "result": self.result,
            "error": self.error,
        })
    }
}

struct PoolState {
    enabled: bool,
    pinned_commit: String,
    profiles: HashMap<String, ProfileRuntime>,
    tasks: HashMap<String, MediaTaskRecord>,
    active_tasks_flag: Arc<AtomicBool>,
    sticky_id: String,
    logs: VecDeque<String>,
    runtime_error: String,
    config: PersistedWorkerConfig,
    ws_connected: bool,
    ws_session_id: String,
    ws_last_error: String,
    ws_sink: Option<Arc<Mutex<TunnelSink>>>,
}

impl PoolState {
    fn ordered_profiles(&self) -> Vec<&ProfileRuntime> {
        let mut list: Vec<&ProfileRuntime> = self.profiles.values().collect();
        list.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
        list
    }

    fn expire_due_cooldowns(&mut self, now: f64) -> bool {
        let mut changed = false;
        let mut expired_labels = Vec::new();
        for p in self.profiles.values_mut() {
            if p.expire_cooldown_if_due(now) {
                changed = true;
                let lbl = if p.label.is_empty() {
                    p.id.clone()
                } else {
                    p.label.clone()
                };
                expired_labels.push(lbl);
            }
        }
        if !expired_labels.is_empty() {
            self.push_log(&format!(
                "Mở lại {} tài khoản đã hết thời gian chờ quota",
                expired_labels.len()
            ));
        }
        changed
    }

    fn refresh_active_flag(&self) {
        let any = self
            .tasks
            .values()
            .any(|t| t.status == "queued" || t.status == "running");
        self.active_tasks_flag.store(any, Ordering::Relaxed);
    }

    fn push_log(&mut self, msg: &str) {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() % 86_400)
            .unwrap_or(0);
        let h = secs / 3600;
        let m = (secs % 3600) / 60;
        let s = secs % 60;
        if self.logs.len() >= 60 {
            self.logs.pop_front();
        }
        self.logs.push_back(format!("[{h:02}:{m:02}:{s:02}] {msg}"));
    }

    fn build_worker_info(&self) -> Value {
        let now = now_secs() as f64;
        let ordered = self.ordered_profiles();
        let ready_cnt = ordered.iter().filter(|p| p.is_healthy_for_work(now)).count();
        let manual_cnt = ordered
            .iter()
            .filter(|p| p.profile_state == "needs_manual_action")
            .count();
        let chrom_ok = find_browser_binary().is_some();
        json!({
            "source_installed": true,
            "has_previous_version": false,
            "installed_commit": self.pinned_commit,
            "installed_version": INSTALLED_VERSION,
            "previous_commit": "",
            "chromium_available": chrom_ok,
            "running": self.enabled && (ready_cnt > 0 || chrom_ok),
            "runtime_error": self.runtime_error,
            "pool_total_count": self.profiles.len(),
            "pool_ready_count": ready_cnt,
            "pool_manual_action_count": manual_cnt,
            "pool_profiles": ordered.into_iter().map(|p| p.to_sync_payload()).collect::<Vec<_>>(),
            "logs": self.logs.iter().cloned().collect::<Vec<_>>(),
        })
    }

    fn build_local_ui_state(&self) -> LocalMuseWorkerState {
        let now = now_secs() as f64;
        let ready_cnt = self
            .profiles
            .values()
            .filter(|p| p.is_healthy_for_work(now))
            .count();
        let manual_cnt = self
            .profiles
            .values()
            .filter(|p| p.profile_state == "needs_manual_action")
            .count();
        let busy_cnt = self
            .tasks
            .values()
            .filter(|t| t.status == "queued" || t.status == "running")
            .count();
        LocalMuseWorkerState {
            connected: self.ws_connected,
            gateway_url: self.config.gateway_url.clone(),
            worker_id: self.config.worker_id.clone(),
            has_token: !self.config.worker_token.trim().is_empty(),
            last_error: self.ws_last_error.clone(),
            chromium_available: find_browser_binary().is_some(),
            profile_count: self.profiles.len(),
            ready_count: ready_cnt,
            manual_action_count: manual_cnt,
            busy_task_count: busy_cnt,
        }
    }
}

fn config_path() -> PathBuf {
    if let Ok(custom) = std::env::var("MPPMP_MUSE_WORKER_CONFIG") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("MPPMP").join("muse-worker.json")
}

fn load_or_init_config() -> PersistedWorkerConfig {
    let path = config_path();
    let mut cfg = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<PersistedWorkerConfig>(&s).ok())
        .unwrap_or_default();
    let mut changed = false;
    if !cfg.worker_id.starts_with("cmp_") {
        cfg.worker_id = format!("cmp_{}", random_hex(6));
        changed = true;
    }
    if cfg.hostname.trim().is_empty() {
        let comp = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "Windows".to_string());
        cfg.hostname = format!("{comp} · MPPMP Desktop");
        changed = true;
    }
    if changed {
        save_config(&cfg);
    }
    cfg
}

fn save_config(cfg: &PersistedWorkerConfig) {
    let path = config_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(raw) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(&path, raw);
    }
}

fn notification_dedup_cache() -> &'static std::sync::Mutex<VecDeque<String>> {
    static DEDUP: OnceLock<std::sync::Mutex<VecDeque<String>>> = OnceLock::new();
    DEDUP.get_or_init(|| std::sync::Mutex::new(VecDeque::with_capacity(64)))
}

fn remember_notification_key(dedup_key: &str) -> bool {
    let clean = dedup_key.trim();
    if clean.is_empty() {
        return true;
    }
    let Ok(mut cache) = notification_dedup_cache().lock() else {
        return true;
    };
    if cache.iter().any(|existing| existing == clean) {
        return false;
    }
    if cache.len() >= 64 {
        cache.pop_front();
    }
    cache.push_back(clean.to_string());
    true
}

pub fn dispatch_desktop_notification(
    title: &str,
    body: &str,
    dedup_key: &str,
) -> Result<bool, String> {
    if !remember_notification_key(dedup_key) {
        return Ok(false);
    }
    #[cfg(windows)]
    {
        crate::windows::show_native_notification(title, body)?;
        return Ok(true);
    }
    #[cfg(not(windows))]
    {
        let _ = (title, body);
        Ok(true)
    }
}

fn normalize_gateway_url(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if s.is_empty() {
        return String::new();
    }
    if s.to_ascii_lowercase().starts_with("wss://") {
        s = format!("https://{}", &s[6..]);
    } else if s.to_ascii_lowercase().starts_with("ws://") {
        s = format!("http://{}", &s[5..]);
    }
    if !s.contains("://") {
        let low = s.to_ascii_lowercase();
        let prefix = if low.starts_with("localhost") || low.starts_with("127.0.0.1") {
            "http://"
        } else {
            "https://"
        };
        s = format!("{prefix}{s}");
    }
    let Ok(parsed) = Url::parse(&s) else {
        return String::new();
    };
    let origin = parsed.origin();
    if !origin.is_tuple() {
        return String::new();
    }
    origin.ascii_serialization().trim_end_matches('/').to_string()
}

fn build_ws_tunnel_url(gateway_url: &str) -> Option<String> {
    let base = normalize_gateway_url(gateway_url);
    if base.is_empty() {
        return None;
    }
    let ws = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return None;
    };
    Some(format!("{ws}/api/studio/worker/muse2api-tunnel"))
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct MusePoolManager {
    rt: Arc<Runtime>,
    state: Arc<Mutex<PoolState>>,
    cond: Arc<Notify>,
    tunnel_wake: Arc<Notify>,
    login_queue_sem: Arc<Semaphore>,
    generation: Arc<AtomicU64>,
    active_tasks_flag: Arc<AtomicBool>,
}

impl MusePoolManager {
    pub fn new() -> Self {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .expect("create tokio runtime for MusePoolManager");
        let cfg = load_or_init_config();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles: HashMap::new(),
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            sticky_id: String::new(),
            logs: VecDeque::with_capacity(60),
            runtime_error: String::new(),
            config: cfg,
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = Self {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };
        let loop_mgr = mgr.clone();
        mgr.rt.spawn(async move {
            loop_mgr.tunnel_supervisor().await;
        });
        let reaper_mgr = mgr.clone();
        mgr.rt.spawn(async move {
            reaper_mgr.idle_browser_reaper_loop().await;
        });
        mgr
    }

    async fn idle_browser_reaper_loop(&self) {
        let mut ticker = tokio::time::interval(IDLE_SWEEP_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let _ = self
                .close_idle_browsers(true, Some(IDLE_BROWSER_TIMEOUT))
                .await;
        }
    }

    async fn close_browser_batch(handles: Vec<(String, BrowserHandle)>) {
        if handles.is_empty() {
            return;
        }
        let mut tasks = Vec::with_capacity(handles.len());
        for (aid, h) in handles {
            tasks.push(tokio::spawn(async move {
                close_profile_browser(&aid, h).await;
            }));
        }
        for t in tasks {
            let _ = t.await;
        }
    }

    pub async fn close_idle_browsers(
        &self,
        respect_manual_focus: bool,
        min_idle: Option<Duration>,
    ) -> usize {
        let to_close: Vec<(String, BrowserHandle)> = {
            let now = Instant::now();
            let mut st = self.state.lock().await;
            let mut batch = Vec::new();
            for prof in st.profiles.values_mut() {
                if !prof.can_close_browser(respect_manual_focus, now) {
                    continue;
                }
                let idle_ok = min_idle
                    .map(|d| {
                        prof.last_finished_at
                            .map(|t| now.saturating_duration_since(t) >= d)
                            .unwrap_or(true)
                    })
                    .unwrap_or(true);
                if idle_ok {
                    if let Some(h) = prof.handle.take() {
                        prof.manual_focused_at = None;
                        batch.push((prof.id.clone(), h));
                    }
                }
            }
            if !batch.is_empty() {
                let msg = if min_idle.is_none() {
                    format!(
                        "Đã đóng {} cửa sổ trình duyệt Muse sau khi hoàn tất",
                        batch.len()
                    )
                } else {
                    format!(
                        "Tự đóng {} cửa sổ Muse nhàn rỗi để giải phóng RAM",
                        batch.len()
                    )
                };
                st.push_log(&msg);
            }
            batch
        };
        let closed = to_close.len();
        Self::close_browser_batch(to_close).await;
        closed
    }

    pub fn start_if_configured(&self) {
        self.tunnel_wake.notify_one();
    }

    pub fn has_active_tasks(&self) -> bool {
        self.active_tasks_flag.load(Ordering::Relaxed)
    }

    pub async fn block_on_get_state(&self) -> Result<LocalMuseWorkerState, String> {
        let mgr = self.clone();
        let handle = self.rt.spawn(async move {
            let st = mgr.state.lock().await;
            st.build_local_ui_state()
        });
        handle.await.map_err(|e| e.to_string())
    }

    pub async fn connect_worker(
        &self,
        gateway_url: String,
        worker_token: String,
    ) -> Result<LocalMuseWorkerState, String> {
        let clean_url = normalize_gateway_url(&gateway_url);
        let clean_tok = worker_token.trim().to_string();
        if clean_url.is_empty() {
            return Err("URL máy chủ Studio không hợp lệ".to_string());
        }
        if clean_tok.is_empty() {
            return Err("Thiếu worker_token để kết nối Muse".to_string());
        }
        let ui_state = {
            let mut st = self.state.lock().await;
            st.config.gateway_url = clean_url;
            st.config.worker_token = clean_tok;
            st.config.manual_disconnect = false;
            save_config(&st.config);
            st.ws_last_error.clear();
            st.push_log("Đang kết nối Muse Worker từ Tauri...");
            st.build_local_ui_state()
        };
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.tunnel_wake.notify_one();
        tokio::time::sleep(Duration::from_millis(250)).await;
        Ok(self.state.lock().await.build_local_ui_state().max_with(ui_state))
    }

    pub async fn disconnect_worker(&self, clear_token: bool) -> LocalMuseWorkerState {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let sink_to_close = {
            let mut st = self.state.lock().await;
            st.config.manual_disconnect = true;
            if clear_token {
                st.config.worker_token.clear();
            }
            save_config(&st.config);
            st.ws_connected = false;
            st.ws_session_id.clear();
            st.push_log("Đã ngắt kết nối Muse Worker");
            st.ws_sink.take()
        };
        if let Some(sink) = sink_to_close {
            let mut w = sink.lock().await;
            let _ = w.close().await;
        }
        self.tunnel_wake.notify_one();
        self.state.lock().await.build_local_ui_state()
    }

    pub async fn focus_profile(&self, account_id: &str, minimize: bool) -> Result<Value, String> {
        let clean_id = sanitize_profile_id(account_id).map_err(|e| e.message)?;
        let handle = self
            .ensure_browser_handle(&clean_id, minimize)
            .await
            .map_err(|e| e.message)?;
        if let Ok(cdp) = open_page_cdp(handle.cdp_port).await {
            cdp.set_window_minimized(minimize).await;
            cdp.close().await;
        }
        focus_pid_window(handle.pid, minimize);
        let need_watch = {
            let mut st = self.state.lock().await;
            if let Some(p) = st.profiles.get_mut(&clean_id) {
                p.manual_focused_at = if minimize { None } else { Some(Instant::now()) };
                p.last_finished_at = Some(Instant::now());
                p.profile_state == "needs_manual_action"
            } else {
                false
            }
        };
        if need_watch {
            self.start_manual_watcher(&clean_id).await;
        }
        Ok(json!({"ok": true, "account_id": clean_id, "minimized": minimize}))
    }

    pub fn shutdown_blocking(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let mgr = self.clone();
        self.rt.block_on(async move {
            let (sink, pids): (Option<Arc<Mutex<TunnelSink>>>, Vec<u32>) = {
                let mut st = mgr.state.lock().await;
                for t in st.tasks.values() {
                    t.cancel_flag.store(true, Ordering::Relaxed);
                }
                let pids = st
                    .profiles
                    .values()
                    .filter_map(|p| p.handle.as_ref().map(|h| h.pid))
                    .collect();
                (st.ws_sink.take(), pids)
            };
            if let Some(s) = sink {
                let mut w = s.lock().await;
                let _ = w.close().await;
            }
            for pid in pids {
                terminate_pid_tree(pid);
            }
        });
    }

    pub async fn block_on_connect(
        &self,
        gateway_url: String,
        worker_token: String,
    ) -> Result<LocalMuseWorkerState, String> {
        let mgr = self.clone();
        let handle = self.rt.spawn(async move {
            mgr.connect_worker(gateway_url, worker_token).await
        });
        handle.await.map_err(|e| e.to_string())?
    }

    pub async fn block_on_disconnect(&self) -> Result<LocalMuseWorkerState, String> {
        let mgr = self.clone();
        let handle = self.rt.spawn(async move { mgr.disconnect_worker(true).await });
        handle.await.map_err(|e| e.to_string())
    }

    pub async fn block_on_focus(&self, account_id: String, minimize: bool) -> Result<Value, String> {
        let mgr = self.clone();
        let handle = self.rt.spawn(async move { mgr.focus_profile(&account_id, minimize).await });
        handle.await.map_err(|e| e.to_string())?
    }

    pub async fn block_on_get_notifications_enabled(&self) -> bool {
        let mgr = self.clone();
        let handle = self.rt.spawn(async move {
            let st = mgr.state.lock().await;
            st.config.desktop_notifications_enabled
        });
        handle.await.unwrap_or(true)
    }

    pub async fn block_on_set_notifications_enabled(&self, enabled: bool) -> Result<bool, String> {
        let mgr = self.clone();
        let handle = self.rt.spawn(async move {
            let mut st = mgr.state.lock().await;
            st.config.desktop_notifications_enabled = enabled;
            save_config(&st.config);
            enabled
        });
        handle.await.map_err(|e| e.to_string())
    }

    async fn send_ws_frame(&self, frame: &Value) -> bool {
        let sink_opt = {
            let st = self.state.lock().await;
            if !st.ws_connected {
                None
            } else {
                st.ws_sink.clone()
            }
        };
        let Some(sink) = sink_opt else {
            return false;
        };
        let txt = frame.to_string();
        let mut w = sink.lock().await;
        w.send(Message::from(txt)).await.is_ok()
    }

    async fn push_profiles_sync(&self) {
        let payload = {
            let st = self.state.lock().await;
            if !st.ws_connected {
                return;
            }
            let ordered = st.ordered_profiles();
            json!({
                "type": "sync_companion_profiles",
                "req_id": random_hex(16),
                "profiles": ordered.into_iter().map(|p| p.to_sync_payload()).collect::<Vec<_>>(),
                "info": st.build_worker_info(),
            })
        };
        let _ = self.send_ws_frame(&payload).await;
    }

    async fn tunnel_supervisor(&self) {
        let mut backoff = 1.5_f64;
        loop {
            let gen_start = self.generation.load(Ordering::SeqCst);
            let (ws_url_opt, token, worker_id, hostname, hello_info, manual_off) = {
                let st = self.state.lock().await;
                (
                    build_ws_tunnel_url(&st.config.gateway_url),
                    st.config.worker_token.trim().to_string(),
                    st.config.worker_id.clone(),
                    st.config.hostname.clone(),
                    st.build_worker_info(),
                    st.config.manual_disconnect,
                )
            };

            let Some(ws_url) = ws_url_opt.filter(|_| !token.is_empty() && !manual_off) else {
                self.tunnel_wake.notified().await;
                backoff = 1.5;
                continue;
            };

            let req_opt = ws_url.as_str().into_client_request().ok().and_then(|mut req| {
                let auth_val = HeaderValue::from_str(&format!("Bearer {token}")).ok()?;
                req.headers_mut().insert("Authorization", auth_val);
                Some(req)
            });

            let Some(req) = req_opt else {
                {
                    let mut st = self.state.lock().await;
                    st.ws_last_error = "Cấu hình URL/Token WebSocket không hợp lệ".to_string();
                }
                tokio::select! {
                    _ = self.tunnel_wake.notified() => {},
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {},
                }
                continue;
            };

            let mut ws_cfg = WebSocketConfig::default();
            ws_cfg.max_message_size = Some(134_217_728);
            ws_cfg.max_frame_size = Some(67_108_864);

            match tokio::time::timeout(
                Duration::from_secs(20),
                connect_async_with_config(req, Some(ws_cfg), false),
            )
            .await
            {
                Ok(Ok((ws, _))) => {
                    let (mut sink, mut stream): (TunnelSink, TunnelStream) = ws.split();
                    let hello = json!({
                        "type": "hello",
                        "token": token,
                        "worker_id": worker_id,
                        "hostname": hostname,
                        "info": hello_info,
                    })
                    .to_string();
                    if sink.send(Message::from(hello)).await.is_err() {
                        continue;
                    }
                    let sink_arc = Arc::new(Mutex::new(sink));
                    {
                        let mut st = self.state.lock().await;
                        st.ws_sink = Some(Arc::clone(&sink_arc));
                        st.ws_last_error.clear();
                    }
                    backoff = 1.5;

                    let ping_wake = Arc::new(Notify::new());
                    let ping_wake_task = Arc::clone(&ping_wake);
                    let ping_mgr = self.clone();
                    let ping_sink = Arc::clone(&sink_arc);
                    let ping_gen = gen_start;
                    let ping_task = self.rt.spawn(async move {
                        loop {
                            tokio::time::sleep(Duration::from_secs(20)).await;
                            if ping_mgr.generation.load(Ordering::SeqCst) != ping_gen {
                                break;
                            }
                            let frame = {
                                let st = ping_mgr.state.lock().await;
                                json!({"type": "ping", "info": st.build_worker_info()}).to_string()
                            };
                            let mut w = ping_sink.lock().await;
                            if w.send(Message::from(frame)).await.is_err() {
                                let _ = w.close().await;
                                ping_wake_task.notify_one();
                                break;
                            }
                        }
                    });

                    loop {
                        if self.generation.load(Ordering::SeqCst) != gen_start {
                            break;
                        }
                        tokio::select! {
                            _ = self.tunnel_wake.notified() => {
                                if self.generation.load(Ordering::SeqCst) != gen_start {
                                    break;
                                }
                            }
                            _ = ping_wake.notified() => {
                                break;
                            }
                            recv_res = tokio::time::timeout(Duration::from_secs(48), stream.next()) => {
                                let Ok(maybe_msg) = recv_res else {
                                    let mut st = self.state.lock().await;
                                    st.ws_last_error = "Mất phản hồi từ máy chủ Studio, đang kết nối lại".to_string();
                                    st.push_log("Timeout chờ khung WebSocket, đang nối lại tunnel...");
                                    break;
                                };
                                let Some(item) = maybe_msg else { break };
                                let Ok(msg) = item else { break };
                                let text = match msg {
                                    Message::Text(t) => t.to_string(),
                                    Message::Close(_) => break,
                                    _ => continue,
                                };
                                let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                                    continue;
                                };
                                let ftype = frame.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                if ftype == "hello_ack" {
                                    let sid = frame.get("session_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                    let report = {
                                        let mut st = self.state.lock().await;
                                        st.ws_connected = true;
                                        st.ws_session_id = sid.clone();
                                        st.push_log(&format!("Đã nối đường hầm ({sid})"));
                                        json!({"type": "status_report", "info": st.build_worker_info()})
                                    };
                                    let mut w = sink_arc.lock().await;
                                    let _ = w.send(Message::from(report.to_string())).await;
                                } else if ftype == "desktop_notification" {
                                    let allow = {
                                        let st = self.state.lock().await;
                                        st.config.desktop_notifications_enabled
                                    };
                                    if allow {
                                        let title = frame
                                            .get("title")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("MPPMP")
                                            .to_string();
                                        let body = frame
                                            .get("body")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                        let event_id = frame
                                            .get("event_id")
                                            .and_then(|v| v.as_str())
                                            .or_else(|| frame.get("tag").and_then(|v| v.as_str()))
                                            .unwrap_or("")
                                            .to_string();
                                        std::thread::spawn(move || {
                                            let _ = dispatch_desktop_notification(
                                                &title,
                                                &body,
                                                &event_id,
                                            );
                                        });
                                    }
                                } else if ftype == "http_request" {
                                    let req_mgr = self.clone();
                                    let req_sink = Arc::clone(&sink_arc);
                                    self.rt.spawn(async move {
                                        req_mgr.serve_ws_http(req_sink, frame).await;
                                    });
                                }
                            }
                        }
                    }

                    ping_task.abort();
                    {
                        let mut st = self.state.lock().await;
                        st.ws_connected = false;
                        st.ws_session_id.clear();
                        st.ws_sink = None;
                    }
                }
                Ok(Err(e)) => {
                    let mut st = self.state.lock().await;
                    let msg: String = e.to_string().chars().take(180).collect();
                    st.ws_last_error = msg.clone();
                    st.push_log(&format!("Mất kết nối tunnel: {msg}"));
                }
                Err(_) => {
                    let mut st = self.state.lock().await;
                    st.ws_last_error = "Hết thời gian kết nối WebSocket tunnel".to_string();
                    st.push_log("Hết thời gian kết nối tunnel");
                }
            }

            if self.generation.load(Ordering::SeqCst) != gen_start {
                backoff = 1.5;
                continue;
            }
            tokio::select! {
                _ = self.tunnel_wake.notified() => {
                    backoff = 1.5;
                }
                _ = tokio::time::sleep(Duration::from_secs_f64(backoff)) => {
                    backoff = (backoff * 1.6).min(30.0);
                }
            }
        }
    }

    async fn serve_ws_http(&self, sink: Arc<Mutex<TunnelSink>>, frame: Value) {
        let req_id = frame
            .get("req_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if req_id.is_empty() {
            return;
        }
        let method = frame
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("GET")
            .to_ascii_uppercase();
        let path = frame
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("/")
            .to_string();
        let body = frame.get("json").cloned().unwrap_or(Value::Null);

        let (status, headers, raw_bytes) = self.handle_rpc(&method, &path, &body).await;
        let out = json!({
            "type": "http_response",
            "req_id": req_id,
            "status": status,
            "headers": headers,
            "body_b64": BASE64.encode(&raw_bytes),
        })
        .to_string();
        let mut w = sink.lock().await;
        let _ = w.send(Message::from(out)).await;
    }

    async fn ensure_browser_handle(
        &self,
        account_id: &str,
        minimized: bool,
    ) -> Result<BrowserHandle, MuseDriverError> {
        let (existing, cookies, cookie_expires, cookies_dirty) = {
            let st = self.state.lock().await;
            if let Some(p) = st.profiles.get(account_id) {
                (
                    p.handle.clone(),
                    p.cookies.clone(),
                    p.cookie_expires.clone(),
                    p.cookies_dirty,
                )
            } else {
                (None, HashMap::new(), HashMap::new(), false)
            }
        };
        let mut force_inject = cookies_dirty;
        let candidate = existing.or_else(|| load_persisted_browser_handle(account_id));
        if let Some(mut h) = candidate {
            if close_extra_page_tabs_on_port(h.cdp_port).await {
                if h.pid == 0 || !is_pid_alive(h.pid) {
                    if let Some(real_pid) = resolve_browser_pid(h.cdp_port).await {
                        h.pid = real_pid;
                    }
                }
                {
                    let mut st = self.state.lock().await;
                    if let Some(prof) = st.profiles.get_mut(account_id) {
                        prof.handle = Some(h.clone());
                        prof.last_finished_at = Some(Instant::now());
                    }
                }
                save_persisted_browser_handle(account_id, &h);
                if cookies_dirty && cookies.contains_key("hatch_sess") {
                    inject_profile_cookies(&h, &cookies, &cookie_expires, true).await?;
                    let mut st = self.state.lock().await;
                    if let Some(prof) = st.profiles.get_mut(account_id) {
                        prof.cookies_dirty = false;
                    }
                }
                if let Ok(cdp) = open_page_cdp(h.cdp_port).await {
                    cdp.set_window_minimized(minimized).await;
                    cdp.close().await;
                }
                focus_pid_window(h.pid, minimized);
                return Ok(h);
            }
            let dead_pid = h.pid;
            {
                let mut st = self.state.lock().await;
                if let Some(prof) = st.profiles.get_mut(account_id) {
                    prof.handle = None;
                }
            }
            if dead_pid > 0 {
                let _ = tokio::task::spawn_blocking(move || terminate_pid_tree(dead_pid)).await;
            }
            force_inject = true;
        }
        let spawned = spawn_profile_browser(account_id, minimized).await?;
        {
            let mut st = self.state.lock().await;
            if let Some(prof) = st.profiles.get_mut(account_id) {
                prof.handle = Some(spawned.clone());
                prof.last_finished_at = Some(Instant::now());
            }
        }
        if cookies.contains_key("hatch_sess") {
            inject_profile_cookies(&spawned, &cookies, &cookie_expires, force_inject).await?;
            let mut st = self.state.lock().await;
            if let Some(prof) = st.profiles.get_mut(account_id) {
                prof.cookies_dirty = false;
            }
        }
        Ok(spawned)
    }

    async fn start_manual_watcher(&self, account_id: &str) {
        {
            let mut st = self.state.lock().await;
            let Some(prof) = st.profiles.get_mut(account_id) else {
                return;
            };
            if prof.watcher_running || prof.profile_state != "needs_manual_action" {
                return;
            }
            prof.watcher_running = true;
        }
        let mgr = self.clone();
        let aid = account_id.to_string();
        self.rt.spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(3)).await;
                let (still_waiting, handle_opt) = {
                    let st = mgr.state.lock().await;
                    match st.profiles.get(&aid) {
                        Some(p) => (p.profile_state == "needs_manual_action", p.handle.clone()),
                        None => (false, None),
                    }
                };
                if !still_waiting {
                    break;
                }
                let Some(handle) = handle_opt else {
                    continue;
                };
                if let Some(outcome) = check_manual_login_settled(&handle).await {
                    if outcome.profile_state == "active" {
                        let handle_to_close = {
                            let mut st = mgr.state.lock().await;
                            let Some(p) = st.profiles.get_mut(&aid) else {
                                return;
                            };
                            p.profile_state = "active".to_string();
                            p.last_error.clear();
                            p.quota_exhausted = false;
                            p.quota_exhausted_at = 0.0;
                            p.cooldown_until = 0.0;
                            p.cookies = outcome.cookies;
                            p.cookie_expires = outcome.cookie_expires;
                            if let Some(q) = outcome.quota {
                                p.quota = Some(q);
                            }
                            p.last_finished_at = Some(Instant::now());
                            p.manual_focused_at = None;
                            if !outcome.display_name.is_empty() {
                                p.display_name = outcome.display_name.clone();
                                let prefix = p.email.split('@').next().unwrap_or("");
                                if p.label.is_empty() || p.label == p.email || p.label == prefix {
                                    p.label = outcome.display_name;
                                }
                            }
                            let lbl = if p.label.is_empty() {
                                aid.clone()
                            } else {
                                p.label.clone()
                            };
                            let taken = p.handle.take();
                            st.push_log(&format!("Xác minh xong profile {lbl}"));
                            taken
                        };
                        if let Some(h) = handle_to_close {
                            close_profile_browser(&aid, h).await;
                        }
                        {
                            let mut st = mgr.state.lock().await;
                            if let Some(p) = st.profiles.get_mut(&aid) {
                                p.watcher_running = false;
                                p.last_finished_at = Some(Instant::now());
                            }
                        }
                        mgr.cond.notify_waiters();
                        mgr.push_profiles_sync().await;
                        return;
                    }
                }
            }
            let mut st = mgr.state.lock().await;
            if let Some(p) = st.profiles.get_mut(&aid) {
                p.watcher_running = false;
            }
        });
    }

    async fn finalize_auth_outcome(
        &self,
        account_id: &str,
        res: Result<AutoLoginOutcome, MuseDriverError>,
    ) -> Result<Value, MuseDriverError> {
        let mut need_watcher = false;
        let (handle_to_close, sync_payload) = {
            let mut st = self.state.lock().await;
            let Some(prof) = st.profiles.get_mut(account_id) else {
                return Err(MuseDriverError::new("Profile đã bị xóa", "not_found", 404));
            };
            match res {
                Ok(outcome) => {
                    prof.profile_state = outcome.profile_state.clone();
                    prof.last_error = outcome.error.clone();
                    if !outcome.display_name.is_empty() {
                        prof.display_name = outcome.display_name.clone();
                        let prefix = prof.email.split('@').next().unwrap_or("");
                        if prof.label.is_empty() || prof.label == prof.email || prof.label == prefix {
                            prof.label = outcome.display_name;
                        }
                    }
                    if !outcome.cookies.is_empty() {
                        prof.cookies = outcome.cookies;
                        prof.cookie_expires = outcome.cookie_expires;
                        prof.cookies_dirty = false;
                    }
                    if let Some(q) = outcome.quota {
                        prof.quota = Some(q);
                    }
                    if prof.profile_state == "active" {
                        prof.quota_exhausted = false;
                        prof.quota_exhausted_at = 0.0;
                        prof.cooldown_until = 0.0;
                    } else if prof.profile_state == "needs_manual_action" {
                        need_watcher = true;
                    }
                }
                Err(err) => {
                    prof.profile_state = "error".to_string();
                    prof.last_error = err.message.chars().take(220).collect();
                }
            }
            let handle_opt = if prof.profile_state != "needs_manual_action" {
                prof.manual_focused_at = None;
                prof.handle.take()
            } else {
                None
            };
            if handle_opt.is_none() {
                prof.login_running = false;
                prof.last_finished_at = Some(Instant::now());
            }
            let payload = prof.to_sync_payload();
            let log_lbl = if prof.label.is_empty() {
                account_id.to_string()
            } else {
                prof.label.clone()
            };
            let pstate = prof.profile_state.clone();
            let lerr = prof.last_error.clone();
            match pstate.as_str() {
                "active" => st.push_log(&format!("Profile {log_lbl} đã sẵn sàng")),
                "needs_manual_action" => st.push_log(&format!("Profile {log_lbl} cần xác minh tay")),
                _ => st.push_log(&format!("Đăng nhập {log_lbl}: {lerr}")),
            }
            (handle_opt, payload)
        };

        let final_payload = if let Some(h) = handle_to_close {
            close_profile_browser(account_id, h).await;
            let mut st = self.state.lock().await;
            let Some(prof) = st.profiles.get_mut(account_id) else {
                return Err(MuseDriverError::new("Profile đã bị xóa", "not_found", 404));
            };
            prof.login_running = false;
            prof.last_finished_at = Some(Instant::now());
            prof.to_sync_payload()
        } else {
            sync_payload
        };

        self.cond.notify_waiters();
        if need_watcher {
            self.start_manual_watcher(account_id).await;
        }
        self.push_profiles_sync().await;
        Ok(final_payload)
    }

    async fn run_profile_login(
        &self,
        account_id: &str,
        wait_in_queue: bool,
    ) -> Result<Value, MuseDriverError> {
        let _permit = if wait_in_queue {
            self.login_queue_sem
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| MuseDriverError::new("Hàng đợi đăng nhập đã đóng", "cancelled", 503))?
        } else {
            tokio::time::timeout(
                Duration::from_secs(15),
                self.login_queue_sem.clone().acquire_owned(),
            )
            .await
            .map_err(|_| {
                MuseDriverError::new(
                    "Đang có tài khoản khác đăng nhập tuần tự, vui lòng chờ lượt",
                    "busy",
                    409,
                )
            })?
            .map_err(|_| MuseDriverError::new("Hàng đợi đăng nhập đã đóng", "cancelled", 503))?
        };

        let (email, otp_url, otp_pin) = {
            let mut st = self.state.lock().await;
            let Some(prof) = st.profiles.get_mut(account_id) else {
                return Err(MuseDriverError::new(
                    format!("Không tìm thấy profile '{account_id}'"),
                    "not_found",
                    404,
                ));
            };
            if prof.busy || prof.login_running {
                return Err(MuseDriverError::new("profile busy", "busy", 409));
            }
            prof.profile_state = "logging_in".to_string();
            prof.last_error.clear();
            prof.login_running = true;
            (prof.email.clone(), prof.otp_url.clone(), prof.otp_pin.clone())
        };
        self.push_profiles_sync().await;

        let res = async {
            let handle = self.ensure_browser_handle(account_id, true).await?;
            auto_login_profile(&handle, &email, &otp_url, &otp_pin).await
        }
        .await;

        self.finalize_auth_outcome(account_id, res).await
    }

    async fn check_and_refresh_profile(&self, aid: &str) -> Result<Value, MuseDriverError> {
        {
            let mut st = self.state.lock().await;
            let Some(p) = st.profiles.get_mut(aid) else {
                return Err(MuseDriverError::new("account not found", "not_found", 404));
            };
            if p.busy || p.login_running {
                return Err(MuseDriverError::new("profile busy", "busy", 409));
            }
            p.busy = true;
        }

        let step_res = async {
            let handle = self.ensure_browser_handle(aid, true).await?;
            inspect_account_over_cdp(&handle).await
        }
        .await;

        let handle_to_close = {
            let mut st = self.state.lock().await;
            let Some(p) = st.profiles.get_mut(aid) else {
                return Err(MuseDriverError::new("account not found", "not_found", 404));
            };
            p.manual_focused_at = None;
            p.handle.take()
        };
        if let Some(h) = handle_to_close {
            close_profile_browser(aid, h).await;
        }

        let now = now_secs() as f64;
        let view = {
            let mut st = self.state.lock().await;
            let Some(p) = st.profiles.get_mut(aid) else {
                return Err(MuseDriverError::new("account not found", "not_found", 404));
            };
            p.busy = false;
            p.last_finished_at = Some(Instant::now());
            match &step_res {
                Ok(outcome) => {
                    p.quota = Some(outcome.quota.clone());
                    if !outcome.cookies.is_empty() {
                        p.cookies = outcome.cookies.clone();
                        p.cookie_expires = outcome.cookie_expires.clone();
                        p.cookies_dirty = false;
                    }
                    if !outcome.display_name.is_empty() {
                        p.display_name = outcome.display_name.clone();
                        let prefix = p.email.split('@').next().unwrap_or("");
                        if p.label.is_empty()
                            || p.label == p.email
                            || p.label == prefix
                            || p.label == "muse.ai"
                        {
                            p.label = outcome.display_name.clone();
                        }
                    }
                    p.expire_cooldown_if_due(now);
                    if p.is_in_quota_cooldown(now) {
                        p.quota_exhausted = true;
                        p.profile_state = "quota_exhausted".to_string();
                        if p.quota_exhausted_at <= 0.0 {
                            p.quota_exhausted_at = now;
                        }
                        let refined = compute_cooldown_until(
                            p.quota_exhausted_at,
                            Some(&outcome.quota),
                        );
                        if refined > now {
                            p.cooldown_until = refined;
                        }
                    } else {
                        p.profile_state = "active".to_string();
                        p.last_error.clear();
                    }
                }
                Err(e) => {
                    if e.code == "upstream_auth_error" {
                        p.profile_state = if e.message.contains("xác minh con người") {
                            "needs_manual_action"
                        } else {
                            "error"
                        }
                        .to_string();
                    }
                    p.last_error = e.message.chars().take(240).collect();
                }
            }
            json!({
                "account_id": aid,
                "ok": step_res.is_ok(),
                "quota": p.quota,
                "display_name": p.display_name,
                "profile_state": p.effective_state(),
                "quota_exhausted": p.quota_exhausted,
                "quota_exhausted_at": p.quota_exhausted_at,
                "cooldown_until": p.cooldown_until,
            })
        };

        self.cond.notify_waiters();
        self.push_profiles_sync().await;
        match step_res {
            Ok(_) => Ok(view),
            Err(e) => Err(e),
        }
    }

    async fn apply_gateway_sync(&self, body: &Value) -> Value {
        let mut to_login: Vec<String> = Vec::new();
        let mut disabled_handles: Vec<(String, BrowserHandle)> = Vec::new();
        let gone_pids: Vec<(String, Option<u32>)>;
        let now = now_secs() as f64;
        let info = {
            let mut st = self.state.lock().await;
            st.enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            st.pinned_commit = DEFAULT_PINNED_COMMIT.to_string();

            let empty_arr = Vec::new();
            let incoming = body
                .get("accounts")
                .and_then(|v| v.as_array())
                .unwrap_or(&empty_arr);
            let mut incoming_ids: HashSet<String> = HashSet::new();

            for (idx, raw) in incoming.iter().enumerate() {
                let Some(aid) = raw.get("id").and_then(|v| v.as_str()).map(|s| s.trim().to_string()) else {
                    continue;
                };
                if aid.is_empty() {
                    continue;
                }
                incoming_ids.insert(aid.clone());
                let raw_label = raw.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let raw_email = raw.get("email").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let raw_otp = raw.get("otp_url").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let raw_otp_pin = raw.get("otp_pin").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let _ = raw.get("auth_mode");
                let raw_mode = raw
                    .get("auth_mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("companion_profile");
                let raw_enabled = raw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                let raw_disp = raw
                    .get("display_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let raw_status = raw.get("status").and_then(|v| v.as_str()).unwrap_or("active");
                let raw_pstate = raw
                    .get("profile_state")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let raw_q_ex = raw.get("quota_exhausted").and_then(|v| v.as_bool());
                let raw_q_at = raw
                    .get("quota_exhausted_at")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                let raw_cd_until = raw
                    .get("cooldown_until")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                let raw_last_err = raw
                    .get("last_error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let raw_quota = raw
                    .get("meta")
                    .and_then(|m| m.get("quota"))
                    .or_else(|| raw.get("quota"))
                    .filter(|v| v.is_object())
                    .cloned();
                let mut cookies: HashMap<String, String> = HashMap::new();
                if let Some(cmap) = raw.get("cookies").and_then(|v| v.as_object()) {
                    for (k, v) in cmap {
                        if let Some(s) = v.as_str() {
                            cookies.insert(k.clone(), s.to_string());
                        }
                    }
                }
                let mut cookie_expires: HashMap<String, i64> = HashMap::new();
                if let Some(emap) = raw.get("cookie_expires").and_then(|v| v.as_object()) {
                    for (k, v) in emap {
                        if let Some(n) = v.as_i64() {
                            cookie_expires.insert(k.clone(), n);
                        }
                    }
                }

                let mode = if raw_mode == "cookie"
                    || (raw_email.is_empty() && cookies.contains_key("hatch_sess"))
                {
                    "cookie".to_string()
                } else {
                    "companion_profile".to_string()
                };
                if let Some(existing) = st.profiles.get_mut(&aid) {
                    existing.order = idx;
                    if !raw_label.is_empty() {
                        existing.label = raw_label;
                    }
                    if !raw_email.is_empty() {
                        existing.email = raw_email;
                    }
                    if !raw_otp.is_empty() {
                        existing.otp_url = raw_otp;
                    }
                    if !raw_otp_pin.is_empty() {
                        existing.otp_pin = raw_otp_pin;
                    }
                    existing.auth_mode = mode.clone();
                    existing.enabled = raw_enabled;
                    if existing.quota.is_none() && raw_quota.is_some() {
                        existing.quota = raw_quota;
                    }
                    if !raw_enabled && existing.can_close_browser(false, Instant::now()) {
                        if let Some(h) = existing.handle.take() {
                            existing.manual_focused_at = None;
                            disabled_handles.push((aid.clone(), h));
                        }
                    }
                    let force_switch = body
                        .get("force_switch")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let raw_says_exhausted = raw_q_ex == Some(true)
                        || raw_cd_until > now
                        || raw_pstate == "quota_exhausted"
                        || raw_status == "cooling";
                    if !existing.busy {
                        if raw_q_at > 0.0 && existing.quota_exhausted_at <= 0.0 {
                            existing.quota_exhausted_at = raw_q_at;
                        }
                        if raw_cd_until > 0.0 && existing.cooldown_until <= 0.0 {
                            existing.cooldown_until = raw_cd_until;
                        }
                        if raw_says_exhausted && !existing.quota_exhausted {
                            existing.quota_exhausted = true;
                            if existing.quota_exhausted_at <= 0.0 {
                                existing.quota_exhausted_at = if raw_q_at > 0.0 { raw_q_at } else { now };
                            }
                            if existing.cooldown_until <= 0.0 {
                                existing.cooldown_until = if raw_cd_until > 0.0 {
                                    raw_cd_until
                                } else {
                                    compute_cooldown_until(
                                        existing.quota_exhausted_at,
                                        existing.quota.as_ref(),
                                    )
                                };
                            }
                            existing.profile_state = "quota_exhausted".to_string();
                            if existing.last_error.is_empty() && !raw_last_err.is_empty() {
                                existing.last_error = raw_last_err;
                            }
                        } else if force_switch
                            && raw_enabled
                            && raw_status == "active"
                            && (existing.quota_exhausted || existing.profile_state == "quota_exhausted")
                        {
                            existing.quota_exhausted = false;
                            existing.quota_exhausted_at = 0.0;
                            existing.cooldown_until = 0.0;
                            existing.profile_state = "active".to_string();
                            existing.last_error.clear();
                        }
                        existing.expire_cooldown_if_due(now);
                    }
                    let sess_changed = !cookies.is_empty()
                        && (existing.cookies.is_empty()
                            || existing.cookies.get("hatch_sess") != cookies.get("hatch_sess"));
                    if sess_changed {
                        existing.cookies = cookies;
                        existing.cookie_expires = cookie_expires;
                        existing.cookies_dirty = true;
                        if existing.cookies.contains_key("hatch_sess")
                            && !raw_says_exhausted
                            && raw_status == "active"
                            && (mode == "cookie" || raw_pstate == "active")
                        {
                            existing.profile_state = "active".to_string();
                            existing.quota_exhausted = false;
                            existing.quota_exhausted_at = 0.0;
                            existing.cooldown_until = 0.0;
                            existing.last_error.clear();
                        }
                    }
                } else {
                    let has_sess = cookies.contains_key("hatch_sess");
                    let pstate = if !raw_pstate.trim().is_empty() {
                        raw_pstate.trim().to_string()
                    } else if has_sess {
                        "active".to_string()
                    } else {
                        "provisioning".to_string()
                    };
                    let q_ex = raw_q_ex.unwrap_or(raw_status == "cooling" || pstate == "quota_exhausted");
                    let q_at = if q_ex {
                        if raw_q_at > 0.0 { raw_q_at } else { now }
                    } else {
                        0.0
                    };
                    let cd_until = if q_ex {
                        if raw_cd_until > 0.0 {
                            raw_cd_until
                        } else {
                            compute_cooldown_until(q_at, raw_quota.as_ref())
                        }
                    } else {
                        0.0
                    };
                    let mut prof = ProfileRuntime {
                        id: aid.clone(),
                        order: idx,
                        label: raw_label,
                        email: raw_email.clone(),
                        otp_url: raw_otp.clone(),
                        otp_pin: raw_otp_pin,
                        auth_mode: mode.clone(),
                        enabled: raw_enabled,
                        profile_state: pstate.clone(),
                        display_name: raw_disp,
                        quota_exhausted: q_ex,
                        quota_exhausted_at: q_at,
                        cooldown_until: cd_until,
                        quota: raw_quota,
                        last_error: raw_last_err,
                        cookies,
                        cookie_expires,
                        cookies_dirty: has_sess,
                        busy: false,
                        handle: None,
                        login_running: false,
                        watcher_running: false,
                        last_finished_at: None,
                        manual_focused_at: None,
                    };
                    prof.expire_cooldown_if_due(now);
                    let need_login = st.enabled
                        && raw_enabled
                        && !prof.is_in_quota_cooldown(now)
                        && mode == "companion_profile"
                        && prof.profile_state == "provisioning"
                        && !raw_email.is_empty()
                        && !raw_otp.is_empty();
                    st.profiles.insert(aid.clone(), prof);
                    if need_login {
                        to_login.push(aid);
                    }
                }
            }

            let gone_ids: Vec<String> = st
                .profiles
                .keys()
                .filter(|k| !incoming_ids.contains(*k))
                .cloned()
                .collect();
            let mut removed = Vec::new();
            for gid in gone_ids {
                if let Some(p) = st.profiles.remove(&gid) {
                    if st.sticky_id == gid {
                        st.sticky_id.clear();
                    }
                    removed.push((gid, p.handle.map(|h| h.pid)));
                }
            }
            gone_pids = removed;
            st.build_worker_info()
        };

        self.cond.notify_waiters();
        Self::close_browser_batch(disabled_handles).await;
        for (gid, pid_opt) in gone_pids {
            let _ = tokio::task::spawn_blocking(move || purge_profile_dir(&gid, pid_opt)).await;
        }
        if !to_login.is_empty() {
            let mgr = self.clone();
            self.rt.spawn(async move {
                for (idx, aid) in to_login.into_iter().enumerate() {
                    if idx > 0 {
                        tokio::time::sleep(jitter_ms(4_000, 8_000)).await;
                    }
                    let still_provisioning = {
                        let st = mgr.state.lock().await;
                        st.profiles
                            .get(&aid)
                            .map(|p| {
                                p.enabled
                                    && p.profile_state == "provisioning"
                                    && !p.login_running
                            })
                            .unwrap_or(false)
                    };
                    if !still_provisioning {
                        continue;
                    }
                    let _ = mgr.run_profile_login(&aid, true).await;
                }
            });
        }
        json!({"ok": true, "info": info})
    }

    async fn purge_profile(&self, account_id: &str) -> Value {
        let pid_opt = {
            let mut st = self.state.lock().await;
            if st.sticky_id == account_id {
                st.sticky_id.clear();
            }
            st.profiles
                .remove(account_id)
                .and_then(|p| p.handle.map(|h| h.pid))
        };
        let aid = account_id.to_string();
        let _ = tokio::task::spawn_blocking(move || purge_profile_dir(&aid, pid_opt)).await;
        self.cond.notify_waiters();
        json!({"purged": account_id})
    }

    async fn acquire_profile(
        &self,
        tried_ids: &HashSet<String>,
        cancel_flag: &AtomicBool,
        wait_timeout_sec: f64,
    ) -> Result<String, MuseDriverError> {
        self.acquire_profile_preferring(tried_ids, None, cancel_flag, wait_timeout_sec)
            .await
    }

    async fn acquire_profile_preferring(
        &self,
        tried_ids: &HashSet<String>,
        preferred_id: Option<&str>,
        cancel_flag: &AtomicBool,
        wait_timeout_sec: f64,
    ) -> Result<String, MuseDriverError> {
        let pref_wait_start = Instant::now();
        let deadline = pref_wait_start + Duration::from_secs_f64(wait_timeout_sec);
        loop {
            if cancel_flag.load(Ordering::Relaxed) {
                return Err(MuseDriverError::new("Đã hủy tác vụ", "cancelled", 499));
            }
            let now = now_secs() as f64;
            let mut sync_needed = false;
            let picked: Result<Option<String>, MuseDriverError> = {
                let mut st = self.state.lock().await;
                if st.expire_due_cooldowns(now) {
                    sync_needed = true;
                }
                let pref_pick = preferred_id
                    .map(str::trim)
                    .filter(|p| !p.is_empty() && !tried_ids.contains(*p))
                    .and_then(|p| {
                        st.profiles
                            .get(p)
                            .filter(|prof| prof.is_healthy_for_work(now))
                            .map(|prof| (p.to_string(), prof.busy))
                    });
                if let Some((pref_key, is_busy)) = pref_pick {
                    if !is_busy {
                        st.sticky_id = pref_key.clone();
                        if let Some(prof) = st.profiles.get_mut(&pref_key) {
                            prof.busy = true;
                            prof.profile_state = "busy".to_string();
                        }
                        Ok(Some(pref_key))
                    } else if pref_wait_start.elapsed() < Duration::from_secs(15) {
                        Ok(None)
                    } else {
                        let idle_id = st
                            .ordered_profiles()
                            .into_iter()
                            .find(|p| {
                                !tried_ids.contains(&p.id)
                                    && p.is_healthy_for_work(now)
                                    && !p.busy
                            })
                            .map(|p| p.id.clone());
                        if let Some(chosen_id) = idle_id {
                            st.sticky_id = chosen_id.clone();
                            if let Some(p) = st.profiles.get_mut(&chosen_id) {
                                p.busy = true;
                                p.profile_state = "busy".to_string();
                            }
                            Ok(Some(chosen_id))
                        } else {
                            Ok(None)
                        }
                    }
                } else {
                    let candidate_ids: Vec<String> = st
                        .ordered_profiles()
                        .into_iter()
                        .filter(|p| !tried_ids.contains(&p.id) && p.is_healthy_for_work(now))
                        .map(|p| p.id.clone())
                        .collect();
                    if candidate_ids.is_empty() {
                        let standby_ids: Vec<String> = st
                            .ordered_profiles()
                            .into_iter()
                            .filter(|p| {
                                !tried_ids.contains(&p.id)
                                    && p.can_auto_promote_from_standby(now)
                                    && !p.busy
                            })
                            .map(|p| p.id.clone())
                            .collect();
                        if let Some(chosen_id) = standby_ids.into_iter().next() {
                            let mut promoted_lbl = chosen_id.clone();
                            if let Some(p) = st.profiles.get_mut(&chosen_id) {
                                p.enabled = true;
                                p.busy = true;
                                p.profile_state = "busy".to_string();
                                if !p.label.is_empty() {
                                    promoted_lbl = p.label.clone();
                                }
                            }
                            st.sticky_id = chosen_id.clone();
                            st.push_log(&format!(
                                "Tự động chuyển sang tài khoản dự phòng {promoted_lbl}"
                            ));
                            sync_needed = true;
                            Ok(Some(chosen_id))
                        } else {
                            let has_enabled = st.profiles.values().any(|p| p.enabled);
                            let all_manual = has_enabled
                                && st
                                    .profiles
                                    .values()
                                    .filter(|p| p.enabled)
                                    .all(|p| p.profile_state == "needs_manual_action");
                            if all_manual {
                                Err(MuseDriverError::new(
                                    "Tất cả profile đang chờ xác minh tay - bấm Hiện cửa sổ trên Studio",
                                    "upstream_auth_error",
                                    401,
                                ))
                            } else {
                                Err(MuseDriverError::new(
                                    "Tất cả profile muse.ai đã hết quota hoặc chưa sẵn sàng",
                                    "upstream_quota_exhausted",
                                    429,
                                ))
                            }
                        }
                    } else {
                        let idle_id = candidate_ids
                            .into_iter()
                            .find(|id| st.profiles.get(id).map(|p| !p.busy).unwrap_or(false));
                        if let Some(chosen_id) = idle_id {
                            st.sticky_id = chosen_id.clone();
                            if let Some(p) = st.profiles.get_mut(&chosen_id) {
                                p.busy = true;
                                p.profile_state = "busy".to_string();
                            }
                            Ok(Some(chosen_id))
                        } else {
                            Ok(None)
                        }
                    }
                }
            };
            match picked {
                Ok(Some(chosen_id)) => {
                    if sync_needed {
                        let sync_mgr = self.clone();
                        self.rt.spawn(async move {
                            sync_mgr.push_profiles_sync().await;
                        });
                    }
                    return Ok(chosen_id);
                }
                Ok(None) => {
                    if sync_needed {
                        let sync_mgr = self.clone();
                        self.rt.spawn(async move {
                            sync_mgr.push_profiles_sync().await;
                        });
                    }
                }
                Err(err) => return Err(err),
            }
            if Instant::now() >= deadline {
                return Err(MuseDriverError::new(
                    "Tất cả profile đều đang bận quá thời gian chờ",
                    "timeout",
                    504,
                ));
            }
            let _ = tokio::time::timeout(Duration::from_secs(3), self.cond.notified()).await;
        }
    }

    async fn release_and_should_failover(
        &self,
        pid: &str,
        prof_label: &str,
        exc: &MuseDriverError,
    ) -> bool {
        if exc.code == "upstream_quota_exhausted"
            || exc.code == "upstream_feature_unavailable"
            || exc.status_code == 429
            || exc.status_code == 403
        {
            if exc.code == "upstream_region_blocked" {
                self.release_profile(pid, None, Some("active"), Some(&exc.message))
                    .await;
                return false;
            }
            {
                let mut st = self.state.lock().await;
                st.push_log(&format!("{prof_label} hết quota/quyền -> tự chuyển profile khác"));
            }
            self.release_profile(
                pid,
                Some(true),
                Some("quota_exhausted"),
                Some(&exc.message),
            )
            .await;
            self.push_profiles_sync().await;
            return true;
        }
        if exc.code == "upstream_auth_error" {
            self.release_profile(
                pid,
                None,
                Some("needs_manual_action"),
                Some(&exc.message),
            )
            .await;
            self.start_manual_watcher(pid).await;
            self.push_profiles_sync().await;
            return true;
        }
        if exc.code == "upstream_overloaded" {
            {
                let mut st = self.state.lock().await;
                st.push_log(&format!(
                    "{prof_label} gặp quá tải mô hình -> thử profile khác nếu còn"
                ));
            }
            self.release_profile(pid, None, Some("active"), Some(&exc.message))
                .await;
            self.push_profiles_sync().await;
            return true;
        }
        self.release_profile(pid, None, Some("active"), Some(&exc.message))
            .await;
        false
    }

    async fn release_profile(
        &self,
        account_id: &str,
        quota_exhausted: Option<bool>,
        next_state: Option<&str>,
        last_error: Option<&str>,
    ) {
        let now = now_secs() as f64;
        let handle_to_close = {
            let mut st = self.state.lock().await;
            let clear_sticky = quota_exhausted == Some(true) && st.sticky_id == account_id;
            let mut closing: Option<BrowserHandle> = None;
            if let Some(p) = st.profiles.get_mut(account_id) {
                p.last_finished_at = Some(Instant::now());
                if let Some(qex) = quota_exhausted {
                    p.quota_exhausted = qex;
                    if qex {
                        if p.quota_exhausted_at <= 0.0 {
                            p.quota_exhausted_at = now;
                        }
                        p.cooldown_until = compute_cooldown_until(
                            p.quota_exhausted_at,
                            p.quota.as_ref(),
                        );
                    } else {
                        p.quota_exhausted_at = 0.0;
                        p.cooldown_until = 0.0;
                    }
                }
                if let Some(ns) = next_state {
                    p.profile_state = ns.to_string();
                } else if !p.quota_exhausted && p.profile_state == "busy" {
                    p.profile_state = "active".to_string();
                }
                if let Some(err) = last_error {
                    p.last_error = err.to_string();
                }
                p.busy = false;
                if quota_exhausted == Some(true) && p.can_close_browser(false, Instant::now()) {
                    p.manual_focused_at = None;
                    closing = p.handle.take();
                    p.busy = true;
                }
            }
            if clear_sticky {
                st.sticky_id.clear();
            }
            closing
        };
        if let Some(h) = handle_to_close {
            close_profile_browser(account_id, h).await;
            let mut st = self.state.lock().await;
            if let Some(p) = st.profiles.get_mut(account_id) {
                p.busy = false;
            }
        }
        self.cond.notify_waiters();
    }

    fn launch_media_task(&self, kind: &str, body: &Value) -> Value {
        let now = now_secs();
        let tid = format!(
            "{}_{}",
            if kind == "video" { "vid" } else { "img" },
            random_hex(8)
        );
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let model = body
            .get("model")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(if kind == "video" {
                "muse-video"
            } else {
                "muse-image"
            })
            .to_string();
        let rec = MediaTaskRecord {
            id: tid.clone(),
            object: if kind == "video" { "video" } else { "image.task" }.to_string(),
            status: "queued".to_string(),
            progress: 0,
            created_at: now,
            model,
            result: None,
            error: None,
            cancel_flag: Arc::clone(&cancel_flag),
        };
        let preview = rec.to_json();

        let prompt = body
            .get("prompt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let size = body
            .get("size")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let duration = body
            .get("duration")
            .or_else(|| body.get("seconds"))
            .cloned()
            .unwrap_or(Value::Null);
        let mut refs: Vec<String> = Vec::new();
        if kind == "image" {
            if let Some(arr) = body.get("image").and_then(|v| v.as_array()) {
                for item in arr.iter().take(4) {
                    if let Some(s) = item.as_str() {
                        if !s.is_empty() {
                            refs.push(s.to_string());
                        }
                    }
                }
            } else if let Some(s) = body.get("image").and_then(|v| v.as_str()) {
                if !s.is_empty() {
                    refs.push(s.to_string());
                }
            }
        } else {
            if let Some(s) = body
                .get("reference_video")
                .or_else(|| body.get("video"))
                .and_then(|v| v.as_str())
            {
                if !s.is_empty() {
                    refs.push(s.to_string());
                }
            }
            if let Some(s) = body
                .get("image")
                .or_else(|| body.get("input_reference"))
                .and_then(|v| v.as_str())
            {
                if !s.is_empty() {
                    refs.push(s.to_string());
                }
            }
            if let Some(s) = body.get("end_image").and_then(|v| v.as_str()) {
                if !s.is_empty() {
                    refs.push(s.to_string());
                }
            }
        }

        self.active_tasks_flag.store(true, Ordering::Relaxed);
        let mgr = self.clone();
        let kind_owned = kind.to_string();
        let tid_owned = tid.clone();
        self.rt.spawn(async move {
            {
                let mut st = mgr.state.lock().await;
                let cutoff = now.saturating_sub(3600);
                st.tasks.retain(|_, v| v.created_at >= cutoff);
                st.tasks.insert(tid_owned.clone(), rec);
                st.refresh_active_flag();
            }
            mgr.execute_media_task(&tid_owned, &kind_owned, &prompt, &size, duration, &refs, &cancel_flag)
                .await;
        });
        preview
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_media_task(
        &self,
        tid: &str,
        kind: &str,
        prompt: &str,
        size: &str,
        duration: Value,
        refs: &[String],
        cancel_flag: &AtomicBool,
    ) {
        {
            let mut st = self.state.lock().await;
            if let Some(t) = st.tasks.get_mut(tid) {
                t.status = "running".to_string();
            }
        }
        let mut tried_ids: HashSet<String> = HashSet::new();
        let mut last_err: Option<MuseDriverError> = None;

        let final_res: Result<(), MuseDriverError> = loop {
            if cancel_flag.load(Ordering::Relaxed) {
                let mut st = self.state.lock().await;
                if let Some(t) = st.tasks.get_mut(tid) {
                    t.status = "cancelled".to_string();
                }
                st.refresh_active_flag();
                return;
            }
            let pid = match self.acquire_profile(&tried_ids, cancel_flag, 420.0).await {
                Ok(id) => id,
                Err(acq_err) => {
                    let chosen_err = if acq_err.code == "upstream_quota_exhausted" {
                        match last_err {
                            Some(prev)
                                if prev.code != "upstream_quota_exhausted"
                                    && prev.code != "upstream_feature_unavailable" =>
                            {
                                prev
                            }
                            Some(_) => MuseDriverError::new(
                                "Tất cả profile trong Pool đã hết quota - hãy thêm profile mới hoặc chờ hồi quota",
                                "upstream_quota_exhausted",
                                429,
                            ),
                            None => acq_err,
                        }
                    } else if tried_ids.is_empty() {
                        last_err.unwrap_or(acq_err)
                    } else {
                        acq_err
                    };
                    break Err(chosen_err);
                }
            };
            tried_ids.insert(pid.clone());

            let (prof_label, prev_finished) = {
                let mut st = self.state.lock().await;
                let (lbl, last_fin) = st
                    .profiles
                    .get(&pid)
                    .map(|p| {
                        let name = if p.label.is_empty() {
                            p.id.clone()
                        } else {
                            p.label.clone()
                        };
                        (name, p.last_finished_at)
                    })
                    .unwrap_or_else(|| (pid.clone(), None));
                st.push_log(&format!("Dùng {lbl} để tạo {kind} ({tid})"));
                (lbl, last_fin)
            };

            if let Some(last_fin) = prev_finished {
                let target_gap = jitter_ms(3_500, 6_500);
                while last_fin.elapsed() < target_gap {
                    if cancel_flag.load(Ordering::Relaxed) {
                        self.release_profile(&pid, None, Some("active"), None).await;
                        let mut st = self.state.lock().await;
                        if let Some(t) = st.tasks.get_mut(tid) {
                            t.status = "cancelled".to_string();
                        }
                        st.refresh_active_flag();
                        return;
                    }
                    let rem = target_gap.saturating_sub(last_fin.elapsed());
                    tokio::time::sleep(rem.min(Duration::from_millis(400))).await;
                }
            }

            let step_res = async {
                let handle = self.ensure_browser_handle(&pid, true).await?;
                run_media_over_cdp(
                    &handle,
                    kind,
                    prompt,
                    size,
                    duration.clone(),
                    refs,
                    cancel_flag,
                    |pct| {
                        let tid_s = tid.to_string();
                        if let Ok(mut st) = self.state.try_lock() {
                            if let Some(t) = st.tasks.get_mut(&tid_s) {
                                t.progress = pct;
                            }
                        };
                    },
                )
                .await
            }
            .await;

            match step_res {
                Ok(out) => {
                    self.release_profile(&pid, Some(false), Some("active"), Some("")).await;
                    self.push_profiles_sync().await;
                    let local_url = format!("http://127.0.0.1:23264/v1/media/{}", out.filename);
                    let result_json = if kind == "image" {
                        json!({
                            "created": now_secs(),
                            "data": [{"url": local_url, "revised_prompt": prompt}],
                        })
                    } else {
                        json!({
                            "url": local_url,
                            "mime": out.mime,
                            "width": out.width,
                            "height": out.height,
                        })
                    };
                    let mut st = self.state.lock().await;
                    if let Some(t) = st.tasks.get_mut(tid) {
                        t.progress = 100;
                        t.status = "succeeded".to_string();
                        t.result = Some(result_json);
                    }
                    st.refresh_active_flag();
                    st.push_log(&format!("Hoàn tất {tid} -> {} ({prof_label})", out.filename));
                    break Ok(());
                }
                Err(exc) => {
                    if exc.code == "cancelled" || cancel_flag.load(Ordering::Relaxed) {
                        self.release_profile(&pid, None, Some("active"), None).await;
                        let mut st = self.state.lock().await;
                        if let Some(t) = st.tasks.get_mut(tid) {
                            t.status = "cancelled".to_string();
                        }
                        st.refresh_active_flag();
                        return;
                    }
                    if self.release_and_should_failover(&pid, &prof_label, &exc).await {
                        last_err = Some(exc);
                        continue;
                    }
                    break Err(exc);
                }
            }
        };

        if let Err(err) = final_res {
            {
                let mut st = self.state.lock().await;
                if let Some(t) = st.tasks.get_mut(tid) {
                    t.status = "failed".to_string();
                    t.error = Some(json!({"code": err.code, "message": err.message}));
                }
                st.refresh_active_flag();
                st.push_log(&format!("Lỗi {tid}: {}", err.message));
            }
            self.push_profiles_sync().await;
        }
    }

    async fn handle_rpc(
        &self,
        method: &str,
        path: &str,
        body: &Value,
    ) -> (u16, Value, Vec<u8>) {
        let json_resp = |status: u16, payload: Value| -> (u16, Value, Vec<u8>) {
            (
                status,
                json!({"content-type": "application/json"}),
                payload.to_string().into_bytes(),
            )
        };

        if method == "GET" && path == "/healthz" {
            return json_resp(
                200,
                json!({"ok": true, "driver": "tauri-rust-cdp", "version": INSTALLED_VERSION}),
            );
        }

        if method == "GET" && path.starts_with("/v1/media/") {
            let clean = path["/v1/media/".len()..]
                .split(['/', '?'])
                .next()
                .unwrap_or("");
            let valid = (clean.starts_with("vid_") || clean.starts_with("img_"))
                && !clean.contains("..")
                && !clean.contains('\\');
            if !valid {
                return json_resp(404, json!({"detail": "media not found"}));
            }
            let fpath = media_root().join(clean);
            let Ok(bytes) = fs::read(&fpath) else {
                return json_resp(404, json!({"detail": "media not found"}));
            };
            let ext = fpath
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let mime = match ext.as_str() {
                "mp4" => "video/mp4",
                "webm" => "video/webm",
                "mov" => "video/quicktime",
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                _ => "application/octet-stream",
            };
            return (200, json!({"content-type": mime}), bytes);
        }

        if path == "/__worker__/sync" && method == "POST" {
            return json_resp(200, self.apply_gateway_sync(body).await);
        }

        if path == "/__worker__/status" {
            let st = self.state.lock().await;
            return json_resp(200, json!({"ok": true, "info": st.build_worker_info()}));
        }

        if path == "/__worker__/restart" && method == "POST" {
            let now = now_secs() as f64;
            let info = {
                let mut st = self.state.lock().await;
                st.expire_due_cooldowns(now);
                st.push_log("Đã làm mới trạng thái Muse Pool");
                st.build_worker_info()
            };
            return json_resp(200, json!({"ok": true, "info": info}));
        }

        if path == "/__worker__/update" && method == "POST" {
            let requested = body
                .get("target_sha")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let target = if requested.is_empty() {
                DEFAULT_PINNED_COMMIT.to_string()
            } else {
                requested
            };
            if target != DEFAULT_PINNED_COMMIT {
                let short_pin = &DEFAULT_PINNED_COMMIT[..7];
                let short_target: String = target.chars().take(7).collect();
                return json_resp(
                    400,
                    json!({
                        "error": {
                            "code": "EXTENSION_UPDATE_REQUIRES_REBUILD",
                            "message": format!("Tauri Worker đang ghim ở commit {short_pin}; cần build lại bản desktop mới để lên {short_target}")
                        }
                    }),
                );
            }
            let info = {
                let mut st = self.state.lock().await;
                st.pinned_commit = DEFAULT_PINNED_COMMIT.to_string();
                st.push_log(&format!("Xác nhận phiên bản Muse Worker {}", &DEFAULT_PINNED_COMMIT[..7]));
                st.build_worker_info()
            };
            return json_resp(200, json!({"ok": true, "info": info}));
        }

        if path == "/__worker__/rollback" && method == "POST" {
            return json_resp(
                400,
                json!({
                    "error": {
                        "code": "NO_PREVIOUS_VERSION",
                        "message": "Tauri Worker dùng mã tích hợp sẵn, không hỗ trợ rollback trực tuyến"
                    }
                }),
            );
        }

        if path == "/__worker__/browsers/close-idle" && method == "POST" {
            let closed = self.close_idle_browsers(false, None).await;
            return json_resp(200, json!({"ok": true, "closed": closed}));
        }

        if path.starts_with("/__worker__/profiles/") && method == "POST" {
            let rest = &path["/__worker__/profiles/".len()..];
            let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
            if parts.len() == 2 {
                let (aid, action) = (parts[0], parts[1]);
                if action == "login" {
                    return match self.run_profile_login(aid, false).await {
                        Ok(prof) => json_resp(200, json!({"ok": true, "profile": prof})),
                        Err(e) => json_resp(
                            e.status_code,
                            json!({"error": {"code": e.code, "message": e.message}}),
                        ),
                    };
                }
                if action == "focus" || action == "minimize" {
                    return match self.focus_profile(aid, action == "minimize").await {
                        Ok(res) => json_resp(200, res),
                        Err(msg) => json_resp(404, json!({"error": {"code": "not_found", "message": msg}})),
                    };
                }
                if action == "purge" {
                    return json_resp(200, self.purge_profile(aid).await);
                }
            }
        }

        if path == "/admin/accounts" && method == "GET" {
            let st = self.state.lock().await;
            let data: Vec<Value> = st
                .ordered_profiles()
                .into_iter()
                .map(|p| p.to_admin_view())
                .collect();
            return json_resp(200, json!({"data": data}));
        }

        if path.starts_with("/admin/accounts/")
            && !path["/admin/accounts/".len()..].contains('/')
            && method == "PATCH"
        {
            let aid = path["/admin/accounts/".len()..].trim_matches('/');
            let handle_to_stop = {
                let mut st = self.state.lock().await;
                let Some(p) = st.profiles.get_mut(aid) else {
                    return json_resp(
                        404,
                        json!({"error": {"code": "not_found", "message": "account not found"}}),
                    );
                };
                if let Some(en) = body.get("enabled").and_then(|v| v.as_bool()) {
                    p.enabled = en;
                }
                if !p.enabled && p.can_close_browser(false, Instant::now()) {
                    p.manual_focused_at = None;
                    p.handle.take()
                } else {
                    None
                }
            };
            if let Some(h) = handle_to_stop {
                close_profile_browser(aid, h).await;
            }
            self.cond.notify_waiters();
            return json_resp(200, json!({"ok": true}));
        }

        if path.starts_with("/admin/accounts/") && path.ends_with("/reset") && method == "POST" {
            let aid = path["/admin/accounts/".len()..path.len() - "/reset".len()].trim_matches('/');
            self.release_profile(aid, Some(false), Some("active"), Some(""))
                .await;
            return json_resp(200, json!({"status": "active"}));
        }

        if path.starts_with("/admin/accounts/") && path.ends_with("/renew") && method == "POST" {
            let aid = path["/admin/accounts/".len()..path.len() - "/renew".len()].trim_matches('/');
            return match self.check_and_refresh_profile(aid).await {
                Ok(view) => json_resp(200, view),
                Err(e) => json_resp(
                    e.status_code,
                    json!({"ok": false, "error": e.message}),
                ),
            };
        }

        if path.starts_with("/admin/accounts/") && path.ends_with("/quota") && method == "GET" {
            let aid = path["/admin/accounts/".len()..path.len() - "/quota".len()].trim_matches('/');
            return match self.check_and_refresh_profile(aid).await {
                Ok(view) => json_resp(200, view),
                Err(e) => json_resp(
                    e.status_code,
                    json!({"error": {"code": e.code, "message": e.message}}),
                ),
            };
        }

        if path == "/v1/videos" && method == "POST" {
            return json_resp(200, self.launch_media_task("video", body));
        }

        if path.starts_with("/v1/videos/") && method == "GET" {
            let tid = path["/v1/videos/".len()..].split('?').next().unwrap_or("");
            let st = self.state.lock().await;
            return match st.tasks.get(tid) {
                Some(t) => json_resp(200, t.to_json()),
                None => json_resp(404, json!({"error": {"code": "not_found", "message": "task not found"}})),
            };
        }

        if path == "/v1/images/generations" && method == "POST" {
            return json_resp(200, self.launch_media_task("image", body));
        }

        if path.starts_with("/v1/images/generations/") && method == "GET" {
            let tid = path["/v1/images/generations/".len()..]
                .split('?')
                .next()
                .unwrap_or("");
            let st = self.state.lock().await;
            return match st.tasks.get(tid) {
                Some(t) => json_resp(200, t.to_json()),
                None => json_resp(404, json!({"error": {"code": "not_found", "message": "task not found"}})),
            };
        }

        if path.starts_with("/admin/tasks/") && path.ends_with("/cancel") && method == "POST" {
            let tid = path["/admin/tasks/".len()..path.len() - "/cancel".len()].trim_matches('/');
            let mut st = self.state.lock().await;
            let cancelled = if let Some(t) = st.tasks.get_mut(tid) {
                t.cancel_flag.store(true, Ordering::Relaxed);
                if t.status == "queued" {
                    t.status = "cancelled".to_string();
                }
                true
            } else {
                false
            };
            st.refresh_active_flag();
            return json_resp(200, json!({"cancelled": cancelled}));
        }

        if path == "/v1/chat/completions" && method == "POST" {
            let msgs = body.get("messages").cloned().unwrap_or_else(|| json!([]));
            let model = body
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or("muse-spark-1.3")
                .to_string();
            let preferred_id = body
                .pointer("/muse_session/preferred_account_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let req_thread_url = body
                .pointer("/muse_session/thread_url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let cancel = AtomicBool::new(false);
            let mut tried_ids: HashSet<String> = HashSet::new();
            let mut last_err: Option<MuseDriverError> = None;

            loop {
                let pid = match self
                    .acquire_profile_preferring(&tried_ids, preferred_id.as_deref(), &cancel, 90.0)
                    .await
                {
                    Ok(id) => id,
                    Err(acq_err) => {
                        let chosen_err = if acq_err.code == "upstream_quota_exhausted" {
                            match last_err {
                                Some(prev)
                                    if prev.code != "upstream_quota_exhausted"
                                        && prev.code != "upstream_feature_unavailable" =>
                                {
                                    prev
                                }
                                Some(_) => MuseDriverError::new(
                                    "Tất cả profile trong Pool đã hết quota - hãy thêm profile mới hoặc chờ hồi quota",
                                    "upstream_quota_exhausted",
                                    429,
                                ),
                                None => acq_err,
                            }
                        } else if tried_ids.is_empty() {
                            last_err.unwrap_or(acq_err)
                        } else {
                            acq_err
                        };
                        return json_resp(
                            chosen_err.status_code,
                            json!({"error": {"code": chosen_err.code, "message": chosen_err.message}}),
                        );
                    }
                };
                tried_ids.insert(pid.clone());
                let prof_label = {
                    let st = self.state.lock().await;
                    st.profiles
                        .get(&pid)
                        .map(|p| {
                            if p.label.is_empty() {
                                p.id.clone()
                            } else {
                                p.label.clone()
                            }
                        })
                        .unwrap_or_else(|| pid.clone())
                };
                let resume_url = if preferred_id.as_deref() == Some(pid.as_str()) {
                    req_thread_url.as_deref()
                } else {
                    None
                };
                let chat_res = async {
                    let handle = self.ensure_browser_handle(&pid, true).await?;
                    run_chat_session_over_cdp(&handle, msgs.clone(), resume_url).await
                }
                .await;
                match chat_res {
                    Ok((reply, thread_url)) => {
                        self.release_profile(&pid, Some(false), Some("active"), Some(""))
                            .await;
                        self.push_profiles_sync().await;
                        return json_resp(
                            200,
                            json!({
                                "id": format!("chatcmpl-{}", random_hex(12)),
                                "object": "chat.completion",
                                "created": now_secs(),
                                "model": model,
                                "muse_account_id": pid,
                                "muse_thread_url": thread_url,
                                "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                            }),
                        );
                    }
                    Err(exc) => {
                        if self.release_and_should_failover(&pid, &prof_label, &exc).await {
                            last_err = Some(exc);
                            continue;
                        }
                        return json_resp(
                            exc.status_code,
                            json!({"error": {"code": exc.code, "message": exc.message}}),
                        );
                    }
                }
            }
        }

        json_resp(
            404,
            json!({"error": {"code": "not_found", "message": format!("Unsupported route {path}")}}),
        )
    }
}

trait MergeUiState {
    fn max_with(self, prev: LocalMuseWorkerState) -> LocalMuseWorkerState;
}

impl MergeUiState for LocalMuseWorkerState {
    fn max_with(mut self, prev: LocalMuseWorkerState) -> LocalMuseWorkerState {
        if self.gateway_url.is_empty() {
            self.gateway_url = prev.gateway_url;
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_profile(
        id: &str,
        auth_mode: &str,
        enabled: bool,
        quota_exhausted: bool,
        has_sess: bool,
    ) -> ProfileRuntime {
        let mut cookies = HashMap::new();
        if has_sess {
            cookies.insert("hatch_sess".to_string(), format!("sess_{id}"));
        }
        ProfileRuntime {
            id: id.to_string(),
            order: 0,
            label: id.to_string(),
            email: format!("{id}@example.com"),
            otp_url: String::new(),
            otp_pin: String::new(),
            auth_mode: auth_mode.to_string(),
            enabled,
            profile_state: if quota_exhausted {
                "quota_exhausted".to_string()
            } else {
                "active".to_string()
            },
            display_name: String::new(),
            quota_exhausted,
            quota_exhausted_at: 0.0,
            cooldown_until: 0.0,
            quota: None,
            last_error: String::new(),
            cookies,
            cookie_expires: HashMap::new(),
            cookies_dirty: false,
            busy: false,
            handle: None,
            login_running: false,
            watcher_running: false,
            last_finished_at: None,
            manual_focused_at: None,
        }
    }

    #[test]
    fn parses_resets_at_with_year_rollover_and_seven_day_fallback() {
        // 2026-12-29T01:54:12Z -> "Jan 4" must roll into 2027-01-04 08:00:00Z.
        let now_dec29 = (days_from_civil(2026, 12, 29) * 86_400 + 6852) as f64;
        let jan4 = parse_resets_at_epoch("Jan 4", now_dec29).expect("Jan 4 should parse");
        assert_eq!(jan4, (days_from_civil(2027, 1, 4) * 86_400 + 28_800) as f64);

        let weekday_next =
            parse_resets_at_epoch("Monday", now_dec29).expect("weekday should parse");
        assert!(weekday_next > now_dec29 && weekday_next <= now_dec29 + 7.0 * 86_400.0);

        // Far-out explicit date (>14 days) returns None -> fallback +7 days.
        let q_far = json!({"resets_at": "Mar 1"});
        assert_eq!(
            compute_cooldown_until(now_dec29, Some(&q_far)),
            now_dec29 + QUOTA_COOLDOWN_FALLBACK_SECS
        );
        let q_jan4 = json!({"resets_at": "Jan 4"});
        assert_eq!(compute_cooldown_until(now_dec29, Some(&q_jan4)), jan4);
    }

    #[test]
    fn ordered_selection_drains_first_sequentially_and_spills_in_order_parallel() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let mut p1 = dummy_profile("acc_z", "companion_profile", true, false, false);
        p1.order = 0;
        let mut p2 = dummy_profile("acc_a", "companion_profile", true, false, false);
        p2.order = 1;
        let mut p3 = dummy_profile("acc_m", "companion_profile", true, false, false);
        p3.order = 2;
        let mut profiles = HashMap::new();
        profiles.insert(p1.id.clone(), p1);
        profiles.insert(p2.id.clone(), p2);
        profiles.insert(p3.id.clone(), p3);

        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles,
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            // Even if sticky_id points to acc_m, strict list order picks order 0 (acc_z) first.
            sticky_id: "acc_m".to_string(),
            logs: VecDeque::with_capacity(16),
            runtime_error: String::new(),
            config: PersistedWorkerConfig::default(),
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = MusePoolManager {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };

        let cancel = AtomicBool::new(false);
        let empty = HashSet::new();
        // Parallel slot 1 takes order 0 (acc_z); parallel slot 2 takes order 1 (acc_a).
        let pick_a = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile(&empty, &cancel, 2.0))
            .unwrap();
        let pick_b = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile(&empty, &cancel, 2.0))
            .unwrap();
        assert_eq!(pick_a, "acc_z");
        assert_eq!(pick_b, "acc_a");

        // Release acc_z healthy, acc_a quota_exhausted; next sequential call picks acc_z again.
        mgr.rt
            .clone()
            .block_on(mgr.release_profile("acc_z", Some(false), Some("active"), Some("")));
        mgr.rt.clone().block_on(mgr.release_profile(
            "acc_a",
            Some(true),
            Some("quota_exhausted"),
            Some("limit reached"),
        ));
        let pick_next = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile(&empty, &cancel, 2.0))
            .unwrap();
        assert_eq!(pick_next, "acc_z");

        // Once acc_z also hits quota, picks acc_m; /__worker__/restart keeps active cooldowns intact.
        mgr.rt.clone().block_on(mgr.release_profile(
            "acc_z",
            Some(true),
            Some("quota_exhausted"),
            Some("limit reached"),
        ));
        let (st_rst, _, _) = mgr
            .rt
            .clone()
            .block_on(mgr.handle_rpc("POST", "/__worker__/restart", &json!({})));
        assert_eq!(st_rst, 200);
        let pick_after_rst = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile(&empty, &cancel, 2.0))
            .unwrap();
        assert_eq!(pick_after_rst, "acc_m");

        // Expire acc_z cooldown and confirm it becomes eligible ahead of acc_m.
        mgr.rt
            .clone()
            .block_on(mgr.release_profile("acc_m", Some(false), Some("active"), Some("")));
        {
            let mut st = mgr.rt.clone().block_on(mgr.state.lock());
            let p_z = st.profiles.get_mut("acc_z").unwrap();
            assert!(p_z.quota_exhausted_at > 0.0);
            assert!(p_z.cooldown_until > p_z.quota_exhausted_at);
            p_z.cooldown_until = 1.0;
        }
        let pick_reopened = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile(&empty, &cancel, 2.0))
            .unwrap();
        assert_eq!(pick_reopened, "acc_z");
    }

    #[test]
    fn preserves_cooldown_across_gateway_sync_and_clears_busy_handle_on_check_error() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let future_cd = (now_secs() as f64) + 3600.0;
        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles: HashMap::new(),
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            sticky_id: String::new(),
            logs: VecDeque::with_capacity(16),
            runtime_error: String::new(),
            config: PersistedWorkerConfig::default(),
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = MusePoolManager {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };

        let sync_res = mgr.rt.clone().block_on(mgr.apply_gateway_sync(&json!({
            "enabled": true,
            "accounts": [
                {
                    "id": "acc_cd",
                    "label": "Cooldown Acc",
                    "auth_mode": "companion_profile",
                    "enabled": true,
                    "status": "cooling",
                    "profile_state": "quota_exhausted",
                    "quota_exhausted": true,
                    "quota_exhausted_at": future_cd - 86_400.0,
                    "cooldown_until": future_cd,
                    "meta": {"quota": {"plan": "Free plan", "used_pct": 100.0, "extra_used_pct": 0.0, "extra_left": "2B tokens left"}}
                },
                {
                    "id": "acc_ok",
                    "label": "Ready Acc",
                    "auth_mode": "companion_profile",
                    "enabled": true,
                    "status": "active",
                    "profile_state": "active"
                }
            ]
        })));
        assert_eq!(sync_res["ok"], true);
        {
            let st = mgr.rt.clone().block_on(mgr.state.lock());
            assert!(st.profiles["acc_cd"].quota_exhausted);
            assert_eq!(st.profiles["acc_cd"].cooldown_until, future_cd);
            assert_eq!(st.profiles["acc_cd"].order, 0);
            assert_eq!(st.profiles["acc_ok"].order, 1);
            assert!(st.profiles["acc_cd"].quota.is_some());
        }

        // Subsequent stale sync without force_switch must NOT erase local active cooldown.
        mgr.rt.clone().block_on(mgr.apply_gateway_sync(&json!({
            "enabled": true,
            "accounts": [
                {"id": "acc_cd", "enabled": true, "status": "active", "profile_state": "active"},
                {"id": "acc_ok", "enabled": true, "status": "active", "profile_state": "active"}
            ]
        })));
        {
            let mut st = mgr.rt.clone().block_on(mgr.state.lock());
            assert!(st.profiles["acc_cd"].quota_exhausted);
            assert_eq!(st.profiles["acc_cd"].profile_state, "quota_exhausted");
            // Simulate a leaked dummy handle on acc_ok to confirm check_and_refresh_profile
            // releases busy and closes handle even when browser connect fails.
            let p_ok = st.profiles.get_mut("acc_ok").unwrap();
            p_ok.handle = Some(BrowserHandle { cdp_port: 0, pid: 0 });
        }
        let check_res = mgr
            .rt
            .clone()
            .block_on(mgr.check_and_refresh_profile("acc_ok"));
        assert!(check_res.is_err());
        {
            let st = mgr.rt.clone().block_on(mgr.state.lock());
            assert!(!st.profiles["acc_ok"].busy);
            assert!(st.profiles["acc_ok"].handle.is_none());
        }

        // Cookie-mode sync carrying a rotated hatch_sess while cooling must preserve active cooldown.
        mgr.rt.clone().block_on(mgr.apply_gateway_sync(&json!({
            "enabled": true,
            "accounts": [
                {
                    "id": "acc_cd",
                    "auth_mode": "cookie",
                    "enabled": true,
                    "status": "cooling",
                    "quota_exhausted": true,
                    "quota_exhausted_at": future_cd - 86_400.0,
                    "cooldown_until": future_cd,
                    "cookies": {"hatch_sess": "rotated-sess-1"}
                },
                {
                    "id": "acc_ok",
                    "auth_mode": "companion_profile",
                    "enabled": true,
                    "status": "active",
                    "profile_state": "active"
                }
            ]
        })));
        let st = mgr.rt.clone().block_on(mgr.state.lock());
        assert!(st.profiles["acc_cd"].quota_exhausted);
        assert_eq!(st.profiles["acc_cd"].cooldown_until, future_cd);
    }

    #[test]
    fn auto_promotes_standby_cookie_profile_without_touching_disabled_pool_profiles() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let mut profiles = HashMap::new();
        profiles.insert(
            "acc_a".to_string(),
            dummy_profile("acc_a", "cookie", true, true, true),
        );
        profiles.insert(
            "acc_b".to_string(),
            dummy_profile("acc_b", "cookie", false, false, true),
        );
        profiles.insert(
            "acc_disabled_pool".to_string(),
            dummy_profile("acc_disabled_pool", "companion_profile", false, false, true),
        );
        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles,
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            sticky_id: "acc_a".to_string(),
            logs: VecDeque::with_capacity(16),
            runtime_error: String::new(),
            config: PersistedWorkerConfig::default(),
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = MusePoolManager {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };

        let cancel = AtomicBool::new(false);
        let tried = HashSet::from(["acc_a".to_string()]);
        let picked = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile(&tried, &cancel, 2.0))
            .expect("should auto-promote standby cookie account");
        assert_eq!(picked, "acc_b");

        let st = mgr.rt.clone().block_on(mgr.state.lock());
        assert!(st.profiles["acc_a"].quota_exhausted);
        assert!(st.profiles["acc_b"].enabled);
        assert!(st.profiles["acc_b"].busy);
        assert!(!st.profiles["acc_disabled_pool"].enabled);
        let sync_b = st.profiles["acc_b"].to_sync_payload();
        assert_eq!(sync_b["enabled"], true);
        assert_eq!(sync_b["auth_mode"], "cookie");
    }

    #[test]
    fn worker_update_rpc_accepts_pinned_commit_and_rejects_unbundled_sha() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles: HashMap::new(),
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            sticky_id: String::new(),
            logs: VecDeque::with_capacity(16),
            runtime_error: String::new(),
            config: PersistedWorkerConfig::default(),
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = MusePoolManager {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };

        let (st_ok, _, raw_ok) = mgr.rt.clone().block_on(mgr.handle_rpc(
            "POST",
            "/__worker__/update",
            &json!({"target_sha": DEFAULT_PINNED_COMMIT}),
        ));
        assert_eq!(st_ok, 200);
        let parsed_ok: Value = serde_json::from_slice(&raw_ok).unwrap();
        assert_eq!(parsed_ok["ok"], true);
        assert_eq!(parsed_ok["info"]["installed_commit"], DEFAULT_PINNED_COMMIT);
        assert_eq!(parsed_ok["info"]["installed_version"], INSTALLED_VERSION);

        let (st_bad, _, raw_bad) = mgr.rt.clone().block_on(mgr.handle_rpc(
            "POST",
            "/__worker__/update",
            &json!({"target_sha": "ffffffffffffffffffffffffffffffffffffffff"}),
        ));
        assert_eq!(st_bad, 400);
        let parsed_bad: Value = serde_json::from_slice(&raw_bad).unwrap();
        assert_eq!(parsed_bad["error"]["code"], "EXTENSION_UPDATE_REQUIRES_REBUILD");
        assert!(PersistedWorkerConfig::default().desktop_notifications_enabled);
        assert!(remember_notification_key("evt_test_once"));
        assert!(!remember_notification_key("evt_test_once"));
    }

    #[test]
    fn acquire_profile_preferring_pins_preferred_healthy_account_and_fails_over() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let mut profiles = HashMap::new();
        profiles.insert(
            "acc_1".to_string(),
            dummy_profile("acc_1", "companion_profile", true, false, false),
        );
        profiles.insert(
            "acc_2".to_string(),
            dummy_profile("acc_2", "companion_profile", true, false, false),
        );
        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles,
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            sticky_id: "acc_2".to_string(),
            logs: VecDeque::with_capacity(16),
            runtime_error: String::new(),
            config: PersistedWorkerConfig::default(),
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = MusePoolManager {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };
        let cancel = AtomicBool::new(false);
        let picked1 = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile_preferring(&HashSet::new(), Some("acc_1"), &cancel, 2.0))
            .unwrap();
        assert_eq!(picked1, "acc_1");

        // When acc_1 is already in tried_ids, fails over to acc_2.
        let picked2 = mgr
            .rt
            .clone()
            .block_on(mgr.acquire_profile_preferring(
                &HashSet::from(["acc_1".to_string()]),
                Some("acc_1"),
                &cancel,
                2.0,
            ))
            .unwrap();
        assert_eq!(picked2, "acc_2");
    }

    #[test]
    fn closes_exhausted_disabled_and_idle_browsers_safely() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let now = Instant::now();
        let h = || BrowserHandle { cdp_port: 0, pid: 0 };

        let mut p_quota = dummy_profile("acc_q", "companion_profile", true, false, true);
        p_quota.busy = true;
        p_quota.handle = Some(h());

        let mut p_pool = dummy_profile("acc_pool", "companion_profile", true, false, true);
        p_pool.handle = Some(h());

        let mut p_stale = dummy_profile("acc_stale", "companion_profile", true, false, true);
        p_stale.handle = Some(h());
        p_stale.last_finished_at = Some(now - Duration::from_secs(240));

        let mut p_fresh = dummy_profile("acc_fresh", "companion_profile", true, false, true);
        p_fresh.handle = Some(h());
        p_fresh.last_finished_at = Some(now);

        let mut p_focused = dummy_profile("acc_focused", "companion_profile", true, false, true);
        p_focused.handle = Some(h());
        p_focused.last_finished_at = Some(now - Duration::from_secs(240));
        p_focused.manual_focused_at = Some(now);

        let mut p_busy = dummy_profile("acc_busy", "companion_profile", true, false, true);
        p_busy.busy = true;
        p_busy.handle = Some(h());

        let mut p_login = dummy_profile("acc_login", "companion_profile", true, false, true);
        p_login.login_running = true;
        p_login.handle = Some(h());

        let mut p_manual = dummy_profile("acc_manual", "companion_profile", true, false, true);
        p_manual.profile_state = "needs_manual_action".to_string();
        p_manual.handle = Some(h());

        let mut profiles = HashMap::new();
        for p in [
            p_quota, p_pool, p_stale, p_fresh, p_focused, p_busy, p_login, p_manual,
        ] {
            profiles.insert(p.id.clone(), p);
        }

        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles,
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            sticky_id: "acc_q".to_string(),
            logs: VecDeque::with_capacity(16),
            runtime_error: String::new(),
            config: PersistedWorkerConfig::default(),
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = MusePoolManager {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };

        // 1. Quota exhausted release immediately closes the profile browser.
        mgr.rt.clone().block_on(mgr.release_profile(
            "acc_q",
            Some(true),
            Some("quota_exhausted"),
            Some("quota"),
        ));
        // 2. Disabling a companion_profile via PATCH immediately closes its browser too.
        let (st_patch, _, _) = mgr.rt.clone().block_on(mgr.handle_rpc(
            "PATCH",
            "/admin/accounts/acc_pool",
            &json!({"enabled": false}),
        ));
        assert_eq!(st_patch, 200);
        // 3. Background 3-min reaper closes stale handle while respecting fresh & manual_focused handles.
        let reaped = mgr
            .rt
            .clone()
            .block_on(mgr.close_idle_browsers(true, Some(IDLE_BROWSER_TIMEOUT)));
        assert_eq!(reaped, 1);

        {
            let st = mgr.rt.clone().block_on(mgr.state.lock());
            assert!(st.profiles["acc_q"].handle.is_none());
            assert!(st.profiles["acc_pool"].handle.is_none());
            assert!(st.profiles["acc_stale"].handle.is_none());
            assert!(st.profiles["acc_fresh"].handle.is_some());
            assert!(st.profiles["acc_focused"].handle.is_some());
            assert!(st.profiles["acc_busy"].handle.is_some());
            assert!(st.profiles["acc_login"].handle.is_some());
            assert!(st.profiles["acc_manual"].handle.is_some());
        }

        // 4. Explicit close-idle RPC at end of Flow scenes closes remaining idle + manual_focused handles
        // while still protecting busy, login_running, and needs_manual_action profiles.
        let (st_rpc, _, raw_rpc) = mgr.rt.clone().block_on(mgr.handle_rpc(
            "POST",
            "/__worker__/browsers/close-idle",
            &json!({"reason": "flow_scenes_done"}),
        ));
        assert_eq!(st_rpc, 200);
        let parsed_rpc: Value = serde_json::from_slice(&raw_rpc).unwrap();
        assert_eq!(parsed_rpc["closed"], 2);

        let st = mgr.rt.clone().block_on(mgr.state.lock());
        assert!(st.profiles["acc_fresh"].handle.is_none());
        assert!(st.profiles["acc_focused"].handle.is_none());
        assert!(st.profiles["acc_busy"].handle.is_some());
        assert!(st.profiles["acc_login"].handle.is_some());
        assert!(st.profiles["acc_manual"].handle.is_some());
    }

    #[test]
    fn finalize_auth_outcome_saves_quota_and_closes_browser_on_active_but_keeps_manual_open() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let active_tasks_flag = Arc::new(AtomicBool::new(false));
        let mut p_ok = dummy_profile("acc_1", "companion_profile", true, false, false);
        p_ok.profile_state = "logging_in".to_string();
        p_ok.login_running = true;
        p_ok.handle = Some(BrowserHandle { cdp_port: 0, pid: 0 });
        p_ok.otp_pin = "1234".to_string();

        let mut p_manual = dummy_profile("acc_2", "companion_profile", true, false, false);
        p_manual.profile_state = "logging_in".to_string();
        p_manual.login_running = true;
        p_manual.handle = Some(BrowserHandle { cdp_port: 0, pid: 0 });

        let mut profiles = HashMap::new();
        profiles.insert(p_ok.id.clone(), p_ok);
        profiles.insert(p_manual.id.clone(), p_manual);

        let state = PoolState {
            enabled: true,
            pinned_commit: DEFAULT_PINNED_COMMIT.to_string(),
            profiles,
            tasks: HashMap::new(),
            active_tasks_flag: Arc::clone(&active_tasks_flag),
            sticky_id: String::new(),
            logs: VecDeque::with_capacity(16),
            runtime_error: String::new(),
            config: PersistedWorkerConfig::default(),
            ws_connected: false,
            ws_session_id: String::new(),
            ws_last_error: String::new(),
            ws_sink: None,
        };
        let mgr = MusePoolManager {
            rt: Arc::new(rt),
            state: Arc::new(Mutex::new(state)),
            cond: Arc::new(Notify::new()),
            tunnel_wake: Arc::new(Notify::new()),
            login_queue_sem: Arc::new(Semaphore::new(1)),
            generation: Arc::new(AtomicU64::new(0)),
            active_tasks_flag,
        };

        let mut cookies = HashMap::new();
        cookies.insert("hatch_sess".to_string(), "sess-xyz".to_string());
        let quota_json = json!({
            "plan": "Free plan",
            "weekly_used_pct": 0.0,
            "resets_at": "Jan 4",
            "extra_used_pct": 0.0,
            "extra_left": "2B tokens left",
            "found": true
        });
        let payload_ok = mgr
            .rt
            .clone()
            .block_on(mgr.finalize_auth_outcome(
                "acc_1",
                Ok(AutoLoginOutcome {
                    profile_state: "active".to_string(),
                    display_name: "Gabriel".to_string(),
                    cookies,
                    cookie_expires: HashMap::new(),
                    quota: Some(quota_json),
                    error: String::new(),
                }),
            ))
            .unwrap();
        assert_eq!(payload_ok["profile_state"], "active");
        assert_eq!(payload_ok["quota"]["extra_left"], "2B tokens left");

        let _ = mgr
            .rt
            .clone()
            .block_on(mgr.finalize_auth_outcome(
                "acc_2",
                Ok(AutoLoginOutcome {
                    profile_state: "needs_manual_action".to_string(),
                    display_name: String::new(),
                    cookies: HashMap::new(),
                    cookie_expires: HashMap::new(),
                    quota: None,
                    error: "captcha".to_string(),
                }),
            ))
            .unwrap();

        let sync_res = mgr.rt.clone().block_on(mgr.apply_gateway_sync(&json!({
            "enabled": true,
            "accounts": [
                {"id": "acc_1", "otp_pin": "9988", "enabled": true},
                {"id": "acc_2", "enabled": true}
            ]
        })));
        assert_eq!(sync_res["ok"], true);

        let st = mgr.rt.clone().block_on(mgr.state.lock());
        assert!(!st.profiles["acc_1"].login_running);
        assert!(st.profiles["acc_1"].handle.is_none());
        assert!(st.profiles["acc_1"].quota.is_some());
        assert_eq!(st.profiles["acc_1"].otp_pin, "9988");
        assert!(!st.profiles["acc_2"].login_running);
        assert!(st.profiles["acc_2"].handle.is_some());
    }
}
