//! The Linux host: one X11 screen, captured with `GetImage` and driven through XTEST.
//!
//! DAMAGE says which part of the screen changed, so an idle screen costs one small round trip
//! per frame interval and a busy one fetches only what changed. Wayland sessions have no
//! equivalent a plain client may use, and are refused.

mod keymap;
mod pixels;

use std::collections::HashMap;
use std::time::{Duration, Instant};

use x11rb::connection::{Connection, RequestConnection};
use x11rb::errors::{ConnectionError, ReplyError};
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xkb::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{self, ConnectionExt as _};
use x11rb::protocol::xtest::{self, ConnectionExt as _};
use x11rb::protocol::{Event, xproto::Window};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

use crate::frame::BYTES_PER_PIXEL;
use crate::input::{Backend, Button, WheelNotches};
use crate::keys;
use crate::session::{Desktop, Failure};
use keymap::{Keyboard, State};
use pixels::{Cursor, PixelFormat, Rect, Underlay};

/// X keycodes on Linux servers are evdev codes plus this.
const EVDEV_OFFSET: u8 = 8;
/// How long a borrowed keycode rests after typing a character before it is given another.
/// Programs look a keycode up when they get to its event, and X tells no client when another
/// has, so this is how far behind a busy one may be. Only text with more unusual characters
/// than there are spare keycodes ever waits.
const RECYCLE_REST: Duration = Duration::from_millis(250);
/// How often a capture tries to read a screen that refuses, as one does that shrank under
/// the request.
const FETCH_TRIES: usize = 3;

pub struct X11 {
    connection: RustConnection,
    root: Window,
    format: PixelFormat,
    width: u16,
    height: u16,
    /// The screen as BGRX, with the cursor drawn in between captures.
    screen: Vec<u8>,
    /// What DAMAGE reported since the last capture. Without DAMAGE every capture is whole.
    dirty: Option<Rect>,
    damage: Option<damage::Damage>,
    resized: bool,
    has_xfixes: bool,
    has_xkb: bool,
    cursor: Option<Cursor>,
    cursor_stale: bool,
    pointer: Option<(i16, i16)>,
    underlay: Option<Underlay>,
    keyboard: Keyboard,
    keyboard_stale: bool,
    /// Keycodes that are modifiers, the only keys held down on the server.
    modifiers: Vec<u8>,
    /// When each borrowed keycode last typed something.
    spare_typed: HashMap<u8, Instant>,
    /// The server's pointer mapping: the logical button of each physical one, from the first.
    buttons: Vec<u8>,
    buttons_stale: bool,
    /// Logical buttons that are down, each with the physical one that was pressed for it.
    buttons_down: Vec<(u8, u8)>,
    wheel: (WheelNotches, WheelNotches),
    /// The first connection error, reported by the next `pump` or `capture`.
    lost: Option<String>,
}

fn lost(error: impl std::fmt::Display) -> Failure {
    Failure::Lost(format!("The X11 display was lost: {error}"))
}

fn has_extension(connection: &RustConnection, name: &'static str) -> Result<bool, Failure> {
    Ok(connection
        .extension_information(name)
        .map_err(lost)?
        .is_some())
}

