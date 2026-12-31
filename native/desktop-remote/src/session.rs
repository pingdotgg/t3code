//! The helper's one loop, the same on every host: commands in on stdin, frames out on stdout.

use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

use crate::frame;
use crate::input::{self, Backend, Input};
use crate::protocol::{self, Command, KeyAction, MouseAction};

/// About 20 frames a second, and only when the picture changed.
const FRAME_INTERVAL: Duration = Duration::from_millis(50);
/// How soon to look again when the last frame is still being written.
const WRITER_RETRY: Duration = Duration::from_millis(5);
/// How often a session with no frames to send still services its display and looks for its end.
const IDLE_INTERVAL: Duration = Duration::from_millis(100);
/// Bytes of commands read and not yet applied before the session gives up on a viewer that
/// sends faster than the host can act: about a thousand of the longest pastes it may send.
const BACKLOG_BYTES: usize = 16 * 1024 * 1024;
/// Commands applied before a due frame gets its turn.
const COMMAND_BATCH: usize = 64;
/// Commands looked at in one turn while they wait behind text. Looking is all it takes to see
/// that the viewer let go, so many more of them fit in a turn than can be applied.
const SORT_BATCH: usize = 4096;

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
    let inbox = Inbox::start();
    let writer = Writer::start();
    let over = || {
        terminated.load(Ordering::Relaxed)
            || inbox.ended.load(Ordering::Relaxed)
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
    // What is left of the text being typed. It goes out a piece per turn of the loop, so a
    // long paste holds up neither frames nor noticing that the session is over.
    let mut typing: VecDeque<String> = VecDeque::new();
    let mut waiting = Waiting::default();
    loop {
        if over() {
            return Ok(());
        }
        if inbox.flooded.load(Ordering::Relaxed) {
            return Err(Failure::Lost(
                "The viewer sent input faster than this desktop could take it.".into(),
            ));
        }
        let wait = if paused || cap.is_none() {
            IDLE_INTERVAL
        } else {
            next_frame.saturating_duration_since(Instant::now())
        };
        // Text on its way out keeps the loop turning by itself.
        let behind = !typing.is_empty() || !waiting.commands.is_empty();
        let first = if behind {
            inbox.queued()
        } else {
            inbox.next(wait)
        };
        let arrived = first
            .into_iter()
            .chain(std::iter::from_fn(|| inbox.queued()))
            .take(if behind { SORT_BATCH } else { COMMAND_BATCH });
        for (command, bytes) in arrived {
            // Commands still queued when stdin ends are dropped, not applied: releasing
            // what is held must not wait behind them.
            if over() {
                return Ok(());
            }
            // Text takes as long as the host needs to type it, a paste full of characters its
            // layout lacks minutes. A viewer that lets go is not kept waiting for it.
            let in_turn = typing.is_empty() && waiting.commands.is_empty();
            match command {
                Command::Pause => {
                    // A paused viewer is not looking at what its input would do, the rest of
                    // a paste included.
                    paused = true;
                    typing.clear();
                    inbox.applied(waiting.drop_from(0));
                    held.input.release_all(&mut held.desktop);
                    held.desktop.pause();
                }
                Command::Resume => {
                    paused = false;
                    owed = true;
                }
                Command::ReleaseControl => {
                    // The keys and clicks the viewer sent before it let go are no longer
                    // wanted. The text ahead of them is, and goes on being typed.
                    inbox.applied(waiting.let_go());
                    held.input.release_all(&mut held.desktop);
                }
                _ if paused && !matches!(command, Command::FrameCap { .. }) => {}
                command if in_turn => apply(command, &mut held, &mut typing, &mut cap, &mut owed),
                command => {
                    if waiting.eases(&command) {
                        // A release lets go now and takes its turn later, where it finds
                        // nothing left to do.
                        held.input.release_early(&command, &mut held.desktop);
                    }
                    waiting.push(command, bytes);
                    continue;
                }
            }
            inbox.applied(bytes);
        }
        for _ in 0..COMMAND_BATCH {
            if !typing.is_empty() {
                break;
            }
            let Some((command, bytes)) = waiting.pop() else {
                break;
            };
            if over() {
                return Ok(());
            }
            let text = matches!(command, Command::Text { .. });
            apply(command, &mut held, &mut typing, &mut cap, &mut owed);
            inbox.applied(bytes);
            if text {
                // What was let go of while this text waited is not held through it either.
                for command in waiting.ease() {
                    held.input.release_early(command, &mut held.desktop);
                }
            }
        }
        if let Some(piece) = typing.front_mut() {
            let typed = held.desktop.type_text(piece);
            let rest = piece
                .char_indices()
                .nth(typed)
                .map_or(piece.len(), |(at, _)| at);
            piece.drain(..rest);
            if piece.is_empty() {
                typing.pop_front();
            }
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

/// Whether a command does something on the host, where a key-up or a button-up only lets go.
fn acts(command: &Command) -> bool {
    match command {
        Command::Key { action, .. } => *action == KeyAction::Down,
        Command::Mouse { action, .. } => *action != MouseAction::Up,
        Command::Wheel { .. } => true,
        _ => false,
    }
}

/// Commands that arrived behind text being typed, each with the bytes it came as. They keep
/// their order and take their turn once the text is out, with one exception: a release lets
/// go ahead of its turn when only text is in front of it. Behind a press or a click it waits,
/// or the Ctrl of a queued Ctrl+S would be up before the S.
#[derive(Default)]
struct Waiting {
    commands: VecDeque<(Command, usize)>,
    /// Where the first command that acts is.
    first_act: Option<usize>,
    /// How many commands, from the front, have done their letting go.
    eased: usize,
}

impl Waiting {
    /// Whether `command`, about to be pushed, lets go ahead of its turn.
    fn eases(&self, command: &Command) -> bool {
        self.first_act.is_none() && !acts(command)
    }

    fn push(&mut self, command: Command, bytes: usize) {
        if self.eases(&command) && self.eased == self.commands.len() {
            self.eased += 1;
        } else if self.first_act.is_none() && acts(&command) {
            self.first_act = Some(self.commands.len());
        }
        self.commands.push_back((command, bytes));
    }

    fn pop(&mut self) -> Option<(Command, usize)> {
        let popped = self.commands.pop_front()?;
        self.eased = self.eased.saturating_sub(1);
        self.first_act = match self.first_act {
            Some(0) => self.commands.iter().position(|(command, _)| acts(command)),
            first_act => first_act.map(|at| at - 1),
        };
        Some(popped)
    }

    /// The commands that can let go by now and have not: those up to the first that acts.
    fn ease(&mut self) -> impl Iterator<Item = &Command> {
        let upto = self.first_act.unwrap_or(self.commands.len());
        let from = self.eased.min(upto);
        self.eased = self.eased.max(upto);
        self.commands.range(from..upto).map(|(command, _)| command)
    }

    /// The viewer let go of the host. What it sent from its first press or click on is
    /// dropped, text included: without the click before it, that text would be typed into
    /// whatever the earlier text went to. Returns the bytes dropped.
    fn let_go(&mut self) -> usize {
        let dropped = self.first_act.map_or(0, |at| self.drop_from(at));
        // Nothing is held any more, so no release has anything left to let go of.
        self.eased = self.commands.len();
        dropped
    }

    /// Drops the commands from `at` on and returns their bytes. A frame cap is kept: it is
    /// about what the viewer sees, not what it did.
    fn drop_from(&mut self, at: usize) -> usize {
        let mut bytes = 0;
        for (command, size) in self.commands.split_off(at) {
            if matches!(command, Command::FrameCap { .. }) {
                self.commands.push_back((command, size));
            } else {
                bytes += size;
            }
        }
        self.first_act = None;
        self.eased = self.eased.min(at);
        bytes
    }
}

/// Applies a command whose turn it is. Text only starts here: it is typed a piece per turn.
fn apply<D: Desktop>(
    command: Command,
    held: &mut Held<D>,
    typing: &mut VecDeque<String>,
    cap: &mut Option<(u16, u16)>,
    owed: &mut bool,
) {
    match command {
        Command::FrameCap {
            max_width,
            max_height,
        } => {
            *cap = Some((cap_edge(max_width), cap_edge(max_height)));
            *owed = true;
        }
        Command::Text { text } => typing.extend(input::text_pieces(&text)),
        command => {
            let size = held.desktop.size();
            held.input.handle(&command, size, &mut held.desktop);
        }
    }
}

fn cap_edge(edge: f64) -> u16 {
    edge.clamp(1.0, f64::from(u16::MAX)) as u16
}

/// The viewer's commands, read as fast as stdin has them. The end of stdin is the end of the
/// session and what is held has to be let go at once, but a pipe only shows its end to a reader
/// that has taken everything before it. So nothing here waits for the commands to be applied.
struct Inbox {
    /// Each command with the bytes it arrived as.
    commands: Receiver<(Command, usize)>,
    /// Bytes read and not yet applied.
    waiting: Arc<AtomicUsize>,
    /// Stdin ended. The channel says so too, but only after everything queued before the end.
    ended: Arc<AtomicBool>,
    /// More was waiting than `BACKLOG_BYTES`, and reading stopped.
    flooded: Arc<AtomicBool>,
}

impl Inbox {
    fn start() -> Self {
        let (sender, commands) = mpsc::channel();
        let inbox = Self {
            commands,
            waiting: Arc::default(),
            ended: Arc::default(),
            flooded: Arc::default(),
        };
        let (waiting, ended, flooded) = (
            inbox.waiting.clone(),
            inbox.ended.clone(),
            inbox.flooded.clone(),
        );
        thread::spawn(move || {
            let mut stdin = io::stdin().lock();
            let mut line = Vec::new();
            while let Ok(true) = protocol::read_line(&mut stdin, &mut line) {
                let command = match protocol::parse(&line) {
                    Some(Command::Unknown) | None => continue,
                    Some(command) => command,
                };
                let bytes = line.len();
                if waiting.fetch_add(bytes, Ordering::Relaxed) + bytes > BACKLOG_BYTES {
                    flooded.store(true, Ordering::Relaxed);
                    return;
                }
                if sender.send((command, bytes)).is_err() {
                    break;
                }
            }
            ended.store(true, Ordering::Relaxed);
        });
        inbox
    }

    /// The next command and its bytes, waiting up to `wait` for one to arrive.
    fn next(&self, wait: Duration) -> Option<(Command, usize)> {
        self.commands.recv_timeout(wait).ok()
    }

    /// The next command and its bytes, if one has arrived already.
    fn queued(&self) -> Option<(Command, usize)> {
        self.commands.try_recv().ok()
    }

    /// Commands of `bytes` in all were applied or dropped, and no longer count as waiting.
    fn applied(&self, bytes: usize) {
        self.waiting.fetch_sub(bytes, Ordering::Relaxed);
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn command(line: &str) -> Command {
        protocol::parse(line.as_bytes()).expect(line)
    }

    fn key(action: &str, key: &str) -> Command {
        command(&format!(
            r#"{{"type":"key","action":"{action}","key":"{key}","code":"{key}"}}"#
        ))
    }

    fn text(text: &str) -> Command {
        command(&format!(r#"{{"type":"text","text":"{text}"}}"#))
    }

    fn click(action: &str) -> Command {
        command(&format!(
            r#"{{"type":"mouse","action":"{action}","x":1,"y":1,"button":"left"}}"#
        ))
    }

    /// Pushes commands as they would arrive behind text, and says which let go on arrival.
    fn arrive(waiting: &mut Waiting, commands: Vec<Command>) -> Vec<bool> {
        commands
            .into_iter()
            .map(|command| {
                let eases = waiting.eases(&command) && !matches!(command, Command::Text { .. });
                waiting.push(command, 1);
                eases
            })
            .collect()
    }

    #[test]
    fn lets_a_release_go_ahead_of_text_but_not_of_a_press() {
        let mut waiting = Waiting::default();
        // Control was down before the text. Its release only has text in front of it.
        assert_eq!(
            arrive(&mut waiting, vec![text("more"), key("up", "Control")]),
            [false, true],
        );
        // Behind the S of a Ctrl+S, the same release would turn the shortcut into a letter.
        let mut waiting = Waiting::default();
        assert_eq!(
            arrive(
                &mut waiting,
                vec![
                    key("down", "s"),
                    key("up", "s"),
                    key("up", "Control"),
                    text("more"),
                    key("up", "Shift"),
                ],
            ),
            [false; 5],
        );
        assert_eq!(waiting.ease().count(), 0);
        // Once the S has had its turn the releases behind it wait for nothing, and are done
        // once however often text starts.
        assert_eq!(
            waiting.pop().map(|(command, _)| command),
            Some(key("down", "s"))
        );
        let behind = [
            key("up", "s"),
            key("up", "Control"),
            text("more"),
            key("up", "Shift"),
        ];
        assert!(waiting.ease().eq(behind.iter()));
        assert_eq!(waiting.ease().count(), 0);
    }

    #[test]
    fn drops_what_follows_the_first_click_when_the_viewer_lets_go() {
        let cap = || command(r#"{"type":"frameCap","maxWidth":2,"maxHeight":2}"#);
        let mut waiting = Waiting::default();
        arrive(
            &mut waiting,
            vec![
                text("for the first window"),
                key("up", "Shift"),
                click("down"),
                click("up"),
                // Meant for the window that click was on.
                text("for the second"),
                cap(),
            ],
        );
        assert_eq!(waiting.let_go(), 3);
        let left: Vec<Command> = std::iter::from_fn(|| waiting.pop())
            .map(|(command, _)| command)
            .collect();
        assert_eq!(
            left,
            [text("for the first window"), key("up", "Shift"), cap()],
        );

        // A pause drops the text too.
        arrive(&mut waiting, vec![text("unseen"), cap(), key("down", "a")]);
        assert_eq!(waiting.drop_from(0), 2);
        assert_eq!(waiting.pop().map(|(command, _)| command), Some(cap()));
        assert!(waiting.commands.is_empty() && waiting.first_act.is_none());
    }
}
