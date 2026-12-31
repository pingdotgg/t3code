//! Runs the built helper against an X server of its own: a headless Xvfb each test starts on a
//! free display number and stops again. No display that already exists is ever connected to.
//! The tests pass without running anything where Xvfb is not installed.
#![cfg(target_os = "linux")]

use std::cell::{Cell, RefCell};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xproto::{self, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

const SCREEN: (u32, u32) = (320, 240);
const SHIFT_LEFT: u32 = 0xffe1;
const CONTROL_LEFT: u32 = 0xffe3;
const ALT_LEFT: u32 = 0xffe9;
const VOID_SYMBOL: u32 = 0x00ff_ffff;
/// Far longer than anything here takes; only a hung helper waits this long.
const PATIENCE: Duration = Duration::from_secs(20);
/// Servers that start in the same moment, as the tests of one run would, can take each other's
/// socket, and one of them then reports a display that refuses every connection. They start
/// one at a time instead.
static STARTING: Mutex<()> = Mutex::new(());

struct Xvfb {
    server: Child,
    display: String,
}

impl Xvfb {
    /// None where Xvfb is not installed.
    fn start() -> Option<Self> {
        let _starting = STARTING.lock().unwrap_or_else(PoisonError::into_inner);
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

/// What a key window hears on a connection of its own, in the order the X server told it, so
/// a test can wait for the host to get somewhere while text is still being typed. No frame
/// marks that moment: a frame cap waits its turn behind the text.
struct Heard {
    events: Receiver<Event>,
    window: xproto::Window,
}

impl Heard {
    fn start(xvfb: &Xvfb) -> Self {
        let connection = xvfb.connect();
        let window = key_window(&connection);
        let heard = xproto::EventMask::KEY_PRESS
            | xproto::EventMask::KEY_RELEASE
            | xproto::EventMask::BUTTON_RELEASE;
        connection
            .change_window_attributes(
                window,
                &xproto::ChangeWindowAttributesAux::new().event_mask(heard),
            )
            .unwrap();
        connection.sync().unwrap();
        let (sender, events) = mpsc::channel();
        // Ends with the X server, which outlives no test.
        thread::spawn(move || {
            while let Ok(event) = connection.wait_for_event() {
                if sender.send(event).is_err() {
                    return;
                }
            }
        });
        Self { events, window }
    }

    /// Waits for the next event `wanted` picks out. Returns the key presses heard before it.
    fn until(&self, what: &str, wanted: impl Fn(&Event) -> bool) -> usize {
        let mut presses = 0;
        loop {
            let event = self
                .events
                .recv_timeout(PATIENCE)
                .unwrap_or_else(|_| panic!("{what}: the window heard no such thing"));
            if wanted(&event) {
                return presses;
            }
            presses += usize::from(matches!(event, Event::KeyPress(_)));
        }
    }

    /// The key presses heard up to now: the X server tells of them ahead of a message that
    /// `connection` sends the window here.
    fn presses(&self, connection: &RustConnection) -> usize {
        let message =
            xproto::ClientMessageEvent::new(32, self.window, xproto::AtomEnum::STRING, [0u32; 5]);
        connection
            .send_event(false, self.window, xproto::EventMask::NO_EVENT, message)
            .unwrap();
        connection.flush().unwrap();
        self.until("its own message", |event| {
            matches!(event, Event::ClientMessage(_))
        })
    }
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
    let control = keys.keycode(CONTROL_LEFT);
    let heard = Heard::start(&xvfb);
    let mut helper = xvfb.helper();

    helper.send(&[
        &mouse("down", 20, 20, "left", 1),
        &mouse("down", 20, 20, "right", 3),
        &key("down", "Control", "ControlLeft", 2),
    ]);
    helper.settle(160);
    assert_eq!(pressed(&connection), [control]);
    assert!(any_button(&connection));
    heard.presses(&connection);

    // Ten seconds of typing: each character waits for the one keycode there is to rest.
    let paste: String = ('一'..).take(40).collect();
    let characters = paste.chars().count();
    let text = format!(r#"{{"type":"text","text":"{paste}"}}"#);
    helper.send(&[
        &text,
        // The viewer's keyboard repeats the key it holds, which is no press to wait behind.
        &key("down", "Control", "ControlLeft", 2),
        &key("up", "Control", "ControlLeft", 0),
    ]);
    let mut typed = heard.until(
        "a key let go of mid-text comes up",
        |event| matches!(event, Event::KeyRelease(key) if key.detail == control),
    );
    assert!(typed < characters, "the key came up behind the text");

    // A drag keeps its turn behind the text: where the pointer goes and what it lets go of
    // can decide which window the rest of the text is typed into.
    helper.send(&[
        &mouse("move", 25, 35, "none", 3),
        &mouse("up", 30, 40, "left", 2),
    ]);

    // Giving up control lets go of the rest where it is, and the text keeps coming.
    helper.send(&[r#"{"type":"releaseControl"}"#]);
    let released = RefCell::new(Vec::new());
    typed += heard.until("both buttons come up with control", |event| {
        let Event::ButtonRelease(button) = event else {
            return false;
        };
        let mut released = released.borrow_mut();
        released.push((button.detail, button.root_x, button.root_y));
        released.len() == 2
    });
    let mut released = released.into_inner();
    released.sort_unstable();
    assert_eq!(released, [(1, 20, 20), (3, 20, 20)]);
    typed += 1 + heard.until("the text goes on", |event| {
        matches!(event, Event::KeyPress(_))
    });

    // A viewer that stops watching stops its text too.
    helper.send(&[r#"{"type":"pause"}"#, r#"{"type":"resume"}"#]);
    helper.settle(80);
    typed += heard.presses(&connection);
    assert!(typed < characters, "{typed} typed");

    // The server ends stdin and kills what is still running two seconds later. Text in the
    // middle of a rest must not keep what is held, or a borrowed keycode, past that.
    helper.send(&[&mouse("down", 20, 20, "left", 1), &text]);
    heard.until("the text is under way again", |event| {
        matches!(event, Event::KeyPress(_))
    });
    assert!(any_button(&connection));
    assert_eq!(helper.end(), Some(0));
    // It left without typing the text out first.
    let typed = 1 + heard.presses(&connection);
    assert!(typed < characters, "{typed} typed");
    assert!(!any_button(&connection));
    let pasted = 0x0100_4e00..0x0100_4e00 + characters as u32;
    let keys = Keys::read(&connection);
    assert!(!keys.symbols.iter().any(|symbol| pasted.contains(symbol)));
}

#[test]
fn keeps_a_shortcut_queued_behind_text_whole() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    let keys = Keys::read(&connection);
    let heard = Heard::start(&xvfb);
    let mut helper = xvfb.helper();

    let characters = 2000;
    let text = format!(r#"{{"type":"text","text":"{}"}}"#, "a".repeat(characters));
    // One write, so the helper has the shortcut waiting behind text it has yet to type out.
    helper.send(&[&[
        mouse("move", 20, 20, "none", 0),
        key("down", "Control", "ControlLeft", 2),
        text,
        key("down", "s", "KeyS", 2),
        key("up", "s", "KeyS", 2),
        key("up", "Control", "ControlLeft", 0),
    ]
    .join("\n")]);
    // Control and the text come first, and the S goes down with Control still held: let go
    // of ahead of the S, Control would make a letter of it.
    let s = keys.keycode(u32::from('s'));
    let with = Cell::new(None);
    let before = heard.until("the S goes down", |event| match event {
        Event::KeyPress(key) if key.detail == s => {
            with.set(Some(key.state));
            true
        }
        _ => false,
    });
    assert_eq!(before, 1 + characters);
    assert!(with.take().unwrap().contains(xproto::KeyButMask::CONTROL));
    let control = keys.keycode(CONTROL_LEFT);
    heard.until(
        "Control comes up",
        |event| matches!(event, Event::KeyRelease(key) if key.detail == control),
    );
}

#[test]
fn types_what_option_composed_and_presses_its_shortcut_where_the_key_is() {
    let Some(xvfb) = Xvfb::start() else { return };
    let connection = xvfb.connect();
    let keys = Keys::read(&connection);
    // A German host: ß has a key of its own, where a US layout has the minus.
    let eszett = keys.keycode(u32::from('-'));
    connection
        .change_keyboard_mapping(1, eszett, 1, &[0xdf])
        .unwrap();
    connection.sync().unwrap();
    let heard = Heard::start(&xvfb);
    let mut helper = xvfb.helper();

    // What an Apple viewer sends for a German layout's Option+L, which types an @, and for a
    // US layout's Option+S, which says ß and means Alt+S.
    helper.send(&[
        &mouse("move", 20, 20, "none", 0),
        &key("down", "@", "KeyL", 0),
        &key("up", "@", "KeyL", 0),
        &key("down", "Alt", "AltLeft", 1),
        &key("down", "Unidentified", "KeyS", 1),
        &key("up", "ß", "KeyS", 1),
        &key("up", "Alt", "AltLeft", 0),
    ]);
    let s = keys.keycode(u32::from('s'));
    let pressed = RefCell::new(Vec::new());
    heard.until("the shortcut's key goes down", |event| {
        let Event::KeyPress(key) = event else {
            return false;
        };
        let level = usize::from(key.state.contains(xproto::KeyButMask::SHIFT));
        let alt = key.state.contains(xproto::KeyButMask::MOD1);
        pressed.borrow_mut().push((key.detail, level, alt));
        key.detail == s
    });
    let pressed = pressed.into_inner();
    let at = pressed
        .iter()
        .find(|(keycode, level, _)| keys.symbol(*keycode, *level) == u32::from('@'));
    assert!(matches!(at, Some((.., false))), "{pressed:?}");
    assert_eq!(pressed.last(), Some(&(s, 0, true)));
    assert!(pressed.iter().all(|(keycode, ..)| *keycode != eszett));
    let alt = keys.keycode(ALT_LEFT);
    heard.until(
        "Alt comes up",
        |event| matches!(event, Event::KeyRelease(key) if key.detail == alt),
    );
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
