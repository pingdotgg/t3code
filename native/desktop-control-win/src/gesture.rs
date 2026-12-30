//! Two gestures of the Control key alone, as on the Mac (native/desktop-control/ControlKeyGesture.swift):
//! a quick double press, and a tap followed by a press held for a second, which is push-to-talk. Any
//! other key, button or scroll meanwhile means Control is being used for something else.

use std::time::{Duration, Instant};

const QUICK: Duration = Duration::from_millis(450);
const HOLD_AFTER: Duration = Duration::from_secs(1);
const CHECK_EVERY: Duration = Duration::from_millis(100);
/// Longer than a held key takes to repeat, which puts it down again after the agent's own Control.
const UP_FOR: Duration = Duration::from_millis(600);

pub enum Input {
    /// `alone`: no other modifier is down.
    Down { alone: bool },
    Up { alone: bool },
    Other,
}

enum Phase {
    Idle,
    First(Instant),
    Tapped(Instant),
    Second(Instant),
    Holding,
}

pub struct Gesture {
    phase: Phase,
    held: bool,
    /// Since when Windows says the key is up, though nobody saw it go.
    up_since: Option<Instant>,
}

impl Gesture {
    pub const fn new() -> Self {
        Self {
            phase: Phase::Idle,
            held: false,
            up_since: None,
        }
    }

    pub fn saw(&mut self, input: Input, now: Instant) -> Option<&'static str> {
        if !matches!(input, Input::Other) {
            self.up_since = None;
        }
        match input {
            // A key held down repeats its key-down.
            Input::Down { .. } if self.held => None,
            Input::Down { alone } => {
                self.held = true;
                if alone {
                    self.down(now)
                } else {
                    self.interrupted()
                }
            }
            Input::Up { alone } => {
                self.held = false;
                if alone {
                    self.up(now)
                } else {
                    self.interrupted()
                }
            }
            Input::Other => self.interrupted(),
        }
    }

    fn down(&mut self, now: Instant) -> Option<&'static str> {
        if let Phase::Tapped(released) = self.phase {
            if now.duration_since(released) < QUICK {
                self.phase = Phase::Second(now);
                return Some("pressed");
            }
        }
        self.phase = Phase::First(now);
        None
    }

    fn up(&mut self, now: Instant) -> Option<&'static str> {
        let quick = |pressed: Instant| now.duration_since(pressed) < QUICK;
        match std::mem::replace(&mut self.phase, Phase::Idle) {
            Phase::First(pressed) => {
                if quick(pressed) {
                    self.phase = Phase::Tapped(now);
                }
                None
            }
            Phase::Second(pressed) if quick(pressed) => Some("double-press"),
            Phase::Second(_) => Some("abandoned"),
            Phase::Holding => Some("hold-ended"),
            Phase::Idle | Phase::Tapped(_) => None,
        }
    }

    fn interrupted(&mut self) -> Option<&'static str> {
        match std::mem::replace(&mut self.phase, Phase::Idle) {
            Phase::Second(_) => Some("abandoned"),
            Phase::Holding => Some("hold-ended"),
            _ => None,
        }
    }

    /// How long until the press is a hold, when nothing else happens.
    fn holds_in(&self, now: Instant) -> Option<Duration> {
        match self.phase {
            Phase::Second(pressed) => {
                Some(HOLD_AFTER.saturating_sub(now.saturating_duration_since(pressed)))
            }
            _ => None,
        }
    }

    /// How long until `tick` has something to look at.
    pub fn next_tick(&self, now: Instant) -> Option<Duration> {
        let check = self.held.then_some(CHECK_EVERY);
        self.holds_in(now).into_iter().chain(check).min()
    }

    /// `down`: what Windows says of the key. A window with more rights can keep its release from the
    /// hooks.
    pub fn tick(&mut self, now: Instant, down: bool) -> Option<&'static str> {
        if !self.held || down {
            self.up_since = None;
        } else if now.duration_since(*self.up_since.get_or_insert(now)) >= UP_FOR {
            self.held = false;
            self.up_since = None;
            return self.interrupted();
        }
        if self.holds_in(now) != Some(Duration::ZERO) {
            return None;
        }
        self.phase = Phase::Holding;
        Some("hold")
    }
}
