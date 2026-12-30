//! `act`: the pointer and keyboard verbs, sent with `SendInput` and tagged so the hooks know them.
//! Pacing follows the Mac helper (PointerEngine.swift): the same glide durations and easing.

use crate::capture;
use crate::state::{self, TAG};
use serde_json::{json, Map, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT,
};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SHELLEXECUTEINFOW};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SetCursorPos, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN, SW_SHOWNORMAL,
};

const VK_SHIFT: u16 = 0x10;
const VK_CONTROL: u16 = 0x11;
const VK_MENU: u16 = 0x12;
const VK_RETURN: u16 = 0x0D;
const VK_TAB: u16 = 0x09;
/// One Windows wheel notch scrolls three lines; a Mac line is 36 pixels.
const WHEEL_PER_LINE: f64 = 40.0;
const WHEEL_NOTCH: f64 = 120.0;

pub enum Halt {
    Stopped,
    Failed(String),
}

type Step = Result<Option<Value>, Halt>;

fn failed<T>(why: impl Into<String>) -> Result<T, Halt> {
    Err(Halt::Failed(why.into()))
}

fn check_stop() -> Result<(), Halt> {
    if state::stop_reason().is_some() {
        Err(Halt::Stopped)
    } else {
        Ok(())
    }
}

/// `SendInput` keys go to the window in front. The app hands the keyboard back before a batch that
/// types, so this is for when it couldn't, or the person took it since.
fn check_keyboard() -> Result<(), Halt> {
    if capture::tandem_has_keyboard() {
        return failed(
            "The person is typing to Tandem, so these keys had no app to go to. Click where they belong, or try again.",
        );
    }
    Ok(())
}

fn pause(seconds: f64) -> Result<(), Halt> {
    let end = Instant::now() + Duration::from_secs_f64(seconds.max(0.0));
    loop {
        check_stop()?;
        let now = Instant::now();
        if now >= end {
            return Ok(());
        }
        std::thread::sleep((end - now).min(Duration::from_millis(20)));
    }
}

fn send(inputs: &[INPUT]) {
    state::note_posted();
    unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        );
    }
}

fn mouse(flags: u32, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data as _,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: TAG,
            },
        },
    }
}

fn key_input(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: TAG,
            },
        },
    }
}

fn extended(vk: u16) -> bool {
    matches!(
        vk,
        0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0xA3 | 0xA5 | 0x6F | 0x90
    )
}

