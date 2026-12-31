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
                    inbox.applied(waiting.drop_all());
                    held.input.release_all(&mut held.desktop);
                    held.desktop.pause();
                }
                Command::Resume => {
                    paused = false;
                    owed = true;
                }
                Command::ReleaseControl => {
                    // What the viewer sent the host to do before it let go is no longer
                    // wanted. Its text is, up to the first click, and goes on being typed.
                    inbox.applied(waiting.let_go());
                    held.input.release_all(&mut held.desktop);
                }
                _ if paused && !matches!(command, Command::FrameCap { .. }) => {}
                command if in_turn => apply(command, &mut held, &mut typing, &mut cap, &mut owed),
                command => {
                    waiting.push(command, bytes);
                    ease(&mut waiting, &mut held);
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
            if let Some(command) = command {
                apply(command, &mut held, &mut typing, &mut cap, &mut owed);
            }
            inbox.applied(bytes);
            // A key-up that waited behind this command waits no longer, and is not held
            // through the text this may have started.
            ease(&mut waiting, &mut held);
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

/// Whether a command presses something on the host: a key, a button or the wheel.
fn presses(command: &Command) -> bool {
    match command {
        Command::Key { action, .. } => *action == KeyAction::Down,
        Command::Mouse { action, .. } => *action == MouseAction::Down,
        Command::Wheel { .. } => true,
        _ => false,
    }
}

/// Whether what a command does depends on the keys held with it, as a shortcut's letter does,
/// and a drop with Control held.
fn minds_keys(command: &Command) -> bool {
    presses(command) || is_button_up(command)
}

/// Lets the commands waiting get as far ahead of their turn as they can.
fn ease<D: Desktop>(waiting: &mut Waiting, held: &mut Held<D>) {
    waiting.ease(|command, moved| {
        if held.input.repeats(command) {
            // Queued, the repeat would come out after the text, and keep the release of its
            // own key waiting behind it.
            return Eased::Skipped;
        }
        if is_button_up(command) && !moved {
            // Nothing in front of it moves the pointer or minds the keys held, so the button
            // comes up now, where and as the viewer let go of it, and that was its turn.
            let size = held.desktop.size();
            held.input.handle(command, size, &mut held.desktop);
            return Eased::Skipped;
        }
        if minds_keys(command) {
            return Eased::Waits;
        }
        // A key-up lets go now and takes its turn later, where it finds nothing left to do.
        held.input.release_early(command, &mut held.desktop);
        Eased::Passed
    });
}

fn is_button_up(command: &Command) -> bool {
    matches!(
        command,
        Command::Mouse {
            action: MouseAction::Up,
            ..
        }
    )
}

fn is_move(command: &Command) -> bool {
    matches!(
        command,
        Command::Mouse {
            action: MouseAction::Move,
            ..
        }
    )
}

/// What `Waiting::ease` is to do about a command.
enum Eased {
    /// It minds no key, and has let go of its own if it is a key-up.
    Passed,
    /// It is not to take its turn: it has had it, or is to have none.
    Skipped,
    /// No key-up behind it lets go before it had its turn.
    Waits,
}

/// Commands that arrived behind text being typed, each with the bytes it came as. They keep
/// their order and take their turn once the text is out, with one exception: a key or a
/// button the viewer let go of comes up ahead of its turn, so that text is not typed with it
/// down. Behind a command that minds the keys held a key-up waits, or the Ctrl of a queued
/// Ctrl+S would be up before the S. A button-up waits behind a pointer move as well, or the
/// button would come up short of where it was dragged to.
#[derive(Default)]
struct Waiting {
    /// None for a command that was skipped, which only has its bytes left to give back.
    commands: VecDeque<(Option<Command>, usize)>,
    /// How many commands, from the front, `ease` has been over: all of them, or as far as
    /// the first that waits.
    eased: usize,
    /// How many of those are pointer moves.
    moves: usize,
    /// The command `ease` got as far as waits, and nothing has had its turn since that
    /// could change that.
    stuck: bool,
    /// How many commands, from the front, a viewer that let go has left to be done.
    kept: usize,
}

impl Waiting {
    fn push(&mut self, command: Command, bytes: usize) {
        self.commands.push_back((Some(command), bytes));
    }

    fn pop(&mut self) -> Option<(Option<Command>, usize)> {
        let popped = self.commands.pop_front()?;
        if self.eased > 0 {
            self.eased -= 1;
            self.moves -= usize::from(popped.0.as_ref().is_some_and(is_move));
        }
        self.kept = self.kept.saturating_sub(1);
        self.stuck = false;
        Some(popped)
    }

    /// Shows `look` each command once, in order, up to the first that waits, and says with it
    /// whether a pointer move is waiting in front of the command. The one that waits is shown
    /// again once a command has had its turn. To be called after every push and pop.
    fn ease(&mut self, mut look: impl FnMut(&Command, bool) -> Eased) {
        if self.stuck {
            return;
        }
        while let Some((command, _)) = self.commands.get_mut(self.eased) {
            let moved = self.moves > 0;
            match command.as_ref().map(|command| look(command, moved)) {
                Some(Eased::Waits) => {
                    self.stuck = true;
                    return;
                }
                Some(Eased::Skipped) => *command = None,
                Some(Eased::Passed) => {
                    self.moves += usize::from(command.as_ref().is_some_and(is_move));
                }
                None => {}
            }
            self.eased += 1;
        }
    }

    /// The viewer let go of the host: what it sent the host to do is dropped. Its text stays,
    /// up to the first press. Past one, the text was meant for whatever that click would have
    /// picked. Frame caps stay where they are: they are about what the viewer sees, not what
    /// it did. Returns the bytes dropped.
    fn let_go(&mut self) -> usize {
        let mut bytes = 0;
        let mut pressed = false;
        // What an earlier letting go left is not gone over again.
        for (command, size) in self.commands.split_off(self.kept) {
            pressed |= command.as_ref().is_some_and(presses);
            let stays = match command {
                Some(Command::Text { .. }) => !pressed,
                Some(Command::FrameCap { .. }) => true,
                _ => false,
            };
            if stays {
                self.commands.push_back((command, size));
            } else {
                bytes += size;
            }
        }
        self.settle();
        bytes
    }

    /// Drops everything but the last frame cap. Returns the bytes dropped.
    fn drop_all(&mut self) -> usize {
        let mut bytes = 0;
        let mut cap = None;
        for (command, size) in self.commands.drain(..) {
            bytes += if matches!(command, Some(Command::FrameCap { .. })) {
                cap.replace((command, size)).map_or(0, |(_, size)| size)
            } else {
                size
            };
        }
        self.commands.extend(cap);
        self.settle();
        bytes
    }

    /// Text and frame caps are all that is left: nothing to ease, nothing more to let go of.
    fn settle(&mut self) {
        self.eased = self.commands.len();
        self.kept = self.eased;
        self.moves = 0;
        self.stuck = false;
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

    fn mouse(action: &str, button: &str) -> Command {
        command(&format!(
            r#"{{"type":"mouse","action":"{action}","x":1,"y":1,"button":"{button}"}}"#
        ))
    }

    fn cap(width: u32) -> Command {
        command(&format!(
            r#"{{"type":"frameCap","maxWidth":{width},"maxHeight":2}}"#
        ))
    }

    fn waiting(commands: Vec<Command>) -> Waiting {
        let mut waiting = Waiting::default();
        for command in commands {
            waiting.push(command, 1);
        }
        waiting
    }

    fn left(mut waiting: Waiting) -> Vec<Command> {
        std::iter::from_fn(|| waiting.pop())
            .filter_map(|(command, _)| command)
            .collect()
    }

    /// Eases as the session does, with the host holding Control. Returns what passed, and
    /// which buttons came up.
    fn eased(waiting: &mut Waiting) -> Vec<String> {
        let mut passed = Vec::new();
        waiting.ease(|command, moved| {
            if *command == key("down", "Control") {
                Eased::Skipped
            } else if is_button_up(command) && !moved {
                passed.push(format!("up: {command:?}"));
                Eased::Skipped
            } else if minds_keys(command) {
                Eased::Waits
            } else {
                passed.push(format!("{command:?}"));
                Eased::Passed
            }
        });
        passed
    }

    fn named(commands: Vec<Command>) -> Vec<String> {
        commands
            .iter()
            .map(|command| format!("{command:?}"))
            .collect()
    }

    #[test]
    fn eases_a_key_up_past_all_but_what_minds_the_keys_and_only_once() {
        // Control was down before the text. Behind text and a pointer move, its release has
        // nothing to wait for.
        let behind = || vec![text("more"), mouse("move", "none"), key("up", "Control")];
        let mut queue = waiting(behind());
        assert_eq!(eased(&mut queue), named(behind()));
        // Behind the S of a Ctrl+S, the same release would turn the shortcut into a letter.
        let chord = || {
            vec![
                key("up", "s"),
                // The keyboard repeating the Control it holds is no press to wait behind.
                key("down", "Control"),
                key("up", "Control"),
                text("more"),
                key("up", "Shift"),
            ]
        };
        queue.push(key("down", "s"), 1);
        for command in chord() {
            queue.push(command, 1);
            assert_eq!(eased(&mut queue), [""; 0]);
        }
        // Once the S has had its turn, what is behind it waits for nothing.
        let turns: Vec<_> = (0..4).filter_map(|_| queue.pop()).collect();
        assert_eq!(turns[3].0, Some(key("down", "s")));
        let mut passed = chord();
        passed.remove(1);
        assert_eq!(eased(&mut queue), named(passed));
        assert_eq!(eased(&mut queue), [""; 0]);
        // The repeat gives its bytes back in its turn, and does nothing else.
        let turns: Vec<_> = std::iter::from_fn(|| queue.pop()).collect();
        assert_eq!(turns.len(), 5);
        assert_eq!(turns[1], (None, 1));
    }

    #[test]
    fn brings_a_button_up_where_it_was_let_go_of_and_with_the_keys_held_then() {
        let up = |button: &str| format!("up: {:?}", mouse("up", button));
        let mut queue = waiting(vec![
            text("more"),
            // Let go of before the button was: the drop is a plain one.
            key("up", "Shift"),
            mouse("up", "left"),
            // Let go of after it: only now can it come up.
            key("up", "Control"),
            mouse("move", "none"),
            // Dragged on from where the pointer is, so it comes up when the pointer got there.
            mouse("up", "right"),
            key("up", "Alt"),
        ]);
        let mut passed = named(vec![
            text("more"),
            key("up", "Shift"),
            key("up", "Control"),
            mouse("move", "none"),
        ]);
        passed.insert(2, up("left"));
        assert_eq!(eased(&mut queue), passed);
        queue.push(mouse("move", "none"), 1);
        assert_eq!(eased(&mut queue), [""; 0]);
        // The button that came up has had its turn.
        let turns: Vec<_> = (0..5).filter_map(|_| queue.pop()).collect();
        assert_eq!(turns[2], (None, 1));
        let mut passed = named(vec![key("up", "Alt"), mouse("move", "none")]);
        passed.insert(0, up("right"));
        assert_eq!(eased(&mut queue), passed);
        assert_eq!(left(queue), [key("up", "Alt"), mouse("move", "none")]);
    }

    #[test]
    fn keeps_the_text_in_front_of_the_first_press_when_the_viewer_lets_go() {
        let mut queue = waiting(vec![
            text("for the first window"),
            cap(1),
            // A pointer on the move picks no other window.
            mouse("move", "none"),
            text("for it too"),
            // Let go of by now, and not to move the pointer once its turn comes.
            key("up", "Shift"),
            mouse("up", "left"),
            mouse("down", "left"),
            mouse("up", "left"),
            // Meant for the window that click was on.
            text("for the second"),
            cap(2),
        ]);
        assert_eq!(queue.let_go(), 6);
        // Letting go again finds nothing more to drop, and nothing to go over again.
        assert_eq!(queue.let_go(), 0);
        assert_eq!((queue.kept, queue.eased, queue.moves), (4, 4, 0));
        queue.push(text("later"), 1);
        assert_eq!(
            left(queue),
            [
                text("for the first window"),
                // Where it was: the viewer is not kept waiting for its size by the text.
                cap(1),
                text("for it too"),
                cap(2),
                text("later"),
            ],
        );
    }

    #[test]
    fn keeps_only_the_last_frame_cap_of_a_viewer_that_stopped_watching() {
        let mut queue = waiting(vec![text("unseen"), cap(1), key("down", "a"), cap(2)]);
        assert_eq!(queue.drop_all(), 3);
        assert_eq!(left(queue), [cap(2)]);
    }
}