pub fn open() -> Result<impl Desktop, Failure> {
    let unavailable = |reason: String| Failure::Unavailable(reason);
    let (connection, screen_index) = RustConnection::connect(None).map_err(|error| {
        unavailable(format!(
            "Remote desktop needs an X11 session, and none could be reached: {error}"
        ))
    })?;
    // Xwayland shows X clients an empty screen and only reaches other X clients.
    if has_extension(&connection, "XWAYLAND")? {
        return Err(unavailable(
            "Remote desktop needs an X11 session; this is a Wayland session.".into(),
        ));
    }
    if !has_extension(&connection, xtest::X11_EXTENSION_NAME)? {
        return Err(unavailable(
            "This X server has no XTEST extension, so input cannot be sent to it.".into(),
        ));
    }
    let setup = connection.setup();
    let screen = &setup.roots[screen_index];
    let root = screen.root;
    let format = setup
        .pixmap_formats
        .iter()
        .find(|format| format.depth == screen.root_depth)
        .zip(
            screen
                .allowed_depths
                .iter()
                .flat_map(|depth| &depth.visuals)
                .find(|visual| visual.visual_id == screen.root_visual),
        )
        .and_then(|(format, visual)| {
            PixelFormat::new(
                format.bits_per_pixel,
                format.scanline_pad,
                setup.image_byte_order == xproto::ImageOrder::MSB_FIRST,
                (visual.red_mask, visual.green_mask, visual.blue_mask),
            )
        })
        .ok_or_else(|| {
            unavailable(format!(
                "This X screen's {}-bit pixel layout is not supported.",
                screen.root_depth
            ))
        })?;
    let (width, height) = (screen.width_in_pixels, screen.height_in_pixels);
    let (first_keycode, last_keycode) = (setup.min_keycode, setup.max_keycode);

    // Each extension is told the version this client speaks before its first real request.
    let has_xfixes = has_extension(&connection, xfixes::X11_EXTENSION_NAME)?
        && connection
            .xfixes_query_version(4, 0)
            .map_err(lost)?
            .reply()
            .is_ok();
    let has_damage = has_xfixes
        && has_extension(&connection, damage::X11_EXTENSION_NAME)?
        && connection
            .damage_query_version(1, 1)
            .map_err(lost)?
            .reply()
            .is_ok();
    let has_xkb = has_extension(&connection, xkb::X11_EXTENSION_NAME)?
        && connection
            .xkb_use_extension(1, 0)
            .map_err(lost)?
            .reply()
            .is_ok_and(|reply| reply.supported);

    let damage = if has_damage {
        let damage = connection.generate_id().map_err(lost)?;
        connection
            .damage_create(damage, root, damage::ReportLevel::BOUNDING_BOX)
            .map_err(lost)?;
        Some(damage)
    } else {
        None
    };
    if has_xfixes {
        connection
            .xfixes_select_cursor_input(root, xfixes::CursorNotifyMask::DISPLAY_CURSOR)
            .map_err(lost)?;
    }
    // Screen size changes arrive as the root window being reconfigured.
    connection
        .change_window_attributes(
            root,
            &xproto::ChangeWindowAttributesAux::new()
                .event_mask(xproto::EventMask::STRUCTURE_NOTIFY),
        )
        .map_err(lost)?;

    let mut x11 = X11 {
        connection,
        root,
        format,
        width: 0,
        height: 0,
        screen: Vec::new(),
        dirty: None,
        damage,
        resized: false,
        has_xfixes,
        has_xkb,
        cursor: None,
        cursor_stale: true,
        pointer: None,
        underlay: None,
        keyboard: Keyboard::new(first_keycode, 1, Vec::new()),
        keyboard_stale: true,
        modifiers: Vec::new(),
        spare_typed: HashMap::new(),
        buttons: Vec::new(),
        buttons_stale: true,
        buttons_down: Vec::new(),
        wheel: Default::default(),
        lost: None,
    };
    x11.resize(width, height);
    x11.load_keyboard(first_keycode, last_keycode)?;
    x11.load_buttons()?;
    Ok(x11)
}

impl X11 {
    fn whole(&self) -> Rect {
        Rect {
            x: 0,
            y: 0,
            width: usize::from(self.width),
            height: usize::from(self.height),
        }
    }

    fn resize(&mut self, width: u16, height: u16) {
        self.width = width;
        self.height = height;
        self.screen = vec![0; usize::from(width) * usize::from(height) * BYTES_PER_PIXEL];
        self.underlay = None;
        self.dirty = Some(self.whole());
        self.resized = true;
    }

    fn load_keyboard(&mut self, first_keycode: u8, last_keycode: u8) -> Result<(), Failure> {
        let mapping = self
            .connection
            .get_keyboard_mapping(first_keycode, last_keycode - first_keycode + 1)
            .map_err(lost)?
            .reply()
            .map_err(lost)?;
        self.keyboard
            .reload(first_keycode, mapping.keysyms_per_keycode, mapping.keysyms);
        self.modifiers = self
            .connection
            .get_modifier_mapping()
            .map_err(lost)?
            .reply()
            .map_err(lost)?
            .keycodes;
        self.keyboard_stale = false;
        Ok(())
    }

