//! Windows: the whole virtual desktop through GDI, and input through `SendInput`.
//!
//! The helper runs as the signed-in user and never elevates. The lock screen and UAC prompts are
//! on a desktop of their own that Windows keeps it away from, so the session ends when one comes
//! up rather than leave the viewer with a picture that is no longer the screen. Input meant for
//! the window of an elevated program is dropped by Windows.

use std::mem::size_of;
use std::ptr::null_mut;
use std::slice;
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDC, HBITMAP, HDC, HGDIOBJ, ReleaseDC,
    SRCCOPY, SelectObject,
};
use windows_sys::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_READOBJECTS, GetProcessWindowStation, GetUserObjectInformationW,
    OpenInputDesktop, UOI_FLAGS, USEROBJECTFLAGS,
};
use windows_sys::Win32::UI::HiDpi::{PROCESS_PER_MONITOR_DPI_AWARE, SetProcessDpiAwareness};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, GetKeyboardLayout, HKL, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE,
    MAPVK_VK_TO_VSC_EX, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT, MapVirtualKeyExW, SendInput, ToUnicodeEx, VK_CAPITAL, VK_SHIFT, VkKeyScanExW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetCursorInfo, GetForegroundWindow,
    GetIconInfo, GetSystemMetrics, GetWindowThreadProcessId, ICONINFO, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_SWAPBUTTON, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, WHEEL_DELTA,
    WSF_VISIBLE,
};

use crate::frame::BYTES_PER_PIXEL;
use crate::input::{Backend, Button, WHEEL_NOTCH_PX};
use crate::keys;
use crate::session::{Desktop, Failure};

/// The most one wheel command scrolls: twenty notches.
const MAX_WHEEL_UNITS: f64 = 20.0 * WHEEL_DELTA as f64;
/// Asks `ToUnicodeEx` what a key would type without pressing it into the keyboard's state.
const KEEP_KEYBOARD_STATE: u32 = 1 << 2;
/// How long the way out keeps trying a release Windows refused, and how often. The server
/// ends a helper that is not gone two seconds after its session.
const RELEASE_PATIENCE: Duration = Duration::from_millis(1500);
const RELEASE_RETRY: Duration = Duration::from_millis(50);

pub fn open() -> Result<impl Desktop, Failure> {
    // Without this Windows reports a scaled display at its scaled-down size and stretches what
    // is captured. A helper without windows gains nothing from the newer "V2" awareness, and
    // this call is the one every Windows 10 has. It only fails when the setting is already made.
    unsafe { SetProcessDpiAwareness(PROCESS_PER_MONITOR_DPI_AWARE) };
    if !interactive() {
        return Err(Failure::Unavailable(
            "Remote desktop needs a signed-in Windows desktop session; this server runs outside \
             one, as a service or over SSH."
                .into(),
        ));
    }
    let area = Area::of_desktop().ok_or_else(|| {
        Failure::Unavailable("Remote desktop needs a display, and Windows reports none.".into())
    })?;
    if !desktop_in_reach() {
        return Err(hidden());
    }
    Ok(Host {
        surface: Surface::new(area).ok_or_else(no_surface)?,
        // Nothing is copied before a viewer asks for frames, and nothing reads this before a
        // capture has filled it.
        pixels: Vec::new(),
        holds: Holds::default(),
        wheel_x: Wheel::default(),
        wheel_y: Wheel::default(),
    })
}

/// Whether this process is in the window station that has the screen and the keyboard. Services
/// and SSH sessions get one of their own with neither.
fn interactive() -> bool {
    let mut flags = USEROBJECTFLAGS::default();
    // SAFETY: `flags` is the structure `UOI_FLAGS` fills, and its size is passed along.
    let known = unsafe {
        GetUserObjectInformationW(
            GetProcessWindowStation(),
            UOI_FLAGS,
            (&raw mut flags).cast(),
            size_of::<USEROBJECTFLAGS>() as u32,
            null_mut(),
        )
    };
    known != 0 && flags.dwFlags & WSF_VISIBLE as u32 != 0
}

fn no_surface() -> Failure {
    Failure::Lost("Windows could not allocate a picture of the desktop.".into())
}

