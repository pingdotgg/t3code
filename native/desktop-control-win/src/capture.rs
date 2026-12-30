//! Displays, the front window, and screenshots. Every coordinate is a physical pixel on the virtual
//! desktop: the process is per-monitor DPI aware (v2), so Windows does not scale anything for it.

use crate::state;
use base64::Engine;
use serde_json::{json, Map, Value};
use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows_sys::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayMonitors, GetDC,
    GetMonitorInfoW, ReleaseDC, SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt,
    BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, DIB_RGB_COLORS, HALFTONE, HDC, HMONITOR,
    MONITORINFO, SRCCOPY,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindowVisible, GWL_EXSTYLE, GW_HWNDNEXT, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST,
};

const MONITOR_PRIMARY: u32 = 1;
const JPEG_QUALITY: u8 = 80;
const NAME_LIMIT: usize = 120;

#[derive(Clone, Copy)]
pub struct Display {
    /// The monitor's handle, stable while the display layout stays the same.
    pub id: i64,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub main: bool,
}

pub fn displays() -> Vec<Display> {
    unsafe extern "system" fn each(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> i32 {
        let list = &mut *(data as *mut Vec<Display>);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(monitor, &mut info) != 0 {
            let r = info.rcMonitor;
            list.push(Display {
                id: monitor as i64,
                x: r.left,
                y: r.top,
                width: r.right - r.left,
                height: r.bottom - r.top,
                main: info.dwFlags & MONITOR_PRIMARY != 0,
            });
        }
        1
    }
    let mut list: Vec<Display> = Vec::new();
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(each),
            &mut list as *mut Vec<Display> as LPARAM,
        );
    }
    // The server falls back to display 0, which is the main one on the Mac.
    list.sort_by_key(|d| !d.main);
    list
}

fn wide_to_string(buffer: &[u16], len: usize) -> String {
    String::from_utf16_lossy(&buffer[..len.min(buffer.len())])
}

fn process_name(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buffer = [0u16; 1024];
        let mut len = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut len);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let path = wide_to_string(&buffer, len as usize);
        std::path::Path::new(&path)
            .file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
    }
}

fn title_of(window: HWND) -> String {
    let mut buffer = [0u16; 512];
    let len = unsafe { GetWindowTextW(window, buffer.as_mut_ptr(), buffer.len() as i32) };
    wide_to_string(&buffer, len.max(0) as usize)
}

fn has_style(window: HWND, style: u32) -> bool {
    (unsafe { GetWindowLongW(window, GWL_EXSTYLE) }) as u32 & style != 0
}

/// The desktop app draws Tandem's own windows (apps/desktop/src/tandem): on top, and named for it.
fn is_tandem(window: HWND) -> bool {
    has_style(window, WS_EX_TOPMOST) && title_of(window) == "Tandem"
}

/// The person is typing to Tandem, so a key sent now would become their words.
pub fn tandem_has_keyboard() -> bool {
    is_tandem(unsafe { GetForegroundWindow() })
}

/// The window in front, or the one behind it when that is Tandem's own.
fn front_window() -> HWND {
    unsafe {
        let mut window = GetForegroundWindow();
        if !is_tandem(window) {
            return window;
        }
        loop {
            window = GetWindow(window, GW_HWNDNEXT);
            if window.is_null() {
                return window;
            }
            // Store apps keep their windows while they are suspended, hidden this way.
            let mut cloaked = 0u32;
            DwmGetWindowAttribute(
                window,
                DWMWA_CLOAKED as u32,
                &mut cloaked as *mut u32 as *mut _,
                std::mem::size_of::<u32>() as u32,
            );
            if IsWindowVisible(window) != 0
                && IsIconic(window) == 0
                && cloaked == 0
                && !has_style(window, WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
                && !title_of(window).trim().is_empty()
            {
                return window;
            }
        }
    }
}

/// The front window as `{pid, name}`, where the name is the program and the window's title.
pub fn front() -> Value {
    unsafe {
        let window = front_window();
        if window.is_null() {
            return Value::Null;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(window, &mut pid);
        let title = title_of(window);
        let program = process_name(pid).unwrap_or_default();
        let name = match (program.is_empty(), title.trim().is_empty()) {
            (false, false) => format!("{program}: {}", title.trim()),
            (false, true) => program,
            (true, _) => title.trim().to_string(),
        };
        json!({ "pid": pid, "name": name.chars().take(NAME_LIMIT).collect::<String>() })
    }
}

pub fn info() -> Map<String, Value> {
    let displays: Vec<Value> = displays()
        .iter()
        .map(|d| {
            json!({
                "id": d.id, "x": d.x, "y": d.y,
                "width": d.width, "height": d.height, "main": d.main,
            })
        })
        .collect();
    let (x, y) = if state::is_held() {
        state::agent_location()
    } else {
        state::cursor()
    };
    let mut body = Map::new();
    body.insert("displays".into(), Value::Array(displays));
    body.insert("front".into(), front());
    body.insert("pointer".into(), json!({ "x": x, "y": y }));
    // Windows has no Screen Recording or Accessibility grants to ask for.
    body.insert("accessibility".into(), Value::Bool(true));
    body.insert("screenRecording".into(), Value::Bool(true));
    body.insert("ink".into(), Value::Array(Vec::new()));
    body.insert(
        "heldModifiers".into(),
        Value::Array(
            crate::input::held_modifier_names()
                .into_iter()
                .map(Value::from)
                .collect(),
        ),
    );
    body.insert("monotonicSeconds".into(), json!(state::monotonic()));
    if let Some(idle) = state::idle_ms() {
        body.insert("userIdleMs".into(), json!(idle));
    }
    body
}

fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64)
}