    fn load_buttons(&mut self) -> Result<(), Failure> {
        self.buttons = self
            .connection
            .get_pointer_mapping()
            .map_err(lost)?
            .reply()
            .map_err(lost)?
            .map;
        self.buttons_stale = false;
        Ok(())
    }

    /// Presses or releases the button the host takes for logical `button`. XTEST works the
    /// physical buttons, which a left-handed pointer mapping has swapped.
    fn fake_button(&mut self, button: u8, pressed: bool) {
        let down = self
            .buttons_down
            .iter()
            .position(|(logical, _)| *logical == button);
        let physical = match down.map(|index| self.buttons_down.remove(index).1) {
            // The one that went down, whatever the mapping has become since: another would
            // leave it down for good.
            Some(physical) if !pressed => physical,
            _ => self
                .buttons
                .iter()
                .position(|logical| *logical == button)
                .map_or(button, |index| index as u8 + 1),
        };
        if pressed {
            self.buttons_down.push((button, physical));
        }
        let kind = if pressed {
            xproto::BUTTON_PRESS_EVENT
        } else {
            xproto::BUTTON_RELEASE_EVENT
        };
        self.fake_input(kind, physical, 0, 0);
    }

    /// Takes in what the server has reported since the last look.
    fn read_events(&mut self) -> Result<(), ConnectionError> {
        while let Some(event) = self.connection.poll_for_event()? {
            match event {
                Event::DamageNotify(event) => {
                    let area = Rect {
                        x: usize::try_from(event.area.x).unwrap_or(0),
                        y: usize::try_from(event.area.y).unwrap_or(0),
                        width: usize::from(event.area.width),
                        height: usize::from(event.area.height),
                    };
                    self.dirty = Some(self.dirty.map_or(area, |dirty| dirty.union(area)));
                }
                Event::XfixesCursorNotify(_) => self.cursor_stale = true,
                Event::ConfigureNotify(event)
                    if event.window == self.root
                        && (event.width, event.height) != (self.width, self.height) =>
                {
                    self.resize(event.width, event.height);
                }
                Event::MappingNotify(event) if event.request == xproto::Mapping::POINTER => {
                    self.buttons_stale = true;
                }
                Event::MappingNotify(_) => self.keyboard_stale = true,
                // A refused request, such as a keycode the server does not have, changes nothing.
                _ => {}
            }
        }
        Ok(())
    }

    fn fake_key(&mut self, keycode: u8, pressed: bool) {
        let kind = if pressed {
            xproto::KEY_PRESS_EVENT
        } else {
            xproto::KEY_RELEASE_EVENT
        };
        self.fake_input(kind, keycode, 0, 0);
    }

    /// Notes how sending a request without a reply went, keeping the first connection error
    /// for `pump`. What the server makes of the request comes back as an event, if at all.
    fn sent(&mut self, result: Result<(), ConnectionError>) {
        if let Err(error) = result {
            self.lost.get_or_insert_with(|| error.to_string());
        }
    }

    fn fake_input(&mut self, kind: u8, detail: u8, x: i16, y: i16) {
        // Time 0 is "now"; the root window picks the screen for pointer motion.
        let result = self
            .connection
            .xtest_fake_input(kind, detail, 0, self.root, x, y, 0)
            .map(drop);
        self.sent(result);
    }

    fn tap(&mut self, keycode: u8) {
        self.fake_key(keycode, true);
        self.fake_key(keycode, false);
    }