/// Whether the desktop that has the screen and the keyboard is one this user may read. The lock
/// screen and UAC prompts have one of their own that it may not. This is asked rather than left
/// to the screen copy failing, which Windows does not promise.
fn desktop_in_reach() -> bool {
    // SAFETY: the handle is closed as soon as it has shown that it can be had.
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        !desktop.is_null() && CloseDesktop(desktop) != 0
    }
}

fn hidden() -> Failure {
    Failure::Unavailable(
        "Remote desktop cannot see the Windows desktop: it is locked, asking for an \
         administrator's approval, or changing displays. Unlock it at the host if it is locked, \
         then connect again."
            .into(),
    )
}

/// The virtual desktop: every monitor, in physical px. Its origin is negative when a monitor
/// sits left of or above the primary one.
#[derive(Clone, Copy, PartialEq)]
struct Area {
    x: i32,
    y: i32,
    width: u16,
    height: u16,
}

impl Area {
    fn of_desktop() -> Option<Self> {
        let metric = |index| unsafe { GetSystemMetrics(index) };
        let edge = |index| u16::try_from(metric(index)).ok().filter(|edge| *edge > 0);
        Some(Self {
            x: metric(SM_XVIRTUALSCREEN),
            y: metric(SM_YVIRTUALSCREEN),
            width: edge(SM_CXVIRTUALSCREEN)?,
            height: edge(SM_CYVIRTUALSCREEN)?,
        })
    }
}

/// A bitmap the size of the desktop that GDI draws into and whose rows this process reads in
/// place: BGRX, top row first, which is what a frame is made of.
struct Surface {
    area: Area,
    dc: HDC,
    bitmap: HBITMAP,
    /// The bitmap `dc` came with. It goes back in before `bitmap` can be deleted.
    stock: HGDIOBJ,
    rows: *const u8,
}

