#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

mod muse;
#[cfg(windows)]
mod windows;

use serde::Serialize;
use tauri::{Manager, RunEvent, State, WindowEvent};

struct Backend {
    process: Child,
    session: tempfile::TempDir,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendConnection {
    base_url: String,
    token: String,
    mode: String,
}

#[derive(Clone, Default)]
enum BackendStatus {
    #[default]
    Starting,
    Ready(BackendConnection),
    Failed(String),
}

type BackendState = Arc<Mutex<Option<Backend>>>;
type SharedConnection = Arc<(Mutex<BackendStatus>, Condvar)>;

fn set_backend_status(shared: &SharedConnection, next: BackendStatus) {
    if let Ok(mut guard) = shared.0.lock() {
        *guard = next;
        shared.1.notify_all();
    }
}

fn is_thin_client_mode(_resources: &Path) -> bool {
    !matches!(
        std::env::var("STUDIO_EMBEDDED_SIDECAR").as_deref(),
        Ok("1" | "true" | "TRUE")
    )
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    if getrandom::getrandom(&mut bytes).is_err() {
        return format!("mppm-{}", std::process::id());
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg_attr(debug_assertions, allow(unused_variables))]
fn resolve_python_and_script(resources: &Path) -> io::Result<(PathBuf, PathBuf, PathBuf)> {
    #[cfg(debug_assertions)]
    {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .parent()
            .and_then(|p| p.parent())
            .ok_or_else(|| io::Error::other("Cannot resolve repo root from CARGO_MANIFEST_DIR"))?
            .to_path_buf();
        #[cfg(windows)]
        let interpreter = repo_root.join(".venv").join("Scripts").join("python.exe");
        #[cfg(unix)]
        let interpreter = repo_root.join(".venv").join("bin").join("python");
        let script = repo_root.join("studio").join("backend").join("server.py");
        return Ok((interpreter, script, repo_root));
    }
    #[cfg(not(debug_assertions))]
    {
        #[cfg(windows)]
        let interpreter = resources.join("python").join("python.exe");
        #[cfg(unix)]
        let interpreter = resources.join("python").join("bin").join("python3.12");
        let script = resources.join("studio").join("backend").join("server.py");
        Ok((interpreter, script, resources.to_path_buf()))
    }
}

impl Backend {
    fn start(
        resources: &Path,
        data: &Path,
        storage: &Path,
        log_path: &Path,
        token: &str,
    ) -> io::Result<Self> {
        fs::create_dir_all(data)?;
        if let Some(parent) = log_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let session = tempfile::Builder::new().prefix("mppm-desktop-").tempdir()?;
        let log = OpenOptions::new().create(true).append(true).open(log_path)?;
        let (interpreter, script, workdir) = resolve_python_and_script(resources)?;

        let mut command = Command::new(interpreter);
        command
            .args(["-I", "-B", "-u", "-X", "utf8"])
            .arg(script)
            .args(["--desktop", "--ready-file"])
            .arg(session.path().join("port"))
            .current_dir(workdir)
            .env("MPT_HOME", data)
            .env("MPT_DESKTOP_STORAGE_DEFAULT", storage)
            .env("STUDIO_SESSION_TOKEN", token)
            .stdout(log.try_clone()?)
            .stderr(log);
        #[cfg(unix)]
        command.stdin(Stdio::piped()).process_group(0);
        #[cfg(windows)]
        windows::hide_console(command.stdin(Stdio::null()));

        let process = command.spawn()?;
        #[cfg(windows)]
        let (process, _job) = windows::track_backend(process)?;
        Ok(Self {
            process,
            session,
            #[cfg(windows)]
            _job,
        })
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        #[cfg(unix)]
        self.process.stdin.take();
        #[cfg(windows)]
        let _ = fs::write(self.session.path().join("shutdown"), []);
        for _ in 0..20 {
            if matches!(self.process.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
        #[cfg(unix)]
        unsafe {
            libc::killpg(self.process.id() as libc::pid_t, libc::SIGKILL)
        };
        #[cfg(windows)]
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn responds_to_ping(port: u16) -> bool {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let timeout = Duration::from_millis(200);
    let result = (|| -> io::Result<bool> {
        let mut stream = TcpStream::connect_timeout(&address, timeout)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        write!(
            stream,
            "GET /ping HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
        )?;
        let mut status = String::new();
        BufReader::new(stream).read_line(&mut status)?;
        Ok(status.split_ascii_whitespace().nth(1) == Some("200"))
    })();
    result.unwrap_or(false)
}

fn wait_for_port(backend: &BackendState) -> io::Result<u16> {
    let deadline = Instant::now() + Duration::from_secs(45);
    while Instant::now() < deadline {
        let port = {
            let mut state = backend.lock().map_err(|_| io::Error::other("lock poisoned"))?;
            let Some(proc_handle) = state.as_mut() else {
                return Err(io::Error::other("Backend stopped"));
            };
            if let Some(status) = proc_handle.process.try_wait()? {
                return Err(io::Error::other(format!("Backend exited early ({status})")));
            }
            fs::read_to_string(proc_handle.session.path().join("port"))
                .ok()
                .and_then(|value| value.trim().parse::<u16>().ok())
        };
        if let Some(port) = port.filter(|p| responds_to_ping(*p)) {
            return Ok(port);
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err(io::Error::new(io::ErrorKind::TimedOut, "Backend startup timed out"))
}

#[tauri::command]
async fn get_backend_info(
    connection: State<'_, SharedConnection>,
) -> Result<BackendConnection, String> {
    let shared = connection.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_secs(45);
        let mut guard = shared.0.lock().map_err(|_| "lock poisoned".to_string())?;
        loop {
            match &*guard {
                BackendStatus::Ready(info) => return Ok(info.clone()),
                BackendStatus::Failed(msg) => return Err(msg.clone()),
                BackendStatus::Starting => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return Err("Sidecar backend startup timed out".to_string());
                    }
                    let (next_guard, _) = shared
                        .1
                        .wait_timeout(guard, remaining)
                        .map_err(|_| "lock poisoned".to_string())?;
                    guard = next_guard;
                }
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pick_storage_directory(current: String) -> Option<String> {
    #[cfg(windows)]
    {
        return tauri::async_runtime::spawn_blocking(move || windows::pick_directory(&current))
            .await
            .ok()
            .flatten();
    }
    #[cfg(not(windows))]
    {
        let _ = current;
        None
    }
}

#[tauri::command]
fn start_window_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        return windows::start_drag(&window);
    }
    #[cfg(not(windows))]
    {
        window.start_dragging().map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn get_desktop_notification_state(
    pool: State<'_, muse::pool::MusePoolManager>,
) -> Result<serde_json::Value, String> {
    let enabled = pool.block_on_get_notifications_enabled().await;
    Ok(serde_json::json!({
        "enabled": enabled,
    }))
}

#[tauri::command]
async fn set_desktop_notifications_enabled(
    enabled: bool,
    pool: State<'_, muse::pool::MusePoolManager>,
) -> Result<serde_json::Value, String> {
    let saved = pool.block_on_set_notifications_enabled(enabled).await?;
    Ok(serde_json::json!({
        "enabled": saved,
    }))
}

#[tauri::command]
async fn dispatch_desktop_notification(
    title: String,
    body: String,
    tag: Option<String>,
    force: Option<bool>,
    pool: State<'_, muse::pool::MusePoolManager>,
) -> Result<bool, String> {
    let force_show = force.unwrap_or(false);
    if !force_show && !pool.block_on_get_notifications_enabled().await {
        return Ok(false);
    }
    let clean_tag = tag.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        muse::pool::dispatch_desktop_notification(&title, &body, &clean_tag)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn open_path_in_explorer(path: String) -> Result<(), String> {
    let candidate = PathBuf::from(path.trim());
    if !candidate.exists() {
        return Err("Target path does not exist".to_string());
    }
    #[cfg(windows)]
    {
        windows::open_path(&candidate.to_string_lossy());
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .arg(&candidate)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&candidate)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        || trimmed.chars().any(char::is_control)
    {
        return Err("Only http:// or https:// URLs are allowed".to_string());
    }
    #[cfg(windows)]
    {
        windows::open_path(trimmed);
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
}

#[tauri::command]
async fn get_muse_worker_state(
    pool: State<'_, muse::pool::MusePoolManager>,
) -> Result<muse::pool::LocalMuseWorkerState, String> {
    pool.block_on_get_state().await
}

#[tauri::command]
async fn connect_muse_worker(
    gateway_url: String,
    worker_token: String,
    pool: State<'_, muse::pool::MusePoolManager>,
) -> Result<muse::pool::LocalMuseWorkerState, String> {
    pool.block_on_connect(gateway_url, worker_token).await
}

#[tauri::command]
async fn disconnect_muse_worker(
    pool: State<'_, muse::pool::MusePoolManager>,
) -> Result<muse::pool::LocalMuseWorkerState, String> {
    pool.block_on_disconnect().await
}

#[tauri::command]
async fn focus_muse_profile_local(
    account_id: String,
    minimize: Option<bool>,
    pool: State<'_, muse::pool::MusePoolManager>,
) -> Result<serde_json::Value, String> {
    pool.block_on_focus(account_id, minimize.unwrap_or(false))
        .await
}

fn navigation_guard_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|_webview, url| match url.scheme() {
            "tauri" | "asset" | "blob" | "about" => true,
            "http" | "https" => {
                let host = url.host_str().unwrap_or("");
                if host == "tauri.localhost" || host == "asset.localhost" {
                    return true;
                }
                let has_download_param = url
                    .query()
                    .unwrap_or("")
                    .split('&')
                    .any(|p| p == "download=1" || p == "download=true");
                if url.path().starts_with("/api/v1/download/") || has_download_param {
                    return true;
                }
                #[cfg(debug_assertions)]
                if (host == "127.0.0.1" || host == "localhost") && url.port() == Some(23261) {
                    let path = url.path();
                    return !path.starts_with("/api/") && !path.starts_with("/tasks/");
                }
                false
            }
            _ => false,
        })
        .build()
}

fn main() {
    #[cfg(windows)]
    let _instance_lock = match windows::acquire_single_instance() {
        windows::InstanceLock::SecondaryFocused => return,
        other => other,
    };

    #[cfg(windows)]
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let sw_dir = PathBuf::from(local_app_data)
            .join("dev.pegacorn.moneyprinterpromaxplus")
            .join("EBWebView")
            .join("Default")
            .join("Service Worker");
        if sw_dir.exists() {
            let _ = fs::remove_dir_all(&sw_dir);
        }
    }

    let backend: BackendState = Arc::default();
    let connection: SharedConnection = Arc::default();
    let remote_mode = Arc::new(AtomicBool::new(false));
    let muse_pool = muse::pool::MusePoolManager::new();
    let muse_pool_for_setup = muse_pool.clone();
    let muse_pool_for_window = muse_pool.clone();
    let muse_pool_for_exit = muse_pool.clone();
    let backend_for_setup = backend.clone();
    let connection_for_setup = connection.clone();
    let remote_mode_for_setup = remote_mode.clone();
    let remote_mode_for_window = remote_mode.clone();

    let app = tauri::Builder::default()
        .plugin(navigation_guard_plugin())
        .manage(connection)
        .manage(muse_pool)
        .invoke_handler(tauri::generate_handler![
            get_backend_info,
            pick_storage_directory,
            open_path_in_explorer,
            open_external_url,
            start_window_drag,
            get_desktop_notification_state,
            set_desktop_notifications_enabled,
            dispatch_desktop_notification,
            get_muse_worker_state,
            connect_muse_worker,
            disconnect_muse_worker,
            focus_muse_profile_local
        ])
        .setup(move |app| {
            muse_pool_for_setup.start_if_configured();
            let resources = app.path().resource_dir()?;
            let log_path = app.path().app_log_dir()?.join("studio-backend.log");
            let data = std::env::var_os("MPT_HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
                .unwrap_or(app.path().app_data_dir()?);
            let documents = app
                .path()
                .document_dir()
                .or_else(|_| app.path().home_dir().map(|home| home.join("Documents")))?;
            let storage = documents.join("MoneyPrinterProMaxPlus").join("storage");

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(windows)]
                windows::install_dpi_icons(&window);
            }

            if let Ok(external_url) = std::env::var("STUDIO_EXTERNAL_BACKEND_URL") {
                let trimmed = external_url.trim().to_string();
                if !trimmed.is_empty() {
                    let token = std::env::var("STUDIO_SESSION_TOKEN").unwrap_or_default();
                    remote_mode_for_setup.store(true, Ordering::Relaxed);
                    set_backend_status(
                        &connection_for_setup,
                        BackendStatus::Ready(BackendConnection {
                            base_url: trimmed,
                            token,
                            mode: "remote".to_string(),
                        }),
                    );
                    return Ok(());
                }
            }

            if is_thin_client_mode(&resources) {
                remote_mode_for_setup.store(true, Ordering::Relaxed);
                set_backend_status(
                    &connection_for_setup,
                    BackendStatus::Ready(BackendConnection {
                        base_url: String::new(),
                        token: String::new(),
                        mode: "remote".to_string(),
                    }),
                );
                return Ok(());
            }

            let backend_ref = backend_for_setup.clone();
            let conn_ref = connection_for_setup.clone();
            let session_token = generate_session_token();

            thread::spawn(move || {
                match Backend::start(&resources, &data, &storage, &log_path, &session_token) {
                    Ok(proc_handle) => {
                        if let Ok(mut guard) = backend_ref.lock() {
                            *guard = Some(proc_handle);
                        }
                        match wait_for_port(&backend_ref) {
                            Ok(port) => {
                                set_backend_status(
                                    &conn_ref,
                                    BackendStatus::Ready(BackendConnection {
                                        base_url: format!("http://127.0.0.1:{port}"),
                                        token: session_token,
                                        mode: "local".to_string(),
                                    }),
                                );
                            }
                            Err(err) => {
                                if let Ok(mut guard) = backend_ref.lock() {
                                    guard.take();
                                }
                                set_backend_status(
                                    &conn_ref,
                                    BackendStatus::Failed(format!("Sidecar backend failed: {err}")),
                                );
                            }
                        }
                    }
                    Err(err) => {
                        if let Ok(mut guard) = backend_ref.lock() {
                            guard.take();
                        }
                        set_backend_status(
                            &conn_ref,
                            BackendStatus::Failed(format!("Sidecar backend failed: {err}")),
                        );
                    }
                }
            });

            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                #[cfg(target_os = "macos")]
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                #[cfg(windows)]
                WindowEvent::CloseRequested { api, .. } => {
                    let must_confirm = !remote_mode_for_window.load(Ordering::Relaxed)
                        || muse_pool_for_window.has_active_tasks();
                    if must_confirm && !windows::confirm_exit(window) {
                        api.prevent_close();
                    }
                }
                #[cfg(not(target_os = "macos"))]
                WindowEvent::Destroyed => window.app_handle().exit(0),
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|err| {
            #[cfg(windows)]
            windows::show_startup_error(&err.to_string());
            #[cfg(not(windows))]
            eprintln!("unable to build MPPMP desktop application: {err}");
            std::process::exit(1);
        });

    app.run(move |app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        RunEvent::Exit => {
            let _ = app_handle;
            muse_pool_for_exit.shutdown_blocking();
            if let Ok(mut guard) = backend.lock() {
                guard.take();
            }
        }
        _ => {}
    });
}