    /// Shift, Caps Lock and the active layout as the server has them, which is also what any
    /// keyboard attached to the host has done to them.
    fn state(&mut self) -> State {
        if self.has_xkb {
            let reply = self
                .connection
                .xkb_get_state(xkb::ID::USE_CORE_KBD.into())
                .ok()
                .and_then(|cookie| cookie.reply().ok());
            if let Some(reply) = reply {
                return State {
                    shift: reply.mods.contains(xproto::ModMask::SHIFT),
                    caps_lock: reply.mods.contains(xproto::ModMask::LOCK),
                    group: u8::from(reply.group),
                };
            }
        }
        let mask = self
            .connection
            .query_pointer(self.root)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .map_or(xproto::KeyButMask::default(), |reply| reply.mask);
        State {
            shift: mask.contains(xproto::KeyButMask::SHIFT),
            caps_lock: mask.contains(xproto::KeyButMask::LOCK),
            group: 0,
        }
    }

    /// The physical key a DOM `code` names, when the server numbers its keys the evdev way.
    fn physical_key(&self, code: &str) -> Option<u8> {
        keys::evdev_code(code)?.checked_add(EVDEV_OFFSET)
    }

    /// The layout's key for `keysym` with Shift added, and the Shift key to add it with.
    fn shifted_key(&self, keysym: u32, state: State) -> Option<(u8, u8)> {
        let shifted = State {
            shift: true,
            ..state
        };
        let shift = self.keyboard.key_carrying(keymap::SHIFT_LEFT)?;
        Some((shift, self.keyboard.key_typing(keysym, shifted)?))
    }

    /// Types `keysym`, unless it needs a borrowed keycode that has yet to rest and this call
    /// may not wait for it (`may_rest`). False when it was left untyped.
    fn type_keysym(&mut self, keysym: u32, state: State, may_rest: bool) -> bool {
        if let Some(keycode) = self.keyboard.key_typing(keysym, state) {
            self.tap(keycode);
        } else if let Some((shift, keycode)) =
            self.shifted_key(keysym, state).filter(|_| !state.shift)
        {
            self.fake_key(shift, true);
            self.tap(keycode);
            self.fake_key(shift, false);
        } else {
            let typed = self
                .keyboard
                .recycled_for(keysym)
                .and_then(|keycode| self.spare_typed.get(&keycode).copied());
            if let Some(typed) = typed {
                // What the keycode typed before has to be on its way for the rest to count.
                let _ = self.connection.flush();
                let rest = RECYCLE_REST.saturating_sub(typed.elapsed());
                if !rest.is_zero() {
                    if !may_rest {
                        return false;
                    }
                    std::thread::sleep(rest);
                }
            }
            let Some(spare) = self.keyboard.spare(keysym) else {
                // No keycode to borrow: the character cannot be typed here.
                return true;
            };
            if spare.remap {
                // Both levels, so the character comes out whatever Shift is doing.
                let result = self
                    .connection
                    .change_keyboard_mapping(1, spare.keycode, 2, &[keysym, keysym])
                    .map(drop);
                self.sent(result);
            }
            self.tap(spare.keycode);
            self.spare_typed.insert(spare.keycode, Instant::now());
        }
        true
    }

    /// Switches the server's Caps Lock without a key press.
    fn lock_caps(&mut self, locked: bool) {
        let lock = xproto::ModMask::LOCK;
        let result = self
            .connection
            .xkb_latch_lock_state(
                xkb::ID::USE_CORE_KBD.into(),
                lock,
                if locked {
                    lock
                } else {
                    xproto::ModMask::default()
                },
                false,
                xkb::Group::M1,
                xproto::ModMask::default(),
                false,
                0,
            )
            .map(drop);
        self.sent(result);
    }

    /// Fetches `rect` of the root window into the screen buffer. True if it changed.
    fn fetch(&mut self, rect: Rect) -> Result<bool, Failure> {
        let reply = self
            .connection
            .get_image(
                xproto::ImageFormat::Z_PIXMAP,
                self.root,
                rect.x as i16,
                rect.y as i16,
                rect.width as u16,
                rect.height as u16,
                !0,
            )
            .map_err(lost)?
            .reply();
        match reply {
            Ok(image) => {
                let width = usize::from(self.width);
                Ok(
                    pixels::blit(&self.format, &image.data, rect, &mut self.screen, width)
                        .unwrap_or(false),
                )
            }
            Err(ReplyError::ConnectionError(error)) => Err(lost(error)),
            // The screen shrank under the request. Its real size decides what to fetch next.
            Err(ReplyError::X11Error(_)) => {
                let geometry = self
                    .connection
                    .get_geometry(self.root)
                    .map_err(lost)?
                    .reply()
                    .map_err(lost)?;
                self.resize(geometry.width, geometry.height);
                Ok(false)
            }
        }
    }

