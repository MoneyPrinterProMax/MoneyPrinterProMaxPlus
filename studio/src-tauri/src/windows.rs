use std::{
    cell::Cell,
    io,
    mem::size_of_val,
    os::windows::{
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    process::{Child, Command},
    ptr::{null, null_mut},
};

use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HWND, LPARAM, POINT, WPARAM},
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        LibraryLoader::GetModuleHandleW,
        Threading::{
            CreateMutexW, GetExitCodeProcess, OpenProcess, CREATE_NO_WINDOW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
    UI::{
        Controls::LoadIconWithScaleDown,
        HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
        Input::KeyboardAndMouse::{GetAsyncKeyState, ReleaseCapture, VK_LBUTTON},
        Shell::ShellExecuteW,
        WindowsAndMessaging::{
            DestroyIcon, EnumWindows, FindWindowW, GetCursorPos, GetWindowThreadProcessId,
            IsIconic, IsWindowVisible, MessageBoxW, PostMessageW, SendMessageW,
            SetForegroundWindow, ShowWindow, ShowWindowAsync, HICON, HTCAPTION, ICON_BIG,
            ICON_SMALL, IDOK, MB_DEFBUTTON2, MB_ICONERROR, MB_ICONWARNING, MB_OK, MB_OKCANCEL,
            SM_CXSMICON, SM_CYSMICON, SW_RESTORE, SW_SHOWMINNOACTIVE, SW_SHOWNORMAL,
            WM_NCLBUTTONDOWN, WM_SETICON,
        },
    },
};

pub enum InstanceLock {
    Primary(#[allow(dead_code)] OwnedHandle),
    SecondaryFocused,
    Fallback,
}

pub fn acquire_single_instance() -> InstanceLock {
    let mutex_name: Vec<u16> = "Local\\DevPegacornMoneyPrinterProMaxPlusSingleInstance\0"
        .encode_utf16()
        .collect();
    let handle = unsafe { CreateMutexW(null(), 0, mutex_name.as_ptr()) };
    if handle.is_null() {
        return InstanceLock::Fallback;
    }
    let guard = unsafe { OwnedHandle::from_raw_handle(handle) };
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        drop(guard);
        let title: Vec<u16> = "MPPMP\0".encode_utf16().collect();
        let hwnd = unsafe { FindWindowW(null(), title.as_ptr()) };
        if !hwnd.is_null() && unsafe { IsWindowVisible(hwnd) != 0 || IsIconic(hwnd) != 0 } {
            unsafe {
                if IsIconic(hwnd) != 0 {
                    ShowWindow(hwnd, SW_RESTORE);
                }
                SetForegroundWindow(hwnd);
            }
            return InstanceLock::SecondaryFocused;
        }
        return InstanceLock::Fallback;
    }
    InstanceLock::Primary(guard)
}

pub fn show_startup_error(detail: &str) {
    let title: Vec<u16> = "MPPMP\0".encode_utf16().collect();
    let message: Vec<u16> = format!("Không thể khởi chạy ứng dụng:\n{detail}")
        .replace('\0', " ")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        MessageBoxW(
            null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[derive(Default)]
struct WindowIcon(Cell<usize>);

impl WindowIcon {
    fn load(&self, hwnd: HWND, kind: u32, width: i32, height: i32) {
        let mut icon: HICON = null_mut();
        let resource = tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID as usize as *const u16;
        let result = unsafe {
            LoadIconWithScaleDown(GetModuleHandleW(null()), resource, width, height, &mut icon)
        };
        if result < 0 || icon.is_null() {
            return;
        }
        unsafe { SendMessageW(hwnd, WM_SETICON, kind as usize, icon as isize) };
        let previous = self.0.replace(icon as usize);
        if previous != 0 {
            unsafe { DestroyIcon(previous as HICON) };
        }
    }
}

impl Drop for WindowIcon {
    fn drop(&mut self) {
        let icon = self.0.get();
        if icon != 0 {
            unsafe { DestroyIcon(icon as HICON) };
        }
    }
}

pub fn install_dpi_icons(window: &tauri::WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = hwnd.0 as usize;
    let caption = WindowIcon::default();
    let taskbar = WindowIcon::default();
    let update = move |dpi: u32| {
        let hwnd = hwnd as HWND;
        let (width, height) = unsafe {
            (
                GetSystemMetricsForDpi(SM_CXSMICON, dpi),
                GetSystemMetricsForDpi(SM_CYSMICON, dpi),
            )
        };
        caption.load(hwnd, ICON_SMALL, width, height);
        let size = ((24 * dpi + 48) / 96) as i32;
        taskbar.load(hwnd, ICON_BIG, size, size);
    };
    let dpi = unsafe { GetDpiForWindow(hwnd as HWND) };
    if dpi != 0 {
        update(dpi);
    }
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::ScaleFactorChanged { scale_factor, .. } = event {
            update((96.0 * scale_factor).round() as u32);
        }
    });
}