impl Surface {
    fn new(area: Area) -> Option<Self> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: i32::from(area.width),
                // A negative height puts the top row first.
                biHeight: -i32::from(area.height),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut rows = null_mut();
        // SAFETY: `info` describes a bitmap without a colour table, and every call here takes a
        // handle that failed to be made as a reason to fail itself.
        let surface = unsafe {
            let dc = CreateCompatibleDC(null_mut());
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut rows, null_mut(), 0);
            Self {
                area,
                dc,
                bitmap,
                stock: SelectObject(dc, bitmap),
                rows: rows.cast(),
            }
        };
        // Dropping a half-made surface frees the half that exists.
        (!surface.stock.is_null()).then_some(surface)
    }

    fn rows(&self) -> &[u8] {
        let length = usize::from(self.area.width) * usize::from(self.area.height) * BYTES_PER_PIXEL;
        // SAFETY: `rows` is the memory of `bitmap`, which is that many bytes and lives as long
        // as `self`. GDI only writes to it inside `grab`.
        unsafe { slice::from_raw_parts(self.rows, length) }
    }

    /// Copies the desktop and draws the pointer onto it. False when Windows refuses, as it does
    /// while the lock screen or a UAC prompt is up; the rows are not a picture then.
    fn grab(&self) -> bool {
        let Area {
            x,
            y,
            width,
            height,
        } = self.area;
        // SAFETY: both device contexts are live, and the screen's is given back right away so a
        // display change never leaves a stale one behind.
        unsafe {
            let screen = GetDC(null_mut());
            let copied = BitBlt(
                self.dc,
                0,
                0,
                width.into(),
                height.into(),
                screen,
                x,
                y,
                SRCCOPY | CAPTUREBLT,
            ) != 0;
            ReleaseDC(null_mut(), screen);
            if copied {
                self.draw_pointer();
            }
            // GDI may still hold drawing back, and the rows are read next.
            copied && GdiFlush() != 0
        }
    }

    /// The screen copy has no pointer in it, so it is drawn where it is, hotspot on the spot.
    unsafe fn draw_pointer(&self) {
        let mut cursor = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        let mut icon = ICONINFO::default();
        // SAFETY: both structures are the ones these calls fill. `GetIconInfo` hands over copies
        // of the cursor's bitmaps, which are only wanted for the hotspot beside them.
        unsafe {
            if GetCursorInfo(&mut cursor) == 0
                || cursor.flags & CURSOR_SHOWING == 0
                || GetIconInfo(cursor.hCursor, &mut icon) == 0
            {
                return;
            }
            DeleteObject(icon.hbmMask);
            DeleteObject(icon.hbmColor);
            DrawIconEx(
                self.dc,
                cursor.ptScreenPos.x - self.area.x - icon.xHotspot as i32,
                cursor.ptScreenPos.y - self.area.y - icon.yHotspot as i32,
                cursor.hCursor,
                0,
                0,
                0,
                null_mut(),
                DI_NORMAL,
            );
        }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        // SAFETY: the handles are this surface's own, or null, which these calls turn down.
        unsafe {
            SelectObject(self.dc, self.stock);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

/// A key as the keyboard itself would report it, so programs that read scancodes see a real key
/// and the host layout decides what it means.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Key {
    scancode: u16,
    extended: bool,
}

impl Key {
    fn of_code(code: &str) -> Option<Self> {
        keys::scancode(code).map(|(scancode, extended)| Self { scancode, extended })
    }

    fn of_virtual_key(virtual_key: u8, layout: HKL) -> Option<Self> {
        let scancode = unsafe { MapVirtualKeyExW(virtual_key.into(), MAPVK_VK_TO_VSC_EX, layout) };
        (scancode != 0).then_some(Self {
            scancode: (scancode & 0xff) as u16,
            extended: scancode >> 8 == 0xe0,
        })
    }

    fn event(self, pressed: bool) -> INPUT {
        let mut flags = KEYEVENTF_SCANCODE;
        if self.extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if !pressed {
            flags |= KEYEVENTF_KEYUP;
        }
        key_event(self.scancode, flags)
    }
}

fn key_event(scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn mouse_event(flags: u32, x: i32, y: i32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x,
                dy: y,
                mouseData: data as u32,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn button_event(button: Button, pressed: bool) -> INPUT {
    // Windows swaps injected buttons too when the user has them swapped, and the viewer pressed
    // its main button, not its left one.
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0;
    let (down, up) = match (button, swapped) {
        (Button::Left, false) | (Button::Right, true) => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        (Button::Right, false) | (Button::Left, true) => {
            (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
        }
        (Button::Middle, _) => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    };
    mouse_event(if pressed { down } else { up }, 0, 0, 0)
}

/// Injects events as one run nothing else can get between. False when Windows turned them down,
/// which it does while a secure desktop or an elevated window has the input. That is not this
/// helper's to get around, so nothing but a release is ever sent a second time.
fn send(events: &[INPUT]) -> bool {
    let count = events.len() as u32;
    // SAFETY: the pointer and count are those of `events`.
    unsafe { SendInput(count, events.as_ptr(), size_of::<INPUT>() as i32) == count }
}

/// What the viewer can hold down.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Held {
    Key(Key),
    Button(Button),
}

impl Held {
    fn event(self, pressed: bool) -> INPUT {
        match self {
            Self::Key(key) => key.event(pressed),
            Self::Button(button) => button_event(button, pressed),
        }
    }
}

/// Where a pixel is along a desktop edge, in the 65536ths of it that absolute moves are given
/// in. Windows cuts the fraction off on the way back, so it is the first one past the pixel's
/// start: one short of that lands a pixel early.
fn along(pixel: i32, edge: u16) -> i32 {
    (i64::from(pixel) * 65536 / i64::from(edge)) as i32 + 1
}

/// The layout of the window that has the keyboard, which is the one injected keys are read by.
fn layout() -> HKL {
    unsafe { GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), null_mut())) }
}

/// The virtual key a layout has `ch` on, at whichever shift level.
fn virtual_key(ch: char, layout: HKL) -> Option<u8> {
    let unit = u16::try_from(u32::from(ch)).ok()?;
    let found = unsafe { VkKeyScanExW(unit, layout) };
    (found != -1).then_some(found as u8)
}

/// Whether the host's Caps Lock is on. A thread sees the keyboard as of the input it has read,
/// and this one is sent none, so its view would stay where the session began. A new thread's
/// starts out as the keyboard is now.
fn caps_lock() -> bool {
    thread::spawn(|| unsafe { GetKeyState(VK_CAPITAL.into()) } & 1 != 0)
        .join()
        .unwrap_or(false)
}