    /// Follows the pointer and its shape. True if either changed.
    fn track_pointer(&mut self) -> Result<bool, Failure> {
        let reply = self
            .connection
            .query_pointer(self.root)
            .map_err(lost)?
            .reply()
            .map_err(lost)?;
        let pointer = reply.same_screen.then_some((reply.root_x, reply.root_y));
        let mut changed = pointer != self.pointer;
        self.pointer = pointer;
        if self.cursor_stale && self.has_xfixes {
            self.cursor_stale = false;
            let image = self
                .connection
                .xfixes_get_cursor_image()
                .map_err(lost)?
                .reply();
            // A server without a cursor to report just has none drawn.
            self.cursor = image.ok().map(|image| Cursor {
                width: usize::from(image.width),
                height: usize::from(image.height),
                hot_x: i32::from(image.xhot),
                hot_y: i32::from(image.yhot),
                pixels: image.cursor_image,
            });
            changed = true;
        }
        Ok(changed)
    }
}

impl Backend for X11 {
    type Key = u8;

    fn pointer(&mut self, x: i32, y: i32) {
        let coordinate = |value: i32| value.min(i32::from(i16::MAX)) as i16;
        self.fake_input(xproto::MOTION_NOTIFY_EVENT, 0, coordinate(x), coordinate(y));
    }

    fn button(&mut self, button: Button, pressed: bool, _click_count: u32) {
        let detail = match button {
            Button::Left => 1,
            Button::Middle => 2,
            Button::Right => 3,
        };
        if pressed {
            // A host that swapped its buttons since the last look has said so by now. A
            // connection that failed here is reported by the next `pump`.
            let result = self.read_events();
            self.sent(result);
            if self.buttons_stale {
                let _ = self.load_buttons();
            }
        }
        self.fake_button(detail, pressed);
    }

    fn wheel(&mut self, delta_x: f64, delta_y: f64) {
        // X wheels are buttons: 4 up, 5 down, 6 left, 7 right, one click per notch.
        let notches = [
            (self.wheel.1.take(delta_y), 4, 5),
            (self.wheel.0.take(delta_x), 6, 7),
        ];
        for (notches, back, forward) in notches {
            let detail = if notches < 0 { back } else { forward };
            for _ in 0..notches.unsigned_abs() {
                self.fake_button(detail, true);
                self.fake_button(detail, false);
            }
        }
    }

    /// Only modifiers are held down on the server. It repeats any other held key by itself
    /// until the release arrives, which a slow link turns into overshoot and a dead one into a
    /// key that repeats for as long as the server takes to notice. Those keys are tapped
    /// instead, once per press and once per repeat of the viewer's own keyboard.
    fn key(&mut self, keycode: u8, pressed: bool) {
        if self.modifiers.contains(&keycode) {
            self.fake_key(keycode, pressed);
        } else if pressed {
            self.tap(keycode);
        }
    }

    fn key_repeat(&mut self, keycode: u8) {
        if !self.modifiers.contains(&keycode) {
            self.tap(keycode);
        }
    }

    fn char_key(&mut self, ch: char, _shift: bool) -> Option<u8> {
        let keysym = keymap::char_keysym(ch)?;
        let state = self.state();
        self.keyboard.key_typing(keysym, state)
    }

    fn shortcut_key(&mut self, ch: char, code: &str) -> Option<u8> {
        keymap::char_keysym(ch)
            .and_then(|keysym| self.keyboard.key_carrying(keysym))
            .or_else(|| self.physical_key(code))
    }

    fn named_key(&mut self, key: &str, code: &str) -> Option<u8> {
        keymap::named_keysym(key, code)
            .and_then(|keysym| self.keyboard.key_carrying(keysym))
            .or_else(|| self.physical_key(code))
            .or_else(|| self.physical_key(keys::code_for_key(key)?))
    }

