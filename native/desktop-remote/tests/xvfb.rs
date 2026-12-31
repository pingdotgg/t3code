//! Runs the built helper against an X server of its own: a headless Xvfb each test starts on a
//! free display number and stops again. No display that already exists is ever connected to.
//! The tests pass without running anything where Xvfb is not installed.
#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xproto::{self, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

const SCREEN: (u32, u32) = (320, 240);
const SHIFT_LEFT: u32 = 0xffe1;
const CONTROL_LEFT: u32 = 0xffe3;
const VOID_SYMBOL: u32 = 0x00ff_ffff;
/// Far longer than anything here takes; only a hung helper waits this long.
const PATIENCE: Duration = Duration::from_secs(20);
const START_TRIES: usize = 5;
/// How soon the host has to act on something that must not wait for text to be typed.
const PROMPT: Duration = Duration::from_secs(2);

struct Xvfb {
    server: Child,
    display: String,
}

impl Xvfb {
    /// None where Xvfb is not installed.
    fn start() -> Option<Self> {
        // Servers started side by side, as the tests of one run are, now and then report a
        // display that refuses connections. Such a start is thrown away and made again.
        for _ in 0..START_TRIES {
            let xvfb = Self::spawn()?;
            let listening = (0..100).any(|_| {
                RustConnection::connect(Some(&xvfb.display)).is_ok() || {
                    thread::sleep(Duration::from_millis(10));
                    false
                }
            });
            if listening {
                return Some(xvfb);
            }
        }
        panic!("Xvfb took no connections in {START_TRIES} starts");
    }

    fn spawn() -> Option<Self> {
        let mut server = match Command::new("Xvfb")
            // The server picks a free display number and reports it once it is listening.
            .args(["-displayfd", "1", "-screen", "0", "320x240x24"])
            .args(["-nolisten", "tcp", "-noreset"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(server) => server,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                eprintln!("skipped: Xvfb is not installed");
                return None;
            }
            Err(error) => panic!("Xvfb did not start: {error}"),
        };
        let mut number = String::new();
        BufReader::new(server.stdout.take().unwrap())
            .read_line(&mut number)
            .unwrap();
        let number: u32 = number.trim().parse().expect("Xvfb reported no display");
        Some(Self {
            server,
            display: format!(":{number}"),
        })
    }

    fn connect(&self) -> RustConnection {
        RustConnection::connect(Some(&self.display)).unwrap().0
    }

    fn helper(&self) -> Helper {
        let mut process = Command::new(env!("CARGO_BIN_EXE_t3-desktop-remote"))
            .env("DISPLAY", &self.display)
            .env_remove("XAUTHORITY")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut stdout = process.stdout.take().unwrap();
        let (sender, frames) = mpsc::channel();
        thread::spawn(move || {
            loop {
                let mut header = [0u8; 12];
                if stdout.read_exact(&mut header).is_err() {
                    return;
                }
                let field = |at: usize| u32::from_be_bytes(header[at..at + 4].try_into().unwrap());
                let mut jpeg = vec![0; field(0) as usize];
                stdout.read_exact(&mut jpeg).unwrap();
                let frame = Frame {
                    native: (field(4), field(8)),
                    sent: jpeg_size(&jpeg),
                    jpeg,
                };
                if sender.send(frame).is_err() {
                    return;
                }
            }
        });
        Helper {
            stdin: process.stdin.take(),
            process,
            frames,
        }
    }
}

impl Drop for Xvfb {
    fn drop(&mut self) {
        // SIGTERM lets the server remove its socket and lock file.
        // SAFETY: the pid is this test's own child, which has not been waited for yet.
        unsafe { libc::kill(self.server.id() as libc::pid_t, libc::SIGTERM) };
        let _ = self.server.wait();
    }
}

struct Frame {
    native: (u32, u32),
    sent: (u32, u32),
    jpeg: Vec<u8>,
}

/// The picture size in a JPEG's start-of-frame segment.
fn jpeg_size(jpeg: &[u8]) -> (u32, u32) {
    assert_eq!(jpeg[..2], [0xff, 0xd8]);
    let mut at = 2;
    loop {
        assert_eq!(jpeg[at], 0xff);
        let length = usize::from(u16::from_be_bytes([jpeg[at + 2], jpeg[at + 3]]));
        if matches!(jpeg[at + 1], 0xc0..=0xc2) {
            let edge = |at: usize| u32::from(u16::from_be_bytes([jpeg[at], jpeg[at + 1]]));
            return (edge(at + 7), edge(at + 5));
        }
        at += 2 + length;
    }
}