/// The DOM `code` of the key a named key stands for. `code` only says which of the keys with
/// that name it was (`ShiftRight`, `NumpadEnter`): a numpad key that was Home to the viewer
/// would type a digit under the host's Num Lock if it went by its position.
fn named_code<'a>(key: &str, code: &'a str) -> &'a str {
    match keys::code_for_key(key) {
        Some(usual) if !code.contains(key) => usual,
        _ => code,
    }
}

/// Wheel travel on one axis. A Windows wheel turns in 120ths of a notch, so scrolling stays as
/// fine as the viewer's and what is carried over is less than one of them.
#[derive(Default)]
struct Wheel {
    carried: f64,
}

impl Wheel {
    /// Adds a delta in DOM px and takes the whole units it completes.
    fn take(&mut self, delta: f64) -> i32 {
        let units = self.carried + delta * f64::from(WHEEL_DELTA) / WHEEL_NOTCH_PX;
        if units.abs() > MAX_WHEEL_UNITS {
            // One absurd delta must not become a long burst of scrolling. It may be past what
            // a number holds, so nothing of it is carried over either.
            self.carried = 0.0;
            return (MAX_WHEEL_UNITS * units.signum()) as i32;
        }
        self.carried = units.fract();
        units.trunc() as i32
    }
}

struct Host {
    surface: Surface,
    /// The picture as of the last capture, which the next one is compared with.
    pixels: Vec<u8>,
    holds: Holds,
    wheel_x: Wheel,
    wheel_y: Wheel,
}

/// What the host has down because Windows took this helper's press of it. Windows turns input
/// down while an elevated window or a secure desktop has it, a press and a release alike, so
/// neither can be taken for done: a press it refused must not be released into whichever window
/// comes next, and a release it refused has to be tried again or the key stays down for good.
#[derive(Default)]
struct Holds {
    /// Each with whether the viewer has let go of it since, in a release Windows refused.
    down: Vec<(Held, bool)>,
}

impl Holds {
    /// Presses or releases through `send`, which says whether Windows took the event.
    fn set(&mut self, held: Held, pressed: bool, send: impl FnOnce(Held, bool) -> bool) {
        let at = self.down.iter().position(|(down, _)| *down == held);
        if pressed {
            if send(held, true) {
                match at {
                    Some(at) => self.down[at].1 = false,
                    None => self.down.push((held, false)),
                }
            }
        } else if let Some(at) = at {
            if send(held, false) {
                self.down.remove(at);
            } else {
                self.down[at].1 = true;
            }
        }
    }

    /// Tries the refused releases again, and no other input.
    fn retry(&mut self, mut send: impl FnMut(Held, bool) -> bool) {
        self.down
            .retain(|(held, let_go)| !(*let_go && send(*held, false)));
    }

    fn stuck(&self) -> bool {
        self.down.iter().any(|(_, let_go)| *let_go)
    }
}

fn inject(held: Held, pressed: bool) -> bool {
    send(&[held.event(pressed)])
}

impl Backend for Host {
    type Key = Key;

    fn pointer(&mut self, x: i32, y: i32) {
        let Area { width, height, .. } = self.surface.area;
        send(&[mouse_event(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            along(x, width),
            along(y, height),
            0,
        )]);
    }

    fn button(&mut self, button: Button, pressed: bool, _click_count: u32) {
        self.holds.set(Held::Button(button), pressed, inject);
    }

    fn wheel(&mut self, delta_x: f64, delta_y: f64) {
        // DOM deltas grow down and right; a Windows wheel grows up and right.
        for (flags, units) in [
            (MOUSEEVENTF_HWHEEL, self.wheel_x.take(delta_x)),
            (MOUSEEVENTF_WHEEL, self.wheel_y.take(-delta_y)),
        ] {
            if units != 0 {
                send(&[mouse_event(flags, 0, 0, units)]);
            }
        }
    }

    fn key(&mut self, key: Key, pressed: bool) {
        self.holds.set(Held::Key(key), pressed, inject);
    }

    fn key_repeat(&mut self, key: Key) {
        // Only a real keyboard repeats by itself. A repeat Windows takes puts the key down
        // even when it refused the first press.
        self.holds.set(Held::Key(key), true, inject);
    }

