//! State shared by the request thread, the input hooks and the watchdog: the stop reason, whether
//! the agent is at work, and the borrowed pointer.

use serde_json::Value;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::System::SystemInformation::GetTickCount64;
use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursorPos};

/// `dwExtraInfo` on every event this helper sends, so the hooks can tell them from the person's.
pub const TAG: usize = 0x5444_4357;

/// Like the Mac's session: the agent stays at work this long after its last call.
const QUIET: Duration = Duration::from_secs(20);

pub fn write_line(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

/// Seconds since boot, the clock `capturedAt`, `postedAt` and `monotonicSeconds` share.
pub fn monotonic() -> f64 {
    (unsafe { GetTickCount64() }) as f64 / 1000.0
}

pub fn cursor() -> (i32, i32) {
    let mut p = POINT { x: 0, y: 0 };
    unsafe { GetCursorPos(&mut p) };
    (p.x, p.y)
}

/// When the person last used their mouse or keyboard, in ms since boot; 0 before the first time.
static LAST_INPUT: AtomicU64 = AtomicU64::new(0);

/// From the hooks: an event this helper did not send.
pub fn note_input() {
    LAST_INPUT.store(unsafe { GetTickCount64() }, Ordering::SeqCst);
}

/// How long the person's mouse and keyboard have been quiet; None before their first input.
pub fn idle_ms() -> Option<u64> {
    match LAST_INPUT.load(Ordering::SeqCst) {
        0 => None,
        last => Some(unsafe { GetTickCount64() }.saturating_sub(last)),
    }
}

static STOP: Mutex<Option<&'static str>> = Mutex::new(None);

pub fn stop_reason() -> Option<&'static str> {
    *STOP.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn set_stop(why: &'static str) {
    let mut stop = STOP.lock().unwrap_or_else(|e| e.into_inner());
    if stop.is_none() {
        *stop = Some(why);
    }
}

/// The last request the server called off. `cancel` and `begin_batch` both hold STOP, so a cancel
/// lands either on the batch that runs or on the one about to begin.
static CANCELLED: AtomicU64 = AtomicU64::new(0);

/// The server called off the requests up to this one, whether they run already or not.
pub fn cancel(through: u64) {
    let mut stop = STOP.lock().unwrap_or_else(|e| e.into_inner());
    CANCELLED.store(through, Ordering::SeqCst);
    if stop.is_none() {
        *stop = Some("cancelled");
    }
}

/// There is no pill to send requests on Windows, so only a cancel can be ahead of a batch.
pub fn begin_batch(line: u64) {
    {
        let mut stop = STOP.lock().unwrap_or_else(|e| e.into_inner());
        *stop = (line <= CANCELLED.load(Ordering::SeqCst)).then_some("cancelled");
    }
    *FIRST_POSTED.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

static FIRST_POSTED: Mutex<Option<f64>> = Mutex::new(None);

pub fn note_posted() {
    let mut first = FIRST_POSTED.lock().unwrap_or_else(|e| e.into_inner());
    if first.is_none() {
        *first = Some(monotonic());
    }
}

pub fn first_posted() -> Option<f64> {
    *FIRST_POSTED.lock().unwrap_or_else(|e| e.into_inner())
}

struct Session {
    running: u32,
    tracked: bool,
    last_end: Option<Instant>,
}

static SESSION: Mutex<Session> = Mutex::new(Session {
    running: 0,
    tracked: false,
    last_end: None,
});

pub fn session_begin() {
    SESSION.lock().unwrap_or_else(|e| e.into_inner()).running += 1;
}

pub fn session_end() {
    let mut session = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    session.running = session.running.saturating_sub(1);
    session.last_end = Some(Instant::now());
}

/// `status` from the server: the pill thread's turn is running, or has ended.
pub fn track(working: bool) {
    if working {
        SESSION.lock().unwrap_or_else(|e| e.into_inner()).tracked = true;
    } else {
        finish();
    }
}

/// Escape stops only while the agent is at work, so it stays Escape otherwise.
pub fn at_work() -> bool {
    let session = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    session.running > 0
        || session.tracked
        || session.last_end.is_some_and(|t| t.elapsed() < QUIET)
}

/// The agent's turn is over: the pointer goes back where the person left it.
pub fn finish() {
    {
        let mut session = SESSION.lock().unwrap_or_else(|e| e.into_inner());
        session.tracked = false;
        session.last_end = None;
    }
    release_pointer();
}

/// Escape twice: stop the batch, tell the server, and end the turn.
pub fn request_stop(why: &'static str) {
    if !at_work() {
        return;
    }
    set_stop(why);
    write_line(&serde_json::json!({ "event": "stop", "reason": why }));
    finish();
}

struct Pointer {
    /// Where the person's cursor was when the agent took it; None while not borrowed.
    parked: Option<(i32, i32)>,
    /// Where the agent last put it.
    agent: Option<(i32, i32)>,
    /// Where this helper last put it, which may be back where the person left it.
    put: Option<(i32, i32)>,
}

static POINTER: Mutex<Pointer> = Mutex::new(Pointer {
    parked: None,
    agent: None,
    put: None,
});

/// Borrows the pointer for the turn; a no-op while already borrowed.
pub fn take() {
    let now = cursor();
    let mut pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
    if pointer.parked.is_none() {
        pointer.parked = Some(now);
        pointer.agent = Some(now);
    }
}

pub fn agent_location() -> (i32, i32) {
    let agent = POINTER.lock().unwrap_or_else(|e| e.into_inner()).agent;
    agent.unwrap_or_else(cursor)
}

pub fn set_agent(p: (i32, i32)) {
    let mut pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
    pointer.agent = Some(p);
    pointer.put = Some(p);
}

pub fn is_held() -> bool {
    POINTER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .parked
        .is_some()
}

/// From the mouse hook: SetCursorPos carries no tag, so a move to where this helper just put the
/// cursor is its own. Never blocks, as below.
pub fn put_there(x: i32, y: i32) -> bool {
    POINTER
        .try_lock()
        .is_ok_and(|pointer| pointer.put == Some((x, y)))
}

/// From the mouse hook: the person moved more than a pixel away from where the agent put the
/// cursor. Never blocks, since a slow hook gets removed by Windows.
pub fn moved_away(x: i32, y: i32) -> bool {
    let Ok(pointer) = POINTER.try_lock() else {
        return false;
    };
    match (pointer.parked, pointer.agent) {
        (Some(_), Some((ax, ay))) => (x - ax).abs() > 1 || (y - ay).abs() > 1,
        _ => false,
    }
}

/// The person took the mouse back: they keep it, and only the running batch ends.
pub fn user_took_over() {
    let was_held = {
        let mut pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
        let held = pointer.parked.is_some();
        pointer.parked = None;
        pointer.agent = None;
        held
    };
    if was_held {
        set_stop("user-input");
    }
}

pub fn release_pointer() {
    let parked = {
        let mut pointer = POINTER.lock().unwrap_or_else(|e| e.into_inner());
        pointer.agent = None;
        if pointer.parked.is_some() {
            pointer.put = pointer.parked;
        }
        pointer.parked.take()
    };
    if let Some((x, y)) = parked {
        unsafe { SetCursorPos(x, y) };
    }
}

/// Hands the pointer back once the agent has been quiet for a while, as the Mac's session does.
pub fn spawn_watchdog() {
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_millis(250));
        if is_held() && !at_work() {
            release_pointer();
        }
    });
}