fn key(vk: u16, up: bool) -> INPUT {
    let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
    let mut flags = 0;
    if extended(vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    key_input(vk, scan, flags)
}

/// macOS virtual key codes (ANSI positions, as `Commands.ts` names them) to Windows virtual keys.
fn vk_of(mac: i64) -> Option<u16> {
    let letters = b"asdfhgzxcv\0bqweryt";
    if (0..=17).contains(&mac) {
        let letter = letters[mac as usize];
        return (letter != 0).then(|| letter.to_ascii_uppercase() as u16);
    }
    Some(match mac {
        18 => b'1' as u16,
        19 => b'2' as u16,
        20 => b'3' as u16,
        21 => b'4' as u16,
        22 => b'6' as u16,
        23 => b'5' as u16,
        24 => 0xBB, // =
        25 => b'9' as u16,
        26 => b'7' as u16,
        27 => 0xBD, // -
        28 => b'8' as u16,
        29 => b'0' as u16,
        30 => 0xDD, // ]
        31 => b'O' as u16,
        32 => b'U' as u16,
        33 => 0xDB, // [
        34 => b'I' as u16,
        35 => b'P' as u16,
        36 => VK_RETURN,
        37 => b'L' as u16,
        38 => b'J' as u16,
        39 => 0xDE, // '
        40 => b'K' as u16,
        41 => 0xBA, // ;
        42 => 0xDC, // \
        43 => 0xBC, // ,
        44 => 0xBF, // /
        45 => b'N' as u16,
        46 => b'M' as u16,
        47 => 0xBE, // .
        48 => VK_TAB,
        49 => 0x20, // space
        50 => 0xC0, // `
        51 => 0x08, // delete is Backspace
        53 => 0x1B, // escape
        54 | 62 => 0xA3, // right command / control
        60 => 0xA1, // right shift
        61 => 0xA5, // right option is right Alt
        96 => 0x74,  // f5
        97 => 0x75,  // f6
        98 => 0x76,  // f7
        99 => 0x72,  // f3
        100 => 0x77, // f8
        101 => 0x78, // f9
        103 => 0x7A, // f11
        109 => 0x79, // f10
        111 => 0x7B, // f12
        115 => 0x24, // home
        116 => 0x21, // page up
        117 => 0x2E, // forward delete
        118 => 0x73, // f4
        119 => 0x23, // end
        120 => 0x71, // f2
        121 => 0x22, // page down
        122 => 0x70, // f1
        123 => 0x25, // left
        124 => 0x27, // right
        125 => 0x28, // down
        126 => 0x26, // up
        _ => return None,
    })
}

/// `CGEventFlags` bits to modifier keys. Command is Control, so the agent's `cmd+c` copies.
fn modifiers_of(flags: u64) -> Vec<u16> {
    let mut keys = Vec::new();
    if flags & (0x100000 | 0x40000) != 0 {
        keys.push(VK_CONTROL);
    }
    if flags & 0x80000 != 0 {
        keys.push(VK_MENU);
    }
    if flags & 0x20000 != 0 {
        keys.push(VK_SHIFT);
    }
    keys
}

#[derive(Clone, Copy, PartialEq)]
enum Button {
    Left,
    Right,
    Middle,
}

impl Button {
    fn parse(value: Option<&Value>) -> Option<Button> {
        match value.and_then(Value::as_str) {
            Some("left") => Some(Button::Left),
            Some("right") => Some(Button::Right),
            Some("middle") => Some(Button::Middle),
            _ => None,
        }
    }

    fn flags(self) -> (u32, u32) {
        match self {
            Button::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            Button::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            Button::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        }
    }
}

struct Held {
    button: Option<Button>,
    keys: Vec<u16>,
    modifiers: Vec<u16>,
}

static HELD: Mutex<Held> = Mutex::new(Held {
    button: None,
    keys: Vec::new(),
    modifiers: Vec::new(),
});

fn held() -> std::sync::MutexGuard<'static, Held> {
    HELD.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn held_modifier_names() -> Vec<&'static str> {
    held()
        .modifiers
        .iter()
        .map(|vk| match *vk {
            VK_CONTROL => "ctrl",
            VK_MENU => "alt",
            _ => "shift",
        })
        .collect()
}

#[derive(Clone, Copy)]
enum Pace {
    Balanced,
    Deliberate,
    Fast,
}

impl Pace {
    fn parse(value: Option<&Value>) -> Option<Pace> {
        match value.and_then(Value::as_str) {
            Some("balanced") => Some(Pace::Balanced),
            Some("deliberate") => Some(Pace::Deliberate),
            Some("fast") => Some(Pace::Fast),
            _ => None,
        }
    }
}

static PACE: Mutex<Pace> = Mutex::new(Pace::Balanced);

fn move_duration(distance: f64, pace: Option<Pace>, speed: Option<f64>, ms: Option<f64>) -> f64 {
    if distance < 1.0 {
        return 0.0;
    }
    if let Some(ms) = ms {
        return (ms / 1000.0).max(0.0);
    }
    if let Some(speed) = speed {
        return if speed > 5200.0 {
            0.0
        } else {
            distance / speed.max(1.0)
        };
    }
    let per_second = match pace.unwrap_or(*PACE.lock().unwrap_or_else(|e| e.into_inner())) {
        Pace::Fast => return 0.0,
        Pace::Balanced => 5200.0,
        Pace::Deliberate => 2600.0,
    };
    (distance / 100.0).ln_1p() * 600.0 / 7f64.ln() / per_second
}

fn smoothstep(t: f64) -> f64 {
    t * t * (3.0 - 2.0 * t)
}

fn spring(t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    if t >= 1.0 {
        return 1.0;
    }
    (1.0 - (1.0 + 7.0 * t) * (-7.0 * t).exp()) / 0.99088
}

fn virtual_screen() -> (i32, i32, i32, i32) {
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN).max(2),
            GetSystemMetrics(SM_CYVIRTUALSCREEN).max(2),
        )
    }
}

/// Moves the real cursor to a pixel on the virtual desktop.
fn move_to(x: i32, y: i32) {
    state::set_agent((x, y));
    let (vx, vy, vw, vh) = virtual_screen();
    let nx = ((x - vx) as i64 * 65535 / (vw - 1) as i64) as i32;
    let ny = ((y - vy) as i64 * 65535 / (vh - 1) as i64) as i32;
    send(&[mouse(
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        nx,
        ny,
        0,
    )]);
    // SendInput's 0..65535 grid can land a pixel off; put it exactly where it was asked to go.
    if state::cursor() != (x, y) {
        unsafe { SetCursorPos(x, y) };
    }
}