    fn char_key(&mut self, ch: char, shift: bool) -> Option<Key> {
        let layout = layout();
        let virtual_key = virtual_key(ch, layout)?;
        let key = Key::of_virtual_key(virtual_key, layout)?;
        // The layout has `ch` on this key, but at some shift level, and maybe as a dead key that
        // types nothing yet. What it types as things stand is up to Shift and Caps Lock.
        let mut keyboard = [0u8; 256];
        keyboard[usize::from(VK_SHIFT)] = if shift { 0x80 } else { 0 };
        keyboard[usize::from(VK_CAPITAL)] = u8::from(caps_lock());
        let mut typed = [0u16; 4];
        // SAFETY: `keyboard` is the 256 key states the call reads, and `typed` has the room
        // it is told about.
        let count = unsafe {
            ToUnicodeEx(
                virtual_key.into(),
                key.scancode.into(),
                keyboard.as_ptr(),
                typed.as_mut_ptr(),
                typed.len() as i32,
                KEEP_KEYBOARD_STATE,
                layout,
            )
        };
        (count == 1 && u32::from(typed[0]) == u32::from(ch)).then_some(key)
    }

    fn shortcut_key(&mut self, ch: char, code: &str) -> Option<Key> {
        let layout = layout();
        virtual_key(ch, layout)
            .and_then(|virtual_key| Key::of_virtual_key(virtual_key, layout))
            .or_else(|| Key::of_code(code))
    }

    fn named_key(&mut self, key: &str, code: &str) -> Option<Key> {
        Key::of_code(named_code(key, code))
    }

    fn type_text(&mut self, text: &str) -> usize {
        let mut events = Vec::with_capacity(text.len() * 2);
        let mut tap = |down: INPUT, up: INPUT| events.extend([down, up]);
        for ch in text.chars() {
            let named = match ch {
                '\n' => Key::of_code("Enter"),
                '\t' => Key::of_code("Tab"),
                _ => None,
            };
            if let Some(key) = named {
                tap(key.event(true), key.event(false));
            } else if !ch.is_control() {
                // A character goes in as itself, one UTF-16 unit at a time.
                for unit in ch.encode_utf16(&mut [0; 2]) {
                    tap(
                        key_event(*unit, KEYEVENTF_UNICODE),
                        key_event(*unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
                    );
                }
            }
        }
        send(&events);
        text.chars().count()
    }
}

impl Desktop for Host {
    fn size(&self) -> (u16, u16) {
        (self.surface.area.width, self.surface.area.height)
    }

    fn pump(&mut self) -> Result<(), Failure> {
        // `SendInput` takes effect as it is called, so all that waits is what it turned down.
        self.holds.retry(inject);
        Ok(())
    }

    fn capture(&mut self) -> Result<bool, Failure> {
        // A desktop that cannot be copied ends the session at once. Waiting it out would leave
        // the last picture up as if it were the screen, and the session sends `pixels` after
        // a resume whatever this returns.
        let area = Area::of_desktop().ok_or_else(hidden)?;
        let mut changed = area != self.surface.area;
        if changed {
            self.surface = Surface::new(area).ok_or_else(no_surface)?;
        }
        if !desktop_in_reach() || !self.surface.grab() {
            return Err(hidden());
        }
        let fresh = self.surface.rows();
        self.pixels.resize(fresh.len(), 0);
        let row = usize::from(area.width) * BYTES_PER_PIXEL;
        for (kept, fresh) in self
            .pixels
            .chunks_exact_mut(row)
            .zip(fresh.chunks_exact(row))
        {
            if kept != fresh {
                kept.copy_from_slice(fresh);
                changed = true;
            }
        }
        Ok(changed)
    }

    fn pixels(&self) -> &[u8] {
        &self.pixels
    }