/// A JPEG of one display, or of `rect` in its pixels, scaled to exactly `width` x `height`.
pub fn capture(request: &Value) -> Result<Map<String, Value>, String> {
    let wanted = request.get("display").and_then(Value::as_i64).unwrap_or(0);
    let width = request.get("width").and_then(Value::as_i64).unwrap_or(0) as i32;
    let height = request.get("height").and_then(Value::as_i64).unwrap_or(0) as i32;
    if width <= 0 || height <= 0 {
        return Err("bad-size".into());
    }
    let display = displays()
        .into_iter()
        .find(|d| d.id == wanted)
        .ok_or("That display is gone; look at the screen again.")?;
    let (sx, sy, sw, sh) = match request.get("rect") {
        Some(rect) => {
            let x = number(rect.get("x")).ok_or("bad-rect")?;
            let y = number(rect.get("y")).ok_or("bad-rect")?;
            let w = number(rect.get("width")).ok_or("bad-rect")?;
            let h = number(rect.get("height")).ok_or("bad-rect")?;
            (
                display.x + x.round() as i32,
                display.y + y.round() as i32,
                (w.round() as i32).max(1),
                (h.round() as i32).max(1),
            )
        }
        None => (display.x, display.y, display.width, display.height),
    };
    let (pixels, captured_at) = grab(sx, sy, sw, sh, width, height)?;
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, JPEG_QUALITY)
        .encode(
            &pixels,
            width as u16,
            height as u16,
            jpeg_encoder::ColorType::Bgra,
        )
        .map_err(|error| format!("Could not encode the screenshot: {error}"))?;
    let mut body = Map::new();
    body.insert(
        "data".into(),
        Value::String(base64::engine::general_purpose::STANDARD.encode(&jpeg)),
    );
    body.insert("capturedAt".into(), json!(captured_at));
    Ok(body)
}

/// Copies a rectangle of the virtual desktop into a `width` x `height` BGRA buffer.
fn grab(
    sx: i32,
    sy: i32,
    sw: i32,
    sh: i32,
    width: i32,
    height: i32,
) -> Result<(Vec<u8>, f64), String> {
    unsafe {
        let screen = GetDC(std::ptr::null_mut());
        if screen.is_null() {
            return Err("Windows would not let the helper read the screen.".into());
        }
        let memory = CreateCompatibleDC(screen);
        let mut bitmap_info: BITMAPINFO = std::mem::zeroed();
        bitmap_info.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // Negative: rows run top to bottom.
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: 0,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let bitmap = CreateDIBSection(
            screen,
            &bitmap_info,
            DIB_RGB_COLORS,
            &mut bits,
            std::ptr::null_mut(),
            0,
        );
        if bitmap.is_null() || bits.is_null() {
            DeleteDC(memory);
            ReleaseDC(std::ptr::null_mut(), screen);
            return Err("Windows could not make room for the screenshot.".into());
        }
        let previous = SelectObject(memory, bitmap);
        SetStretchBltMode(memory, HALFTONE);
        SetBrushOrgEx(memory, 0, 0, std::ptr::null_mut());
        let copied = StretchBlt(
            memory,
            0,
            0,
            width,
            height,
            screen,
            sx,
            sy,
            sw,
            sh,
            SRCCOPY | CAPTUREBLT,
        );
        let captured_at = state::monotonic();
        let len = (width as usize) * (height as usize) * 4;
        let pixels = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
        SelectObject(memory, previous);
        DeleteObject(bitmap);
        DeleteDC(memory);
        ReleaseDC(std::ptr::null_mut(), screen);
        if copied == 0 {
            return Err(
                "Windows could not copy the screen; it may be locked or showing a secure desktop."
                    .into(),
            );
        }
        Ok((pixels, captured_at))
    }
}
