//! Low-level keyboard and mouse hooks: Escape twice stops the agent, and the person moving the
//! mouse takes it back. Hooks run on their own thread with a message loop and only hand events to
//! a worker, because Windows drops a hook that answers slowly.

use crate::gesture::{Gesture, Input};
use crate::state::{self, TAG};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_CONTROL, VK_ESCAPE, VK_LCONTROL, VK_LWIN, VK_MENU, VK_RCONTROL, VK_RWIN, VK_SHIFT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, SetWindowsHookExW, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT,
    WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_MBUTTONDOWN,
    WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_SYSKEYUP,
    WM_XBUTTONDOWN,
};

enum Event {
    Escape,
    TookOver,
    Control(Input, Instant),
}

static EVENTS: OnceLock<Mutex<Sender<Event>>> = OnceLock::new();
static ESCAPE_DOWN: AtomicBool = AtomicBool::new(false);
/// The live session is on, which has gestures of the Control key.
static WATCHES_CONTROL: AtomicBool = AtomicBool::new(false);
static LAST_ESCAPE: Mutex<Option<Instant>> = Mutex::new(None);

fn send(event: Event) {
    if let Some(events) = EVENTS.get() {
        if let Ok(events) = events.try_lock() {
            let _ = events.send(event);
        }
    }
}

pub fn watch_control(on: bool) {
    WATCHES_CONTROL.store(on, Ordering::SeqCst);
}

fn control(input: Input) {
    if WATCHES_CONTROL.load(Ordering::SeqCst) {
        send(Event::Control(input, Instant::now()));
    }
}

unsafe fn control_key(key: u32, message: u32) {
    let down = matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN);
    if key != VK_LCONTROL as u32 && key != VK_RCONTROL as u32 {
        if down {
            control(Input::Other);
        }
        return;
    }
    let alone = [VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN]
        .iter()
        .all(|other| GetAsyncKeyState(*other as i32) >= 0);
    control(if down {
        Input::Down { alone }
    } else {
        Input::Up { alone }
    });
}

unsafe extern "system" fn keyboard(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let key = &*(lparam as *const KBDLLHOOKSTRUCT);
        if key.dwExtraInfo != TAG {
            state::note_input();
        }
        if key.dwExtraInfo != TAG && key.vkCode == VK_ESCAPE as u32 {
            match wparam as u32 {
                // A key held down repeats its key-down; only the first press counts.
                WM_KEYDOWN | WM_SYSKEYDOWN => {
                    if !ESCAPE_DOWN.swap(true, Ordering::SeqCst) {
                        send(Event::Escape);
                    }
                }
                WM_KEYUP | WM_SYSKEYUP => ESCAPE_DOWN.store(false, Ordering::SeqCst),
                _ => {}
            }
        }
        if key.dwExtraInfo != TAG {
            control_key(key.vkCode, wparam as u32);
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

unsafe extern "system" fn mouse(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let event = &*(lparam as *const MSLLHOOKSTRUCT);
        if event.dwExtraInfo != TAG {
            if wparam as u32 != WM_MOUSEMOVE || !state::put_there(event.pt.x, event.pt.y) {
                state::note_input();
            }
            match wparam as u32 {
                WM_MOUSEMOVE => {
                    if state::moved_away(event.pt.x, event.pt.y) {
                        send(Event::TookOver);
                    }
                }
                WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN => {
                    send(Event::TookOver);
                    control(Input::Other);
                }
                WM_MOUSEWHEEL | WM_MOUSEHWHEEL => control(Input::Other),
                _ => {}
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

fn escape_pressed() {
    let now = Instant::now();
    let double = {
        let mut last = LAST_ESCAPE.lock().unwrap_or_else(|e| e.into_inner());
        let double = last.is_some_and(|t| now.duration_since(t) < Duration::from_secs(1));
        *last = Some(now);
        double
    };
    if double {
        state::request_stop("escape");
    }
}

fn report(action: Option<&'static str>) {
    if let Some(action) = action {
        if WATCHES_CONTROL.load(Ordering::SeqCst) {
            state::write_line(&serde_json::json!({ "event": "control-key", "action": action }));
        }
    }
}

pub fn install() {
    let (tx, rx) = mpsc::channel();
    let _ = EVENTS.set(Mutex::new(tx));
    std::thread::spawn(move || {
        let mut gesture = Gesture::new();
        loop {
            // Whatever the person did before the second is over is in the queue by then.
            let next = match gesture.next_tick(Instant::now()) {
                Some(wait) => rx.recv_timeout(wait),
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match next {
                Ok(Event::Escape) => escape_pressed(),
                Ok(Event::TookOver) => state::user_took_over(),
                Ok(Event::Control(input, at)) => report(gesture.saw(input, at)),
                Err(RecvTimeoutError::Timeout) => {
                    let down = unsafe { GetAsyncKeyState(VK_CONTROL as i32) } < 0;
                    report(gesture.tick(Instant::now(), down));
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    });
    std::thread::spawn(|| unsafe {
        let module = GetModuleHandleW(std::ptr::null());
        SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), module, 0);
        SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), module, 0);
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {}
    });
}