struct Helper {
    stdin: Option<ChildStdin>,
    process: Child,
    frames: Receiver<Frame>,
}

impl Helper {
    fn send(&mut self, lines: &[&str]) {
        let stdin = self.stdin.as_mut().unwrap();
        for line in lines {
            writeln!(stdin, "{line}").unwrap();
        }
        stdin.flush().unwrap();
    }

    fn frame(&self) -> Frame {
        self.frames
            .recv_timeout(PATIENCE)
            .expect("the helper sent no frame")
    }

    /// Asks for frames `width` wide and waits for the first. A cap always gets a frame, and
    /// commands are applied in order, so everything sent before has reached the X server.
    fn settle(&mut self, width: u32) -> Frame {
        let height = width * SCREEN.1 / SCREEN.0;
        self.send(&[&format!(
            r#"{{"type":"frameCap","maxWidth":{width},"maxHeight":{height}}}"#
        )]);
        loop {
            let frame = self.frame();
            if frame.sent == (width, height) {
                return frame;
            }
        }
    }

    /// Ends stdin the way the server ends a session, and waits for the helper to go.
    fn end(mut self) -> Option<i32> {
        drop(self.stdin.take());
        self.process.wait().unwrap().code()
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn key(action: &str, key: &str, code: &str, modifiers: u32) -> String {
    format!(
        r#"{{"type":"key","action":"{action}","key":"{key}","code":"{code}","modifiers":{modifiers}}}"#
    )
}

fn mouse(action: &str, x: u32, y: u32, button: &str, buttons: u32) -> String {
    format!(
        r#"{{"type":"mouse","action":"{action}","x":{x},"y":{y},"button":"{button}","buttons":{buttons},"clickCount":1,"modifiers":0}}"#
    )
}

struct Keys {
    first_keycode: u8,
    width: usize,
    symbols: Vec<u32>,
}

impl Keys {
    fn read(connection: &RustConnection) -> Self {
        let setup = connection.setup();
        let mapping = connection
            .get_keyboard_mapping(setup.min_keycode, setup.max_keycode - setup.min_keycode + 1)
            .unwrap()
            .reply()
            .unwrap();
        Self {
            first_keycode: setup.min_keycode,
            width: usize::from(mapping.keysyms_per_keycode),
            symbols: mapping.keysyms,
        }
    }

    fn symbol(&self, keycode: u8, level: usize) -> u32 {
        self.symbols[usize::from(keycode - self.first_keycode) * self.width + level]
    }

    fn keycode(&self, keysym: u32) -> u8 {
        (self.first_keycode..=u8::MAX)
            .find(|keycode| self.symbol(*keycode, 0) == keysym)
            .unwrap()
    }
}

/// Waits for the host to get somewhere it has to reach while text is still being typed. No
/// frame marks that moment: a frame cap waits its turn behind the text.
fn promptly(what: &str, mut there: impl FnMut() -> bool) {
    let asked = Instant::now();
    while !there() {
        assert!(asked.elapsed() < PROMPT, "{what}: not within {PROMPT:?}");
        thread::sleep(Duration::from_millis(5));
    }
}

/// The key presses the test's window got since the last count.
fn presses(connection: &RustConnection) -> usize {
    connection.sync().unwrap();
    let mut presses = 0;
    while let Some(event) = connection.poll_for_event().unwrap() {
        presses += usize::from(matches!(event, Event::KeyPress(_)));
    }
    presses
}

/// Leaves the layout one unused keycode, so text it has no key for is typed a character per
/// rest of that keycode.
fn leave_one_keycode(connection: &RustConnection) {
    let keys = Keys::read(connection);
    let unused: Vec<u8> = (keys.first_keycode..=u8::MAX)
        .filter(|keycode| (0..keys.width).all(|level| keys.symbol(*keycode, level) == 0))
        .collect();
    for keycode in &unused[..unused.len() - 1] {
        connection
            .change_keyboard_mapping(1, *keycode, 1, &[VOID_SYMBOL])
            .unwrap();
    }
    connection.sync().unwrap();
}

/// The keycodes the server holds as pressed.
fn pressed(connection: &RustConnection) -> Vec<u8> {
    let keymap = connection.query_keymap().unwrap().reply().unwrap().keys;
    (0..=u8::MAX)
        .filter(|keycode| keymap[usize::from(keycode / 8)] & (1 << (keycode % 8)) != 0)
        .collect()
}

/// A window that hears the keys typed while the pointer is over it, which is where keys go
/// without a window manager. It covers the screen's top left.
fn key_window(connection: &RustConnection) -> xproto::Window {
    let root = &connection.setup().roots[0];
    let window = connection.generate_id().unwrap();
    connection
        .create_window(
            x11rb::COPY_FROM_PARENT as u8,
            window,
            root.root,
            0,
            0,
            200,
            150,
            0,
            xproto::WindowClass::INPUT_OUTPUT,
            root.root_visual,
            &xproto::CreateWindowAux::new().event_mask(xproto::EventMask::KEY_PRESS),
        )
        .unwrap();
    connection.map_window(window).unwrap();
    connection.sync().unwrap();
    window
}

fn pointer(connection: &RustConnection) -> (i16, i16, bool) {
    let root = connection.setup().roots[0].root;
    let reply = connection.query_pointer(root).unwrap().reply().unwrap();
    (
        reply.root_x,
        reply.root_y,
        reply.mask.contains(xproto::KeyButMask::BUTTON1),
    )
}

/// Whether the server holds any of the three mouse buttons as pressed.
fn any_button(connection: &RustConnection) -> bool {
    let root = connection.setup().roots[0].root;
    let mask = connection
        .query_pointer(root)
        .unwrap()
        .reply()
        .unwrap()
        .mask;
    let buttons =
        xproto::KeyButMask::BUTTON1 | xproto::KeyButMask::BUTTON2 | xproto::KeyButMask::BUTTON3;
    mask.intersects(buttons)
}

#[test]
fn streams_the_screen_and_lets_go_of_input_when_stdin_ends() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    let keys = Keys::read(&connection);
    let mut helper = xvfb.helper();

    // Nothing is sent before a cap, so the first frame already fits it.
    helper.send(&[&mouse("move", 300, 200, "none", 0)]);
    helper.send(&[r#"{"type":"frameCap","maxWidth":160,"maxHeight":160}"#]);
    let first = helper.frame();
    assert_eq!(first.native, SCREEN);
    assert_eq!(first.sent, (160, 120));

    // A change on the screen is a frame nobody asked for.
    let root = &connection.setup().roots[0];
    let window = connection.generate_id().unwrap();
    connection
        .create_window(
            x11rb::COPY_FROM_PARENT as u8,
            window,
            root.root,
            0,
            0,
            200,
            150,
            0,
            xproto::WindowClass::INPUT_OUTPUT,
            root.root_visual,
            &xproto::CreateWindowAux::new().background_pixel(root.white_pixel),
        )
        .unwrap();
    connection.map_window(window).unwrap();
    connection.flush().unwrap();
    let changed = helper.frame();
    assert_eq!(changed.sent, (160, 120));
    assert_ne!(changed.jpeg, first.jpeg);

    helper.send(&[
        &mouse("down", 100, 50, "left", 1),
        &key("down", "Shift", "ShiftLeft", 8),
    ]);
    helper.settle(80);
    assert_eq!(pointer(&connection), (100, 50, true));
    assert_eq!(pressed(&connection), [keys.keycode(SHIFT_LEFT)]);

    assert_eq!(helper.end(), Some(0));
    assert_eq!(pressed(&connection), []);
    assert_eq!(pointer(&connection), (100, 50, false));
}

#[test]
fn lets_go_at_the_end_of_stdin_whatever_is_still_queued() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    let keys = Keys::read(&connection);
    let window = key_window(&connection);
    let mut helper = xvfb.helper();

    helper.send(&[
        &mouse("move", 20, 20, "none", 0),
        &key("down", "Control", "ControlLeft", 2),
    ]);
    helper.settle(160);
    assert_eq!(pressed(&connection), [keys.keycode(CONTROL_LEFT)]);

    // Far more than the helper types before it has read to the end of its input.
    let (texts, characters) = (1000, 1000);
    let text = format!(r#"{{"type":"text","text":"{}"}}"#, "a".repeat(characters));
    helper.send(&vec![text.as_str(); texts]);
    assert_eq!(helper.end(), Some(0));
    assert_eq!(pressed(&connection), []);

    connection.sync().unwrap();
    let mut typed = 0;
    while let Some(event) = connection.poll_for_event().unwrap() {
        typed += usize::from(matches!(event, Event::KeyPress(_)));
    }
    connection.destroy_window(window).unwrap();
    assert!(
        typed < texts * characters / 2,
        "{typed} typed after the end"
    );
}

#[test]
fn presses_the_buttons_a_left_handed_host_means() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    let mut map = connection
        .get_pointer_mapping()
        .unwrap()
        .reply()
        .unwrap()
        .map;
    map.swap(0, 2);
    let set = connection.set_pointer_mapping(&map).unwrap().reply();
    assert_eq!(set.unwrap().status, xproto::MappingStatus::SUCCESS);
    let mut helper = xvfb.helper();

    helper.send(&[&mouse("down", 10, 10, "left", 1)]);
    helper.settle(160);
    assert_eq!(pointer(&connection), (10, 10, true));

    // The host goes back to a right-handed mouse in the middle of the session.
    helper.send(&[&mouse("up", 10, 10, "left", 0)]);
    helper.settle(80);
    map.swap(0, 2);
    connection
        .set_pointer_mapping(&map)
        .unwrap()
        .reply()
        .unwrap();
    helper.settle(160);
    helper.send(&[&mouse("down", 10, 10, "left", 1)]);
    helper.settle(80);
    assert_eq!(pointer(&connection), (10, 10, true));

    // A click right behind another change comes up as whichever button it went down as.
    helper.send(&[&mouse("up", 10, 10, "left", 0)]);
    helper.settle(160);
    map.swap(0, 2);
    connection
        .set_pointer_mapping(&map)
        .unwrap()
        .reply()
        .unwrap();
    helper.send(&[&mouse("down", 10, 10, "left", 1)]);
    helper.settle(80);
    assert!(any_button(&connection));
    helper.send(&[&mouse("up", 10, 10, "left", 0)]);
    helper.settle(160);
    assert!(!any_button(&connection));
}

#[test]
fn lets_go_without_waiting_for_text_to_be_typed() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    leave_one_keycode(&connection);
    let keys = Keys::read(&connection);
    key_window(&connection);
    let mut helper = xvfb.helper();

    helper.send(&[
        &mouse("down", 20, 20, "left", 1),
        &key("down", "Control", "ControlLeft", 2),
    ]);
    helper.settle(160);
    assert_eq!(pressed(&connection), [keys.keycode(CONTROL_LEFT)]);
    assert!(any_button(&connection));
    presses(&connection);

    // Ten seconds of typing: each character waits for the one keycode there is to rest.
    let paste: String = ('一'..).take(40).collect();
    let text = format!(r#"{{"type":"text","text":"{paste}"}}"#);
    helper.send(&[&text, &key("up", "Control", "ControlLeft", 0)]);
    promptly("a key let go of mid-text comes up", || {
        pressed(&connection).is_empty()
    });
    assert!(any_button(&connection));

    // Giving up control lets go of the rest, and the text keeps coming.
    helper.send(&[r#"{"type":"releaseControl"}"#]);
    promptly("the button comes up with control", || {
        !any_button(&connection)
    });
    let mut typed = presses(&connection);
    promptly("the text goes on", || {
        let more = presses(&connection);
        typed += more;
        more > 0
    });

    // A viewer that stops watching stops its text too.
    helper.send(&[r#"{"type":"pause"}"#, r#"{"type":"resume"}"#]);
    helper.settle(80);
    typed += presses(&connection);
    assert!(typed < paste.chars().count(), "{typed} typed");

    // The server ends stdin and kills what is still running two seconds later. Text in the
    // middle of a rest must not keep what is held, or a borrowed keycode, past that.
    helper.send(&[&mouse("down", 20, 20, "left", 1), &text]);
    promptly("the text is under way again", || presses(&connection) > 0);
    assert!(any_button(&connection));
    let ended = Instant::now();
    assert_eq!(helper.end(), Some(0));
    assert!(
        ended.elapsed() < Duration::from_secs(1),
        "{:?}",
        ended.elapsed()
    );
    assert!(!any_button(&connection));
    let pasted = 0x0100_4e00..0x0100_4e00 + paste.chars().count() as u32;
    let keys = Keys::read(&connection);
    assert!(!keys.symbols.iter().any(|symbol| pasted.contains(symbol)));
}

#[test]
fn drops_input_while_paused_and_releases_what_was_held() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    let keys = Keys::read(&connection);
    let mut helper = xvfb.helper();

    helper.send(&[&key("down", "Shift", "ShiftLeft", 8)]);
    helper.settle(160);
    assert_eq!(pressed(&connection), [keys.keycode(SHIFT_LEFT)]);

    helper.send(&[
        r#"{"type":"pause"}"#,
        &key("down", "Control", "ControlLeft", 2),
        &mouse("down", 10, 10, "left", 1),
        r#"{"type":"resume"}"#,
    ]);
    helper.settle(80);
    assert_eq!(pressed(&connection), []);
    assert!(!pointer(&connection).2);

    helper.send(&[
        &key("down", "Control", "ControlLeft", 2),
        r#"{"type":"releaseControl"}"#,
        "not a command",
    ]);
    helper.settle(160);
    assert_eq!(pressed(&connection), []);
    helper.send(&[&key("down", "Control", "ControlLeft", 2)]);
    helper.settle(80);
    assert_eq!(pressed(&connection), [keys.keycode(CONTROL_LEFT)]);
}

#[test]
fn types_what_the_viewer_typed_whatever_the_layout() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    let mut helper = xvfb.helper();

    key_window(&connection);

    // Characters a US layout has no key for, few enough that each gets a keycode of its own.
    let unusual: String = ('α'..='μ').collect();
    helper.send(&[
        &mouse("move", 20, 20, "none", 0),
        &key("down", "a", "KeyA", 0),
        &key("down", "a", "KeyA", 0),
        &key("up", "a", "KeyA", 0),
        // The viewer's Caps Lock: a capital without Shift.
        &key("down", "Q", "KeyQ", 0),
        &key("up", "Q", "KeyQ", 0),
        &format!(r#"{{"type":"text","text":"Hi, €5!\r\n{unusual}"}}"#),
    ]);
    helper.settle(160);
    connection.sync().unwrap();

    let keys = Keys::read(&connection);
    let mut typed = String::new();
    while let Some(event) = connection.poll_for_event().unwrap() {
        let Event::KeyPress(event) = event else {
            continue;
        };
        let level = usize::from(event.state.contains(xproto::KeyButMask::SHIFT));
        typed.push(match keys.symbol(event.detail, level) {
            0xff0d => '\n',
            0xffe1 => continue,
            symbol => char::from_u32(symbol & 0x00ff_ffff).unwrap(),
        });
    }
    assert_eq!(typed, format!("aaQHi, €5!\n{unusual}"));

    // The borrowed keycodes are given back on the way out.
    let borrowed = |keys: &Keys| {
        let greek = 0x0100_03b1..=0x0100_03bc;
        keys.symbols.iter().any(|symbol| greek.contains(symbol))
    };
    assert!(borrowed(&Keys::read(&connection)));
    assert_eq!(helper.end(), Some(0));
    assert!(!borrowed(&Keys::read(&connection)));
}

#[test]
fn types_small_letters_while_the_host_has_caps_lock_on() {
    use x11rb::protocol::xkb::{self, ConnectionExt as _};

    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    connection.xkb_use_extension(1, 0).unwrap().reply().unwrap();
    let keyboard = u16::from(xkb::ID::USE_CORE_KBD);
    let lock = xproto::ModMask::LOCK;
    connection
        .xkb_latch_lock_state(
            keyboard,
            lock,
            lock,
            false,
            xkb::Group::M1,
            xproto::ModMask::default(),
            false,
            0,
        )
        .unwrap()
        .check()
        .unwrap();
    let locked = || {
        let state = connection.xkb_get_state(keyboard).unwrap().reply().unwrap();
        state.mods.contains(lock)
    };
    assert!(locked());

    let mut helper = xvfb.helper();
    key_window(&connection);
    helper.send(&[
        &mouse("move", 20, 20, "none", 0),
        r#"{"type":"text","text":"Hi, é5!"}"#,
    ]);
    helper.settle(160);
    connection.sync().unwrap();

    // Read the way a toolkit does: Shift picks the level and Caps Lock capitalizes the result.
    let keys = Keys::read(&connection);
    let mut typed = String::new();
    while let Some(event) = connection.poll_for_event().unwrap() {
        let Event::KeyPress(event) = event else {
            continue;
        };
        let level = usize::from(event.state.contains(xproto::KeyButMask::SHIFT));
        let symbol = match keys.symbol(event.detail, level) {
            0xffe1 => continue,
            symbol => char::from_u32(symbol & 0x00ff_ffff).unwrap(),
        };
        if event.state.contains(xproto::KeyButMask::LOCK) {
            typed.extend(symbol.to_uppercase());
        } else {
            typed.push(symbol);
        }
    }
    assert_eq!(typed, "Hi, é5!");
    // The host's own Caps Lock is as its keyboard left it.
    assert!(locked());
    assert_eq!(helper.end(), Some(0));
}

#[test]
fn says_why_when_there_is_no_x11_display() {
    let output = Command::new(env!("CARGO_BIN_EXE_t3-desktop-remote"))
        // A display number nothing listens on.
        .env("DISPLAY", ":4094")
        .env_remove("XAUTHORITY")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(12));
    assert!(output.stdout.is_empty());
    let reason = String::from_utf8(output.stderr).unwrap();
    assert!(
        reason.starts_with("t3-desktop-remote: Remote desktop needs an X11 session"),
        "{reason}"
    );
}