    fn close(&mut self) {
        // Nothing else on the host was changed. A release Windows refused is tried for as long
        // as the helper has left: nothing can let go of the key once it is gone, and whatever
        // had the input may give it back in time. One that never went through is reported.
        let deadline = Instant::now() + RELEASE_PATIENCE;
        loop {
            self.holds.retry(inject);
            if !self.holds.stuck() || Instant::now() >= deadline {
                break;
            }
            thread::sleep(RELEASE_RETRY);
        }
        if self.holds.stuck() {
            eprintln!(
                "t3-desktop-remote: Windows would not let remote desktop release everything it \
                 held down, because an elevated program or a secure prompt has the input. A key \
                 that stays down is let go by pressing it at the host."
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aims_absolute_moves_at_the_pixel_they_name() {
        for edge in [1u16, 2, 1366, 1920, 5760, u16::MAX] {
            for pixel in 0..i32::from(edge) {
                let position = i64::from(along(pixel, edge));
                assert!((1..65536).contains(&position), "{pixel} of {edge}");
                assert_eq!(position * i64::from(edge) / 65536, i64::from(pixel));
            }
        }
    }

    /// Runs presses (`true`) and releases through a Windows that takes or refuses each, then
    /// one retry, and returns what was sent to it.
    fn held_through(steps: &[(Held, bool, bool)], retry_taken: bool) -> Vec<(Held, bool)> {
        let mut holds = Holds::default();
        let mut sent = Vec::new();
        for (held, pressed, taken) in steps {
            holds.set(*held, *pressed, |held, pressed| {
                sent.push((held, pressed));
                *taken
            });
        }
        holds.retry(|held, pressed| {
            sent.push((held, pressed));
            retry_taken
        });
        // Whatever is still owed goes out exactly once when Windows takes input again.
        let mut later = Vec::new();
        holds.retry(|held, pressed| {
            later.push((held, pressed));
            true
        });
        holds.retry(|held, pressed| {
            later.push((held, pressed));
            true
        });
        assert!(!holds.stuck());
        sent.extend(later);
        sent
    }

    #[test]
    fn releases_only_what_windows_let_it_press() {
        let key = Held::Key(Key {
            scancode: 0x2a,
            extended: false,
        });
        let button = Held::Button(Button::Left);
        // An elevated window refused the press and the release: nothing is owed afterwards.
        assert_eq!(
            held_through(&[(button, true, false), (button, false, false)], true),
            [(button, true)],
        );
        // The press was taken and the release refused: it is retried until it is taken, and a
        // press refused in between does not cancel it.
        assert_eq!(
            held_through(
                &[(key, true, true), (key, false, false), (key, true, false)],
                false,
            ),
            [
                (key, true),
                (key, false),
                (key, true),
                (key, false),
                (key, false),
            ],
        );
        // A taken press ends the wait for the old release; the viewer's own release follows.
        assert_eq!(
            held_through(
                &[
                    (key, true, true),
                    (key, false, false),
                    (key, true, true),
                    (key, false, true),
                ],
                true,
            ),
            [(key, true), (key, false), (key, true), (key, false)],
        );
        // The first press was refused but a repeat was taken, so the key is down and released.
        assert_eq!(
            held_through(
                &[(key, true, false), (key, true, true), (key, false, true)],
                true,
            ),
            [(key, true), (key, true), (key, false)],
        );
    }

    #[test]
    fn turns_wheel_px_into_wheel_units_and_carries_the_rest() {
        let mut wheel = Wheel::default();
        assert_eq!(wheel.take(60.0), 120);
        assert_eq!(wheel.take(-30.0), -60);
        assert_eq!(wheel.take(0.3), 0);
        assert_eq!(wheel.take(0.3), 1);
        assert_eq!(wheel.take(1e12), 2400);
        assert_eq!(wheel.take(-1e12), -2400);
        // A delta too large to convert scrolls its most and leaves the wheel working.
        assert_eq!(wheel.take(f64::MAX), 2400);
        assert_eq!(wheel.take(f64::MIN), -2400);
        assert_eq!(wheel.take(60.0), 120);
    }

    #[test]
    fn names_a_key_by_what_it_was_to_the_viewer() {
        assert_eq!(named_code("Shift", "ShiftRight"), "ShiftRight");
        assert_eq!(named_code("Enter", "NumpadEnter"), "NumpadEnter");
        assert_eq!(named_code("Home", "Numpad7"), "Home");
        assert_eq!(named_code("Control", "CapsLock"), "ControlLeft");
        assert_eq!(named_code("Enter", ""), "Enter");
        assert_eq!(named_code("Unidentified", "F13"), "F13");
    }
}
