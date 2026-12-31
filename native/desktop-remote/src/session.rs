//! The helper's one loop, the same on every host: commands in on stdin, frames out on stdout.

use std::io::{self, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

use crate::frame;
use crate::input::{self, Backend, Input};
use crate::protocol::{self, Command};

/// About 20 frames a second, and only when the picture changed.
const FRAME_INTERVAL: Duration = Duration::from_millis(50);
/// How soon to look again when the last frame is still being written.
const WRITER_RETRY: Duration = Duration::from_millis(5);
/// How often a session with no frames to send still services its display and looks for its end.
const IDLE_INTERVAL: Duration = Duration::from_millis(100);
/// Commands waiting to be applied. A full queue holds stdin, and so the server, up.
const COMMAND_BACKLOG: usize = 256;
/// Commands applied before a due frame gets its turn.
const COMMAND_BATCH: usize = 64;

/// Why the helper stopped by itself. The message goes to stderr and the variant picks the exit
/// code, which is how the server tells a missing permission from a host that cannot do this.
#[derive(Debug)]
pub enum Failure {
    /// The display went away mid-session, or something else broke.
    Lost(String),
    /// macOS: the Screen Recording permission is missing.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    ScreenRecordingDenied(String),
    /// macOS: the Accessibility permission, which injecting input needs, is missing.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    AccessibilityDenied(String),
    /// This host has no desktop the helper can stream: no display, an unsupported one, or a
    /// session nobody is signed in to.
    Unavailable(String),
    /// macOS: screen capture gave no picture in the time a start may take. Often macOS is
    /// waiting for someone at that Mac to answer a prompt, which the helper cannot see.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    CaptureNotStarted(String),
}

impl Failure {
    pub fn exit_code(&self) -> u8 {
        match self {
            Self::Lost(_) => 1,
            Self::ScreenRecordingDenied(_) => 10,
            Self::AccessibilityDenied(_) => 11,
            Self::Unavailable(_) => 12,
            Self::CaptureNotStarted(_) => 13,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Lost(message)
            | Self::ScreenRecordingDenied(message)
            | Self::AccessibilityDenied(message)
            | Self::Unavailable(message)
            | Self::CaptureNotStarted(message) => message,
        }
    }
}

/// One host's screen and input. The session calls it from the main thread only.
pub trait Desktop: Backend {
    /// The whole screen in native px. It may change between captures.
    fn size(&self) -> (u16, u16);
    /// Runs after each batch of input and at least every `IDLE_INTERVAL`: sends what was
    /// injected and services the display connection.
    fn pump(&mut self) -> Result<(), Failure>;
    /// Brings `pixels` up to date, pointer included. True when the picture differs from the
    /// previous capture, so an idle screen sends nothing.
    fn capture(&mut self) -> Result<bool, Failure>;
    /// `size()` worth of BGRX rows, top row first, without padding.
    fn pixels(&self) -> &[u8];
    /// The viewer stopped watching: `capture` is not called again until it resumes. Hosts that
    /// record continuously stop here and start again from their next `capture`.
    fn pause(&mut self) {}
    /// Runs once on the way out, after held keys and buttons were released: undoes whatever the
    /// adapter changed on the host, and returns only once the host has acted on the releases.
    /// A display server may drop what a client sent just before it hung up.
    fn close(&mut self);
}

/// Releases held input however the session ends, a panic included.
struct Held<D: Desktop> {
    desktop: D,
    input: Input<D::Key>,
}

impl<D: Desktop> Drop for Held<D> {
    fn drop(&mut self) {
        self.input.release_all(&mut self.desktop);
        self.desktop.close();
    }
}

/// Runs until stdin ends, a termination signal arrives or the display is lost.
pub fn run(desktop: impl Desktop, terminated: &AtomicBool) -> Result<(), Failure> {
    let (commands, ended) = read_commands();
    let writer = Writer::start();
    let over = || {
        terminated.load(Ordering::Relaxed)
            || ended.load(Ordering::Relaxed)
            || writer.failed.load(Ordering::Relaxed)
    };
    let mut held = Held {
        desktop,
        input: Input::new(),
    };
    // Nothing is captured before the viewer's first cap: a whole 5K screen is not a frame
    // anyone asked for.
    let mut cap = None;
    let mut scaled = Vec::new();
    let mut paused = false;
    // A frame is owed after a resume and after every cap, changed screen or not.
    let mut owed = true;
    let mut next_frame = Instant::now();
    loop {
        if over() {
            return Ok(());
        }
        let wait = if paused || cap.is_none() {
            IDLE_INTERVAL
        } else {
            next_frame.saturating_duration_since(Instant::now())
        };
        match commands.recv_timeout(wait) {
            Ok(first) => {
                let batch = std::iter::once(first).chain(commands.try_iter());
                for command in batch.take(COMMAND_BATCH) {
                    // Commands still queued when stdin ends are dropped, not applied: releasing
                    // what is held must not wait behind them.
                    if over() {
                        return Ok(());
                    }
                    match command {
                        Command::Pause => {
                            paused = true;
                            held.input.release_all(&mut held.desktop);
                            held.desktop.pause();
                        }
                        Command::Resume => {
                            paused = false;
                            owed = true;
                        }
                        Command::ReleaseControl => held.input.release_all(&mut held.desktop),
                        Command::FrameCap {
                            max_width,
                            max_height,
                        } => {
                            cap = Some((cap_edge(max_width), cap_edge(max_height)));
                            owed = true;
                        }
                        // A paused viewer is not looking at what its input would do.
                        _ if paused => {}
                        Command::Text { text } => {
                            for piece in input::text_pieces(&text) {
                                if over() {
                                    return Ok(());
                                }
                                held.desktop.type_text(&piece);
                                held.desktop.pump()?;
                            }
                        }
                        command => {
                            let size = held.desktop.size();
                            held.input.handle(&command, size, &mut held.desktop);
                        }
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
        held.desktop.pump()?;
        let now = Instant::now();
        let Some(cap) = cap.filter(|_| !paused && now >= next_frame) else {
            continue;
        };
        if writer.busy.load(Ordering::Relaxed) {
            // The server has not taken the last frame yet; changes keep until it has.
            next_frame = now + WRITER_RETRY;
            continue;
        }
        next_frame = now + FRAME_INTERVAL;
        owed |= held.desktop.capture()?;
        if !owed {
            continue;
        }
        let (width, height) = held.desktop.size();
        let (sent_width, sent_height) = frame::scaled_size(width, height, cap);
        let pixels = if (sent_width, sent_height) == (width, height) {
            held.desktop.pixels()
        } else {
            frame::downscale(
                held.desktop.pixels(),
                usize::from(width),
                usize::from(height),
                usize::from(sent_width),
                usize::from(sent_height),
                &mut scaled,
            );
            &scaled
        };
        // A frame that cannot be encoded stays owed and is retried with the next capture.
        if let Ok(message) = frame::encode(pixels, sent_width, sent_height, (width, height)) {
            writer.send(message);
            owed = false;
        }
    }
}

fn cap_edge(edge: f64) -> u16 {
    edge.clamp(1.0, f64::from(u16::MAX)) as u16
}

/// Commands as they arrive, and a flag raised the moment stdin ends. The flag is separate
/// because the channel only reports the end after everything queued before it was taken.
fn read_commands() -> (Receiver<Command>, Arc<AtomicBool>) {
    let (sender, receiver) = mpsc::sync_channel(COMMAND_BACKLOG);
    let ended = Arc::new(AtomicBool::new(false));
    let reader_ended = ended.clone();
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut line = Vec::new();
        while let Ok(true) = protocol::read_line(&mut stdin, &mut line) {
            match protocol::parse(&line) {
                Some(Command::Unknown) | None => {}
                Some(command) => {
                    if sender.send(command).is_err() {
                        break;
                    }
                }
            }
        }
        reader_ended.store(true, Ordering::Relaxed);
    });
    (receiver, ended)
}

/// Writes frames off the main thread, one at a time. A frame is larger than a pipe's buffer,
/// so a server that stopped reading would otherwise block the loop that has to notice stdin
/// ending and release what is held.
struct Writer {
    frames: SyncSender<Vec<u8>>,
    busy: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
}

impl Writer {
    fn start() -> Self {
        let (frames, queued) = mpsc::sync_channel::<Vec<u8>>(1);
        let busy = Arc::new(AtomicBool::new(false));
        let failed = Arc::new(AtomicBool::new(false));
        let (writer_busy, writer_failed) = (busy.clone(), failed.clone());
        thread::spawn(move || {
            let mut stdout = io::stdout().lock();
            for message in queued {
                if stdout
                    .write_all(&message)
                    .and_then(|()| stdout.flush())
                    .is_err()
                {
                    writer_failed.store(true, Ordering::Relaxed);
                    return;
                }
                writer_busy.store(false, Ordering::Relaxed);
            }
        });
        Self {
            frames,
            busy,
            failed,
        }
    }

    /// Only called while not `busy`, so the one-frame queue always has room.
    fn send(&self, message: Vec<u8>) {
        self.busy.store(true, Ordering::Relaxed);
        if self.frames.try_send(message).is_err() {
            self.failed.store(true, Ordering::Relaxed);
        }
    }
}