fn clamp_to_displays(x: f64, y: f64) -> (f64, f64) {
    let displays = capture::displays();
    let mut best = (x, y);
    let mut best_distance = f64::INFINITY;
    for d in displays {
        let cx = x.clamp(d.x as f64, (d.x + d.width - 1) as f64);
        let cy = y.clamp(d.y as f64, (d.y + d.height - 1) as f64);
        let distance = (cx - x).hypot(cy - y);
        if distance < best_distance {
            best_distance = distance;
            best = (cx, cy);
        }
    }
    best
}

fn point(value: Option<&Value>) -> Option<(f64, f64)> {
    let value = value?;
    Some((value.get("x")?.as_f64()?, value.get("y")?.as_f64()?))
}

struct Glide {
    pace: Option<Pace>,
    speed: Option<f64>,
    ms: Option<f64>,
    relative_x: bool,
    relative_y: bool,
}

const PLAIN: Glide = Glide {
    pace: None,
    speed: None,
    ms: None,
    relative_x: false,
    relative_y: false,
};

fn glide(to: (f64, f64), options: &Glide) -> Result<(), Halt> {
    let dragging = held().button.is_some();
    let start = state::agent_location();
    state::take();
    let raw = (
        if options.relative_x {
            start.0 as f64 + to.0
        } else {
            to.0
        },
        if options.relative_y {
            start.1 as f64 + to.1
        } else {
            to.1
        },
    );
    // The server aims at pixel centres (x + 0.5); the pixel is the one that centre is in.
    let target = clamp_to_displays(raw.0.floor(), raw.1.floor());
    let (sx, sy) = (start.0 as f64, start.1 as f64);
    let distance = (target.0 - sx).hypot(target.1 - sy);
    let duration = move_duration(distance, options.pace, options.speed, options.ms);
    let begun = Instant::now();
    loop {
        check_stop()?;
        let t = if duration <= 0.0 {
            1.0
        } else {
            (begun.elapsed().as_secs_f64() / duration).min(1.0)
        };
        let s = if dragging { smoothstep(t) } else { spring(t) };
        move_to(
            (sx + (target.0 - sx) * s).round() as i32,
            (sy + (target.1 - sy) * s).round() as i32,
        );
        if t >= 1.0 {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

fn click(at: Option<(f64, f64)>, button: Button, count: u32) -> Result<(), Halt> {
    match at {
        Some(at) => glide(at, &PLAIN)?,
        None => state::take(),
    }
    let (down, up) = button.flags();
    for i in 0..count {
        check_stop()?;
        send(&[mouse(down, 0, 0, 0)]);
        std::thread::sleep(Duration::from_millis(8));
        send(&[mouse(up, 0, 0, 0)]);
        if i + 1 < count {
            std::thread::sleep(Duration::from_millis(30));
        }
    }
    Ok(())
}

fn drag(from: (f64, f64), to: (f64, f64)) -> Result<(), Halt> {
    glide(from, &PLAIN)?;
    send(&[mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0)]);
    held().button = Some(Button::Left);
    std::thread::sleep(Duration::from_millis(16));
    let moved = glide(to, &PLAIN);
    held().button = None;
    send(&[mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0)]);
    moved
}

/// `dx`/`dy` in Mac lines (or pixels), positive up and left, as the server sends them.
fn scroll(at: Option<(f64, f64)>, dx: f64, dy: f64, pixels: bool) -> Result<(), Halt> {
    match at {
        Some(at) => glide(at, &PLAIN)?,
        None => state::take(),
    }
    let per = if pixels {
        WHEEL_PER_LINE / 36.0
    } else {
        WHEEL_PER_LINE
    };
    // Windows: a positive wheel scrolls up, a positive horizontal wheel scrolls right.
    for (total, flag) in [(dy * per, MOUSEEVENTF_WHEEL), (-dx * per, MOUSEEVENTF_HWHEEL)] {
        let mut left = total.round();
        // Whole notches first: some programs ignore a wheel turn smaller than one.
        while left != 0.0 {
            check_stop()?;
            let part = left.signum() * left.abs().min(WHEEL_NOTCH);
            send(&[mouse(flag, 0, 0, part as i32)]);
            left -= part;
            std::thread::sleep(Duration::from_millis(8));
        }
    }
    Ok(())
}

fn type_text(text: &str) -> Result<(), Halt> {
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        check_stop()?;
        check_keyboard()?;
        match c {
            '\r' if chars.peek() == Some(&'\n') => continue,
            '\n' | '\r' => send(&[key(VK_RETURN, false), key(VK_RETURN, true)]),
            '\t' => send(&[key(VK_TAB, false), key(VK_TAB, true)]),
            _ => {
                let mut units = [0u16; 2];
                let mut inputs = Vec::new();
                for unit in c.encode_utf16(&mut units).iter() {
                    inputs.push(key_input(0, *unit, KEYEVENTF_UNICODE));
                    inputs.push(key_input(0, *unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
                send(&inputs);
            }
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    Ok(())
}

fn press(mac_code: i64, flags: u64) -> Result<(), Halt> {
    check_keyboard()?;
    let vk = if mac_code < 0 {
        None
    } else {
        Some(vk_of(mac_code).ok_or(Halt::Failed(format!("unknown key code {mac_code}")))?)
    };
    let already = held().modifiers.clone();
    let added: Vec<u16> = modifiers_of(flags)
        .into_iter()
        .filter(|m| !already.contains(m))
        .collect();
    let mut inputs: Vec<INPUT> = added.iter().map(|m| key(*m, false)).collect();
    if let Some(vk) = vk {
        inputs.push(key(vk, false));
        inputs.push(key(vk, true));
    }
    inputs.extend(added.iter().rev().map(|m| key(*m, true)));
    send(&inputs);
    Ok(())
}

fn hold(step: &Value) -> Result<(), Halt> {
    if let Some(button) = Button::parse(step.get("button")) {
        if held().button.is_some() {
            return Ok(());
        }
        state::take();
        send(&[mouse(button.flags().0, 0, 0, 0)]);
        held().button = Some(button);
        return Ok(());
    }
    check_keyboard()?;
    let flags = step.get("flags").and_then(Value::as_u64).unwrap_or(0);
    let mut inputs = Vec::new();
    {
        let mut held = held();
        for modifier in modifiers_of(flags) {
            if !held.modifiers.contains(&modifier) {
                held.modifiers.push(modifier);
                inputs.push(key(modifier, false));
            }
        }
        if let Some(code) = step.get("keyCode").and_then(Value::as_i64) {
            let vk = vk_of(code).ok_or(Halt::Failed(format!("unknown key code {code}")))?;
            if !held.keys.contains(&vk) {
                held.keys.push(vk);
                inputs.push(key(vk, false));
            }
        }
    }
    send(&inputs);
    Ok(())
}

/// Lets go of everything `hold` pressed; runs at the end of every batch, as on the Mac.
pub fn release_held() {
    let (button, keys, modifiers) = {
        let mut held = held();
        (
            held.button.take(),
            std::mem::take(&mut held.keys),
            std::mem::take(&mut held.modifiers),
        )
    };
    let mut inputs = Vec::new();
    if let Some(button) = button {
        inputs.push(mouse(button.flags().1, 0, 0, 0));
    }
    inputs.extend(keys.iter().rev().map(|k| key(*k, true)));
    inputs.extend(modifiers.iter().rev().map(|m| key(*m, true)));
    if !inputs.is_empty() {
        send(&inputs);
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn shell_open(target: &str) -> bool {
    let verb = wide("open");
    let file = wide(target);
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        // No "Windows cannot find" dialog: a miss falls through to the Start menu search.
        info.fMask = SEE_MASK_FLAG_NO_UI;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.nShow = SW_SHOWNORMAL;
        ShellExecuteExW(&mut info) != 0
    }
}

fn find_shortcut(dir: &std::path::Path, name: &str, depth: u32) -> Option<std::path::PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    let mut folders = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            folders.push(path);
        } else if path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
            && path
                .file_stem()
                .is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case(name))
        {
            return Some(path);
        }
    }
    if depth == 0 {
        return None;
    }
    folders
        .iter()
        .find_map(|folder| find_shortcut(folder, name, depth - 1))
}

/// A program, file, URL or Start-menu name, as the Start menu would open it.
fn open(app: &str) -> Result<(), String> {
    let app = app.trim();
    if app.is_empty() {
        return Err("Say which app to open.".into());
    }
    if shell_open(app) {
        return Ok(());
    }
    let menus = ["ProgramData", "APPDATA"]
        .iter()
        .filter_map(|var| std::env::var_os(var))
        .map(|root| std::path::Path::new(&root).join("Microsoft\\Windows\\Start Menu\\Programs"));
    for menu in menus {
        if let Some(shortcut) = find_shortcut(&menu, app, 3) {
            if shell_open(&shortcut.to_string_lossy()) {
                return Ok(());
            }
        }
    }
    Err(format!(
        "No app named \"{app}\" on this PC. Use its Start menu name, its program name (for example notepad or calc), or a path."
    ))
}

fn run(step: &Value) -> Step {
    let kind = step.get("kind").and_then(Value::as_str).unwrap_or("");
    match kind {
        "click" => {
            let button = Button::parse(step.get("button")).unwrap_or(Button::Left);
            let count = step.get("count").and_then(Value::as_u64).unwrap_or(1) as u32;
            click(point(step.get("at")), button, count.clamp(1, 2))?;
        }
        "move" => {
            let Some(at) = point(step.get("at")) else {
                return failed("bad-step");
            };
            glide(
                at,
                &Glide {
                    pace: Pace::parse(step.get("preset")),
                    speed: step.get("speed").and_then(Value::as_f64),
                    ms: step.get("ms").and_then(Value::as_f64),
                    relative_x: step.get("relativeX").and_then(Value::as_bool) == Some(true),
                    relative_y: step.get("relativeY").and_then(Value::as_bool) == Some(true),
                },
            )?;
        }
        "speed" => {
            let Some(pace) = Pace::parse(step.get("preset")) else {
                return failed("bad-step");
            };
            *PACE.lock().unwrap_or_else(|e| e.into_inner()) = pace;
        }
        // The Mac tilts its drawn cursor; Windows moves the real one, which has no tilt.
        "angle" => {}
        "drag" => {
            let (Some(from), Some(to)) = (point(step.get("from")), point(step.get("to"))) else {
                return failed("bad-step");
            };
            drag(from, to)?;
        }
        "scroll" => scroll(
            point(step.get("at")),
            step.get("dx").and_then(Value::as_f64).unwrap_or(0.0),
            step.get("dy").and_then(Value::as_f64).unwrap_or(0.0),
            step.get("pixels").and_then(Value::as_bool) == Some(true),
        )?,
        "type" => type_text(step.get("text").and_then(Value::as_str).unwrap_or(""))?,
        "press" => press(
            step.get("keyCode").and_then(Value::as_i64).unwrap_or(-1),
            step.get("flags").and_then(Value::as_u64).unwrap_or(0),
        )?,
        "hold" => hold(step)?,
        "release" => release_held(),
        "open" => {
            state::note_posted();
            open(step.get("app").and_then(Value::as_str).unwrap_or("")).map_err(Halt::Failed)?;
        }
        "wait" => pause(step.get("seconds").and_then(Value::as_f64).unwrap_or(0.0))?,
        "ink" | "raster" | "clear" => {
            return failed("Drawing on the screen works only on a Mac for now.")
        }
        "pill" | "confirm" => return failed("The Tandem pill works only on a Mac for now."),
        "hotkey" => {
            return failed("System shortcuts by name work only on a Mac; press the keys instead.")
        }
        _ => return failed("bad-step"),
    }
    Ok(None)
}

pub fn act(steps: &[Value]) -> Map<String, Value> {
    let mut results = Vec::new();
    let mut stopped = None;
    for step in steps {
        if let Some(why) = state::stop_reason() {
            stopped = Some(why);
            break;
        }
        let started = Instant::now();
        let ms = || started.elapsed().as_millis() as u64;
        match run(step) {
            Ok(detail) => {
                let mut result = json!({ "status": "done", "ms": ms() });
                if let Some(detail) = detail {
                    result["detail"] = detail;
                }
                results.push(result);
            }
            Err(Halt::Stopped) => {
                stopped = Some(state::stop_reason().unwrap_or("button"));
                break;
            }
            Err(Halt::Failed(why)) => {
                results.push(json!({ "status": "failed", "detail": why, "ms": ms() }));
                break;
            }
        }
    }
    release_held();
    let mut body = Map::new();
    body.insert("results".into(), Value::Array(results));
    if let Some(why) = stopped {
        body.insert("stopped".into(), Value::from(why));
    }
    if let Some(at) = state::first_posted() {
        body.insert("postedAt".into(), json!(at));
    }
    body
}