    fn type_text(&mut self, text: &str) -> usize {
        let mut state = self.state();
        // Caps Lock capitalizes the letter of any key, a borrowed keycode's too, so no key
        // could type a small one. It is off for as long as the text takes.
        let caps_lock = self.has_xkb && state.caps_lock;
        if caps_lock {
            self.lock_caps(false);
            state.caps_lock = false;
        }
        // A borrowed keycode's rest is only waited out for the first character, so one call
        // is never much longer than a rest and the session can end between two.
        let mut typed = 0;
        for ch in text.chars() {
            let done = keymap::text_keysym(ch)
                .is_none_or(|keysym| self.type_keysym(keysym, state, typed == 0));
            if !done {
                break;
            }
            typed += 1;
        }
        if caps_lock {
            self.lock_caps(true);
        }
        typed
    }
}

impl Desktop for X11 {
    fn size(&self) -> (u16, u16) {
        (self.width, self.height)
    }

    fn pump(&mut self) -> Result<(), Failure> {
        if let Some(error) = self.lost.take() {
            return Err(lost(error));
        }
        self.connection.flush().map_err(lost)?;
        self.read_events().map_err(lost)?;
        if self.keyboard_stale {
            let setup = self.connection.setup();
            let (first_keycode, last_keycode) = (setup.min_keycode, setup.max_keycode);
            self.load_keyboard(first_keycode, last_keycode)?;
        }
        if self.buttons_stale {
            self.load_buttons()?;
        }
        Ok(())
    }

    fn capture(&mut self) -> Result<bool, Failure> {
        if let Some(underlay) = self.underlay.take() {
            pixels::restore(&mut self.screen, usize::from(self.width), &underlay);
        }
        let mut changed = false;
        for tries_left in (0..FETCH_TRIES).rev() {
            let dirty = match (self.dirty.take(), self.damage) {
                (Some(dirty), Some(damage)) => {
                    // Emptied before the fetch, so a change during it is reported again.
                    let result = self
                        .connection
                        .damage_subtract(damage, x11rb::NONE, x11rb::NONE)
                        .map(drop);
                    self.sent(result);
                    Some(dirty)
                }
                (None, Some(_)) => None,
                (_, None) => Some(self.whole()),
            };
            let (width, height) = (usize::from(self.width), usize::from(self.height));
            if let Some(rect) = dirty.and_then(|rect| rect.clip(width, height)) {
                changed |= self.fetch(rect)?;
            }
            // A refused fetch, as when the screen shrank under it, leaves no picture. The
            // session may send whatever this returns with, so the screen is read again first.
            if self.dirty.is_none() {
                break;
            }
            if tries_left == 0 {
                return Err(Failure::Lost("The X11 screen could not be read.".into()));
            }
        }
        changed |= std::mem::take(&mut self.resized);
        changed |= self.track_pointer()?;
        if let (Some(cursor), Some((x, y))) = (&self.cursor, self.pointer) {
            self.underlay = pixels::draw_cursor(
                &mut self.screen,
                usize::from(self.width),
                usize::from(self.height),
                cursor,
                i32::from(x),
                i32::from(y),
            );
        }
        Ok(changed)
    }

    fn pixels(&self) -> &[u8] {
        &self.screen
    }

    fn close(&mut self) {
        // Only keycodes the server still shows as borrowed are cleared: a layout the host
        // switched to since is not this helper's to touch.
        let setup = self.connection.setup();
        let (first_keycode, last_keycode) = (setup.min_keycode, setup.max_keycode);
        let _ = self.load_keyboard(first_keycode, last_keycode);
        for keycode in self.keyboard.take_spares() {
            let result = self
                .connection
                .change_keyboard_mapping(1, keycode, 1, &[keymap::NO_SYMBOL])
                .map(drop);
            self.sent(result);
        }
        // The server drops what a client sent just before hanging up, a key release included,
        // unless it has answered something sent after it.
        let _ = self.connection.sync();
    }
}