pub fn confirm_exit(window: &tauri::Window) -> bool {
    let Ok(owner) = window.hwnd() else {
        return false;
    };
    let title: Vec<u16> = "MPPMP\0".encode_utf16().collect();
    let message: Vec<u16> = "Đóng ứng dụng? Mọi tác vụ đang chạy sẽ dừng.\0"
        .encode_utf16()
        .collect();
    let choice = unsafe {
        MessageBoxW(
            owner.0,
            message.as_ptr(),
            title.as_ptr(),
            MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2,
        )
    };
    choice == IDOK
}

pub fn hide_console(command: &mut Command) {
    command.creation_flags(CREATE_NO_WINDOW);
}

fn create_backend_job(process: &Child) -> io::Result<OwnedHandle> {
    let handle = unsafe { CreateJobObjectW(null(), null()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        )
    };
    if configured == 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

pub fn track_backend(mut process: Child) -> io::Result<(Child, OwnedHandle)> {
    match create_backend_job(&process) {
        Ok(job) => Ok((process, job)),
        Err(error) => {
            let _ = process.kill();
            let _ = process.wait();
            Err(error)
        }
    }
}

pub fn open_path(target: &str) {
    let target: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        ShellExecuteW(
            null_mut(),
            null(),
            target.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
}

pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    const STILL_ACTIVE: u32 = 259;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

pub fn focus_pid_windows(pid: u32, minimize: bool) -> bool {
    struct EnumCtx {
        pid: u32,
        hwnds: Vec<HWND>,
    }
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> i32 {
        let ctx = &mut *(lparam as *mut EnumCtx);
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut proc_id: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut proc_id);
        if proc_id == ctx.pid {
            ctx.hwnds.push(hwnd);
        }
        1
    }
    if pid == 0 {
        return false;
    }
    let mut ctx = EnumCtx {
        pid,
        hwnds: Vec::new(),
    };
    unsafe {
        EnumWindows(Some(enum_cb), (&mut ctx as *mut EnumCtx) as LPARAM);
    }
    let cmd = if minimize { SW_SHOWMINNOACTIVE } else { SW_RESTORE };
    for &hwnd in &ctx.hwnds {
        unsafe {
            ShowWindowAsync(hwnd, cmd);
            if !minimize {
                SetForegroundWindow(hwnd);
            }
        }
    }
    !ctx.hwnds.is_empty()
}

pub fn start_drag(window: &tauri::WebviewWindow) -> Result<(), String> {
    let lbutton_down = (unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } as u16 & 0x8000) != 0;
    if !lbutton_down {
        return Ok(());
    }
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    let mut pt = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } == 0 {
        return Err("GetCursorPos failed".to_string());
    }
    let lparam: LPARAM =
        (((pt.y as i16 as u16 as usize) << 16) | (pt.x as i16 as u16 as usize)) as isize;
    unsafe {
        let _ = ReleaseCapture();
        let _ = PostMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION as WPARAM, lparam);
    }
    Ok(())
}

pub fn pick_directory(current: &str) -> Option<String> {
    let script = r#"
        Add-Type -AssemblyName System.Windows.Forms
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new()
        $dialog = New-Object Windows.Forms.FolderBrowserDialog
        try {
            $dialog.Description = 'MPPMP Storage'
            if ($env:MPPM_FOLDER_START) { $dialog.SelectedPath = $env:MPPM_FOLDER_START }
            if ($dialog.ShowDialog() -eq 'OK') { [Console]::WriteLine($dialog.SelectedPath) }
        } finally { $dialog.Dispose() }
    "#;
    let mut command = Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-STA", "-Command", script])
        .env("MPPM_FOLDER_START", current)
        .creation_flags(CREATE_NO_WINDOW);
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let picked = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if picked.is_empty() { None } else { Some(picked) }
}

pub fn show_native_notification(title: &str, body: &str) -> Result<(), String> {
    let clean_title: String = title
        .trim()
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(80)
        .collect();
    let clean_body: String = body
        .trim()
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(240)
        .collect();
    let final_title = if clean_title.is_empty() {
        "MPPMP"
    } else {
        clean_title.as_str()
    };

    let script = r#"
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$escTitle = [System.Security.SecurityElement]::Escape([string]$env:MPPM_TOAST_TITLE)
$escBody = [System.Security.SecurityElement]::Escape([string]$env:MPPM_TOAST_BODY)
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast><visual><binding template=""ToastGeneric""><text>$escTitle</text><text>$escBody</text></binding></visual></toast>")
$aumids = @('dev.pegacorn.moneyprinterpromaxplus', '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe')
foreach ($aumid in $aumids) {
  try {
    $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
    exit 0
  } catch {}
}
exit 1
"#;
    let mut command = Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
        .env("MPPM_TOAST_TITLE", final_title)
        .env("MPPM_TOAST_BODY", clean_body)
        .creation_flags(CREATE_NO_WINDOW);
    let output = command.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("Toast exit {}", output.status)
        } else {
            stderr
        });
    }
    Ok(())
}
