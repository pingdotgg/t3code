//! macOS 12.3 and later: the main display through ScreenCaptureKit, input as Quartz events.
//!
//! Both need the user's consent, which macOS records against the app that started the server
//! (T3 Code, or the terminal `t3` runs in) rather than this helper. `open` only asks macOS
//! whether consent was given, and nothing here uses either API without it or requests it:
//! both would put up a prompt nobody connecting from elsewhere could see.

use std::ffi::{c_ulong, c_void};
use std::ptr::{self, NonNull};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use std::{slice, thread};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AllocAnyThread, DefinedClass, MainThreadMarker, define_class, msg_send};
use objc2_core_foundation::{
    CFData, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect,
};
use objc2_core_graphics::{
    CGDirectDisplayID, CGDisplayBounds, CGDisplayCopyDisplayMode, CGDisplayMode, CGEvent,
    CGEventField, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation,
    CGEventType, CGKeyCode, CGMainDisplayID, CGMouseButton, CGPreflightPostEventAccess,
    CGPreflightScreenCaptureAccess, CGScrollEventUnit, CGSessionCopyCurrentDictionary,
    kCGColorSpaceSRGB,
};
use objc2_core_media::{CMSampleBuffer, CMTime};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow,
    CVPixelBufferGetHeight, CVPixelBufferGetPixelFormatType, CVPixelBufferGetWidth,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
    kCVPixelFormatType_32BGRA, kCVReturnSuccess,
};
use objc2_foundation::{NSArray, NSError};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCFrameStatus, SCShareableContent, SCStream, SCStreamConfiguration,
    SCStreamDelegate, SCStreamFrameInfoStatus, SCStreamOutput, SCStreamOutputType,
};

use crate::frame::BYTES_PER_PIXEL;
use crate::input::{Backend, Button, WHEEL_NOTCH_PX};
use crate::keys;
use crate::session::{Desktop, Failure};

/// How long starting a stream may take, first picture included. Meanwhile the session can
/// neither release held keys nor notice the server hanging up, and the server kills a helper
/// about two seconds after it does. A start takes a fraction of this unless macOS is waiting
/// for someone at this Mac to answer a prompt.
const START_TIMEOUT: Duration = Duration::from_millis(1500);
/// A little faster than the session captures, so a capture rarely finds no new frame.
const FRAMES_PER_SECOND: i32 = 30;
/// The fewest buffers a stream works with. One at a time waits in `State::picture`.
const QUEUE_DEPTH: isize = 3;
/// `SCStreamErrorUserDeclined`: consent was withdrawn, or never given for this kind of capture.
const USER_DECLINED: isize = -3801;

/// The most one wheel command scrolls, so one absurd delta is not a long burst.
const MAX_WHEEL_PX: f64 = 20.0 * WHEEL_NOTCH_PX;
/// UTF-16 units one keyboard event carries; Quartz drops what is beyond them.
const MAX_TEXT_UNITS: usize = 20;
/// A breath between typed chunks, so a long paste does not overrun the receiving application.
const TEXT_PAUSE: Duration = Duration::from_millis(1);

const RETURN: CGKeyCode = 0x24;
const TAB: CGKeyCode = 0x30;
/// Virtual keys are numbered below this.
const KEY_CODES: CGKeyCode = 128;
/// `UCKeyTranslate` modifier bits: the classic event modifiers shifted down a byte.
const LAYOUT_SHIFT: u32 = 0x02;
const LAYOUT_CAPS_LOCK: u32 = 0x04;

/// A display found on a ScreenCaptureKit queue, on its way to the main thread.
struct Listed(Retained<SCDisplay>);

// SAFETY: an `SCDisplay` is an immutable description, and only the main thread uses this one.
unsafe impl Send for Listed {}

/// What a sample says the screen shows.
enum Picture {
    Frame(CFRetained<CVPixelBuffer>),
    /// The display is blank: asleep, or switched off.
    Blank,
}

// SAFETY: ScreenCaptureKit is done writing a pixel buffer before it hands the buffer over,
// CoreVideo lets any thread read one, and each has one owner at a time.
unsafe impl Send for Picture {}

/// What a stream's queue leaves for the main thread.
#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    /// Signalled when `state` gains a picture or an end.
    changed: Condvar,
}

#[derive(Default)]
struct State {
    /// The newest picture no capture has taken yet.
    picture: Option<Picture>,
    /// Why the stream ended, once it has.
    ended: Option<Failure>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What ScreenCaptureKit attached to a sample about its frame.
fn frame_status(sample: &CMSampleBuffer) -> Option<SCFrameStatus> {
    // SAFETY: the array is the sample's own and outlives this function's use of it.
    let attachments = unsafe { sample.sample_attachments_array(false) }?;
    // SAFETY: a sample's attachments are dictionaries keyed by strings, and
    // `SCStreamFrameInfo` keys are `NSString`s, which are `CFString`s under another name.
    let (attachments, key) = unsafe {
        (
            attachments.cast_unchecked::<CFDictionary<CFString, CFType>>(),
            &*ptr::from_ref(SCStreamFrameInfoStatus).cast::<CFString>(),
        )
    };
    let status = attachments.get(0)?.get(key)?;
    Some(SCFrameStatus(
        status.downcast_ref::<CFNumber>()?.as_isize()?,
    ))
}

define_class!(
    // SAFETY: `NSObject` has no subclassing requirements and `Sink` has no `Drop`.
    #[unsafe(super(NSObject))]
    #[name = "T3DesktopRemoteSink"]
    #[ivars = Arc<Shared>]
    struct Sink;

    unsafe impl NSObjectProtocol for Sink {}

    unsafe impl SCStreamOutput for Sink {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn output(&self, _stream: &SCStream, sample: &CMSampleBuffer, kind: SCStreamOutputType) {
            if kind != SCStreamOutputType::Screen {
                return;
            }
            let status = frame_status(sample);
            let shared = self.ivars();
            let mut state = locked(&shared.state);
            match status {
                Some(SCFrameStatus::Complete | SCFrameStatus::Started) => {
                    // SAFETY: `sample` is a valid sample buffer for the length of this call.
                    let Some(frame) = (unsafe { sample.image_buffer() }) else {
                        return;
                    };
                    state.picture = Some(Picture::Frame(frame));
                }
                Some(SCFrameStatus::Blank) => state.picture = Some(Picture::Blank),
                // No frame follows either of these, and the last one must not pass for the
                // screen while the viewer goes on steering it.
                Some(SCFrameStatus::Suspended | SCFrameStatus::Stopped) => {
                    state.ended.get_or_insert_with(|| {
                        Failure::Lost("macOS stopped the screen capture".into())
                    });
                }
                // Idle: the screen did not change.
                _ => return,
            }
            shared.changed.notify_one();
        }
    }

    unsafe impl SCStreamDelegate for Sink {
        #[unsafe(method(stream:didStopWithError:))]
        fn stopped(&self, _stream: &SCStream, error: &NSError) {
            let shared = self.ivars();
            locked(&shared.state).ended = Some(capture_failure(error));
            shared.changed.notify_one();
        }
    }
);

impl Sink {
    fn new(shared: Arc<Shared>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(shared);
        // SAFETY: `NSObject`'s `init` takes no arguments and returns the object.
        unsafe { msg_send![super(this), init] }
    }
}

/// The main display: where it sits among the displays in points, and its size in backing px.
#[derive(Clone, Copy, PartialEq)]
struct Display {
    id: CGDirectDisplayID,
    bounds: CGRect,
    size: (u16, u16),
}

impl Display {
    fn main() -> Option<Self> {
        let id = CGMainDisplayID();
        let bounds = CGDisplayBounds(id);
        let mode = CGDisplayCopyDisplayMode(id)?;
        // A Retina mode has more px than points. The picture is taken in px.
        let scale = CGDisplayMode::pixel_width(Some(&mode)) as f64
            / CGDisplayMode::width(Some(&mode)) as f64;
        let px = |points: f64| {
            let px = (points * scale).round();
            (1.0..=f64::from(u16::MAX))
                .contains(&px)
                .then_some(px as u16)
        };
        Some(Self {
            id,
            bounds,
            size: (px(bounds.size.width)?, px(bounds.size.height)?),
        })
    }
}

fn capture_failure(error: &NSError) -> Failure {
    let message = format!("screen capture failed: {}", error.localizedDescription());
    if error.code() == USER_DECLINED {
        Failure::ScreenRecordingDenied(message)
    } else {
        Failure::Lost(message)
    }
}

/// `START_TIMEOUT` ran out at `stage`. Why is not knowable from here: a prompt macOS is
/// showing at this Mac is the usual reason, and the server says so without claiming it.
fn not_started(stage: &str) -> Failure {
    Failure::CaptureNotStarted(format!("screen capture did not start in time: {stage}"))
}

/// A running capture of one display, with the pointer drawn and without audio.
struct Stream {
    stream: Retained<SCStream>,
    /// The stream's delegate and output, which it does not promise to keep alive.
    _sink: Retained<Sink>,
    /// Its own, so what a stopped stream still reports does not reach the next one.
    shared: Arc<Shared>,
}

impl Stream {
    /// Returns once the first picture waits in `shared`, so no capture finds a stream that
    /// has shown nothing yet.
    fn start(display: &Display) -> Result<Self, Failure> {
        let deadline = Instant::now() + START_TIMEOUT;
        let (sender, receiver) = mpsc::channel();
        let id = display.id;
        let listed = RcBlock::new(
            move |content: *mut SCShareableContent, error: *mut NSError| {
                // SAFETY: ScreenCaptureKit passes each as a valid object or null.
                let (content, error) = unsafe { (content.as_ref(), error.as_ref()) };
                let answer = match (content, error) {
                    (Some(content), _) => {
                        // SAFETY: plain property reads of objects this handler was just given.
                        let mut displays = unsafe { content.displays() }.to_vec().into_iter();
                        displays
                            .find(|display| unsafe { display.displayID() } == id)
                            .map(Listed)
                            .ok_or_else(|| {
                                Failure::Lost("the main display cannot be captured".into())
                            })
                    }
                    (None, Some(error)) => Err(capture_failure(error)),
                    (None, None) => Err(Failure::Lost("screen capture failed".into())),
                };
                let _ = sender.send(answer);
            },
        );
        // SAFETY: the handler has the signature this method documents.
        unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&listed) };
        let Listed(listed) = receiver
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| not_started("ScreenCaptureKit did not list the displays"))??;

        let shared = Arc::new(Shared::default());
        let sink = Sink::new(shared.clone());
        // SAFETY: every argument is a live object of the class its parameter names, and the
        // configuration only sets properties ScreenCaptureKit has had since macOS 12.3. Audio
        // is off unless asked for, so its newer property is left alone.
        let stream = unsafe {
            let filter = SCContentFilter::initWithDisplay_excludingWindows(
                SCContentFilter::alloc(),
                &listed,
                &NSArray::new(),
            );
            let configuration = SCStreamConfiguration::new();
            configuration.setWidth(usize::from(display.size.0));
            configuration.setHeight(usize::from(display.size.1));
            configuration.setPixelFormat(kCVPixelFormatType_32BGRA);
            // JPEG viewers assume sRGB; a wide-gamut panel's own values would look washed out.
            configuration.setColorSpaceName(kCGColorSpaceSRGB);
            configuration.setShowsCursor(true);
            configuration.setMinimumFrameInterval(CMTime::new(1, FRAMES_PER_SECOND));
            configuration.setQueueDepth(QUEUE_DEPTH);
            let stream = SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &configuration,
                Some(ProtocolObject::from_ref(&*sink)),
            );
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(
                    ProtocolObject::from_ref(&*sink),
                    SCStreamOutputType::Screen,
                    Some(&DispatchQueue::new("t3-desktop-remote.frames", None)),
                )
                .map_err(|error| capture_failure(&error))?;
            stream
        };
        let started = Self {
            stream,
            _sink: sink,
            shared,
        };
        // From here the stream may be running, so every way out but the last stops it.
        started
            .first_picture(deadline)
            .inspect_err(|_| started.stop())?;
        Ok(started)
    }

    fn first_picture(&self, deadline: Instant) -> Result<(), Failure> {
        let left = || deadline.saturating_duration_since(Instant::now());
        let (sender, receiver) = mpsc::channel();
        let answered = RcBlock::new(move |error: *mut NSError| {
            // SAFETY: ScreenCaptureKit passes a valid error or null.
            let _ = sender.send(unsafe { error.as_ref() }.map(capture_failure));
        });
        // SAFETY: the handler has the signature this method documents.
        unsafe {
            self.stream
                .startCaptureWithCompletionHandler(Some(&answered))
        };
        let answer = receiver.recv_timeout(left());
        if let Some(failure) =
            answer.map_err(|_| not_started("ScreenCaptureKit did not confirm the start"))?
        {
            return Err(failure);
        }
        let (mut state, _) = self
            .shared
            .changed
            .wait_timeout_while(locked(&self.shared.state), left(), |state| {
                state.picture.is_none() && state.ended.is_none()
            })
            .unwrap_or_else(PoisonError::into_inner);
        match (state.ended.take(), &state.picture) {
            (Some(failure), _) => Err(failure),
            (None, Some(_)) => Ok(()),
            (None, None) => Err(not_started("no picture of the screen arrived")),
        }
    }

    /// Whether macOS ended the stream, which nothing else would show: an ended stream looks
    /// like a screen that stopped changing.
    fn check(&self) -> Result<(), Failure> {
        locked(&self.shared.state).ended.take().map_or(Ok(()), Err)
    }

    fn stop(&self) {
        // SAFETY: stopping a stream needs nothing of its caller, and no answer is waited for.
        unsafe { self.stream.stopCaptureWithCompletionHandler(None) };
    }
}

#[link(name = "Carbon", kind = "framework")]
#[allow(non_snake_case, non_upper_case_globals)]
unsafe extern "C" {
    static kTISPropertyUnicodeKeyLayoutData: &'static CFString;
    fn TISCopyCurrentKeyboardLayoutInputSource() -> Option<NonNull<CFType>>;
    fn TISGetInputSourceProperty(source: &CFType, key: &CFString) -> Option<NonNull<CFData>>;
    fn LMGetKbdType() -> u8;
    fn UCKeyTranslate(
        layout: *const c_void,
        key: u16,
        action: u16,
        modifiers: u32,
        keyboard: u32,
        options: u32,
        dead_key_state: *mut u32,
        capacity: c_ulong,
        length: *mut c_ulong,
        units: *mut u16,
    ) -> i32;
}

/// The keyboard layout this Mac types with right now.
struct Layout {
    /// Owns `data`.
    _source: CFRetained<CFType>,
    data: NonNull<CFData>,
    keyboard: u32,
}

impl Layout {
    /// None off the main thread, the only one the input source calls may run on.
    fn current() -> Option<Self> {
        MainThreadMarker::new()?;
        // SAFETY: on the main thread. The copied source is owned here, and the property is a
        // `CFData` the source keeps alive.
        unsafe {
            let source = CFRetained::from_raw(TISCopyCurrentKeyboardLayoutInputSource()?);
            let data = TISGetInputSourceProperty(&source, kTISPropertyUnicodeKeyLayoutData)?;
            Some(Self {
                _source: source,
                data,
                keyboard: u32::from(LMGetKbdType()),
            })
        }
    }

    /// The one character `key` types with `modifiers` held. A dead key types none.
    fn character(&self, key: CGKeyCode, modifiers: u32) -> Option<char> {
        let mut units = [0u16; 4];
        let (mut dead_key_state, mut length) = (0, 0);
        // SAFETY: `data` is the layout `_source` keeps alive, and the out pointers are locals
        // of the sizes passed.
        let status = unsafe {
            UCKeyTranslate(
                self.data.as_ref().byte_ptr().cast(),
                key,
                0,
                modifiers,
                self.keyboard,
                0,
                &mut dead_key_state,
                units.len() as c_ulong,
                &mut length,
                units.as_mut_ptr(),
            )
        };
        if status != 0 || dead_key_state != 0 {
            return None;
        }
        let mut characters = char::decode_utf16(units.into_iter().take(length as usize));
        match (characters.next(), characters.next()) {
            (Some(Ok(character)), None) => Some(character),
            _ => None,
        }
    }

    /// The lowest numbered key, so a digit is its main-row key rather than the keypad's.
    fn key(&self, character: char, modifiers: u32) -> Option<CGKeyCode> {
        (0..KEY_CODES).find(|key| self.character(*key, modifiers) == Some(character))
    }
}

/// The virtual key at the place of a DOM `code`. Caps Lock is absent: the viewer's shows in
/// the characters it sends, and a posted event would not switch this Mac's anyway.
fn virtual_key(code: &str) -> Option<CGKeyCode> {
    Some(match code {
        "KeyA" => 0x00,
        "KeyS" => 0x01,
        "KeyD" => 0x02,
        "KeyF" => 0x03,
        "KeyH" => 0x04,
        "KeyG" => 0x05,
        "KeyZ" => 0x06,
        "KeyX" => 0x07,
        "KeyC" => 0x08,
        "KeyV" => 0x09,
        "IntlBackslash" => 0x0a,
        "KeyB" => 0x0b,
        "KeyQ" => 0x0c,
        "KeyW" => 0x0d,
        "KeyE" => 0x0e,
        "KeyR" => 0x0f,
        "KeyY" => 0x10,
        "KeyT" => 0x11,
        "Digit1" => 0x12,
        "Digit2" => 0x13,
        "Digit3" => 0x14,
        "Digit4" => 0x15,
        "Digit6" => 0x16,
        "Digit5" => 0x17,
        "Equal" => 0x18,
        "Digit9" => 0x19,
        "Digit7" => 0x1a,
        "Minus" => 0x1b,
        "Digit8" => 0x1c,
        "Digit0" => 0x1d,
        "BracketRight" => 0x1e,
        "KeyO" => 0x1f,
        "KeyU" => 0x20,
        "BracketLeft" => 0x21,
        "KeyI" => 0x22,
        "KeyP" => 0x23,
        "Enter" => RETURN,
        "KeyL" => 0x25,
        "KeyJ" => 0x26,
        "Quote" => 0x27,
        "KeyK" => 0x28,
        "Semicolon" => 0x29,
        "Backslash" => 0x2a,
        "Comma" => 0x2b,
        "Slash" => 0x2c,
        "KeyN" => 0x2d,
        "KeyM" => 0x2e,
        "Period" => 0x2f,
        "Tab" => TAB,
        "Space" => 0x31,
        "Backquote" => 0x32,
        "Backspace" => 0x33,
        "Escape" => 0x35,
        "MetaRight" => 0x36,
        "MetaLeft" => 0x37,
        "ShiftLeft" => 0x38,
        "AltLeft" => 0x3a,
        "ControlLeft" => 0x3b,
        "ShiftRight" => 0x3c,
        "AltRight" => 0x3d,
        "ControlRight" => 0x3e,
        "F17" => 0x40,
        "NumpadDecimal" => 0x41,
        "NumpadMultiply" => 0x43,
        "NumpadAdd" => 0x45,
        "NumLock" => 0x47,
        "NumpadDivide" => 0x4b,
        "NumpadEnter" => 0x4c,
        "NumpadSubtract" => 0x4e,
        "F18" => 0x4f,
        "F19" => 0x50,
        "NumpadEqual" => 0x51,
        "Numpad0" => 0x52,
        "Numpad1" => 0x53,
        "Numpad2" => 0x54,
        "Numpad3" => 0x55,
        "Numpad4" => 0x56,
        "Numpad5" => 0x57,
        "Numpad6" => 0x58,
        "Numpad7" => 0x59,
        "F20" => 0x5a,
        "Numpad8" => 0x5b,
        "Numpad9" => 0x5c,
        "IntlYen" => 0x5d,
        "IntlRo" => 0x5e,
        "F5" => 0x60,
        "F6" => 0x61,
        "F7" => 0x62,
        "F3" => 0x63,
        "F8" => 0x64,
        "F9" => 0x65,
        "F11" => 0x67,
        // A PC keyboard's three keys here are F13 to F15 to a Mac.
        "F13" | "PrintScreen" => 0x69,
        "F16" => 0x6a,
        "F14" | "ScrollLock" => 0x6b,
        "F10" => 0x6d,
        "ContextMenu" => 0x6e,
        "F12" => 0x6f,
        "F15" | "Pause" => 0x71,
        "Insert" => 0x72,
        "Home" => 0x73,
        "PageUp" => 0x74,
        "Delete" => 0x75,
        "F4" => 0x76,
        "End" => 0x77,
        "F2" => 0x78,
        "PageDown" => 0x79,
        "F1" => 0x7a,
        "ArrowLeft" => 0x7b,
        "ArrowRight" => 0x7c,
        "ArrowDown" => 0x7d,
        "ArrowUp" => 0x7e,
        _ => return None,
    })
}

/// The flag a modifier key holds down.
fn modifier(key: CGKeyCode) -> Option<CGEventFlags> {
    Some(match key {
        0x38 | 0x3c => CGEventFlags::MaskShift,
        0x3b | 0x3e => CGEventFlags::MaskControl,
        0x3a | 0x3d => CGEventFlags::MaskAlternate,
        0x37 | 0x36 => CGEventFlags::MaskCommand,
        _ => return None,
    })
}

/// The flags a keyboard itself puts on keys outside the typing area, which applications
/// look for: the arrows, the function and navigation keys, and the keypad.
fn placement(key: CGKeyCode) -> CGEventFlags {
    match key {
        0x7b..=0x7e => CGEventFlags::MaskNumericPad | CGEventFlags::MaskSecondaryFn,
        0x40 | 0x4f | 0x50 | 0x5a | 0x60..=0x7a => CGEventFlags::MaskSecondaryFn,
        0x41..=0x5c => CGEventFlags::MaskNumericPad,
        _ => CGEventFlags::empty(),
    }
}

/// A button's Quartz number and its down, up and dragged events.
fn quartz(button: Button) -> (CGMouseButton, [CGEventType; 3]) {
    use CGEventType as Event;
    match button {
        Button::Left => (
            CGMouseButton::Left,
            [
                Event::LeftMouseDown,
                Event::LeftMouseUp,
                Event::LeftMouseDragged,
            ],
        ),
        Button::Right => (
            CGMouseButton::Right,
            [
                Event::RightMouseDown,
                Event::RightMouseUp,
                Event::RightMouseDragged,
            ],
        ),
        Button::Middle => (
            CGMouseButton::Center,
            [
                Event::OtherMouseDown,
                Event::OtherMouseUp,
                Event::OtherMouseDragged,
            ],
        ),
    }
}

/// Whole px out of a run of fractional wheel deltas.
fn whole_px(carry: &mut f64, delta: f64) -> i32 {
    let total = (*carry + delta).clamp(-MAX_WHEEL_PX, MAX_WHEEL_PX);
    *carry = total.fract();
    total.trunc() as i32
}

struct Mac {
    /// The display the pointer is placed on and the stream, if any, records.
    display: Display,
    /// None until the first capture and while the viewer is paused: macOS shows that the
    /// screen is being recorded for as long as a stream runs.
    stream: Option<Stream>,
    size: (u16, u16),
    pixels: Vec<u8>,
    /// Whether `pixels` is the black of a blank display.
    blank: bool,
    source: CFRetained<CGEventSource>,
    /// Where the pointer was last put, in points among all displays.
    pointer: CGPoint,
    /// Held buttons, oldest first, and the click count of the latest press.
    buttons: Vec<Button>,
    clicks: i64,
    /// Held modifier keys.
    modifiers: Vec<CGKeyCode>,
    wheel_carry: (f64, f64),
}

/// Checks that this is a desktop session with both permissions. Recording starts with the
/// first capture.
pub fn open() -> Result<impl Desktop, Failure> {
    // A daemon or a bare SSH login has no window server to talk to.
    if CGSessionCopyCurrentDictionary().is_none() {
        return Err(Failure::Unavailable(
            "nobody is signed in to a desktop session on this Mac".into(),
        ));
    }
    let display = Display::main()
        .ok_or_else(|| Failure::Unavailable("this Mac has no display to stream".into()))?;
    // These only ask. Requesting consent would put a prompt on a screen the person connecting
    // cannot see, so granting it is left to whoever sits at this Mac.
    if !CGPreflightScreenCaptureAccess() {
        return Err(Failure::ScreenRecordingDenied(
            "Screen Recording is off for the app that runs T3 Code on this Mac. Turn it on in \
             System Settings > Privacy & Security > Screen Recording, adding the app with + if \
             it is not listed, then connect again."
                .into(),
        ));
    }
    if !CGPreflightPostEventAccess() {
        return Err(Failure::AccessibilityDenied(
            "Accessibility is off for the app that runs T3 Code on this Mac. Turn it on in \
             System Settings > Privacy & Security > Accessibility, adding the app with + if it \
             is not listed, then connect again."
                .into(),
        ));
    }
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .ok_or_else(|| Failure::Lost("Quartz gave no event source".into()))?;
    Ok(Mac {
        display,
        stream: None,
        size: display.size,
        pixels: Vec::new(),
        blank: false,
        source,
        pointer: display.bounds.origin,
        buttons: Vec::new(),
        clicks: 1,
        modifiers: Vec::new(),
        wheel_carry: (0.0, 0.0),
    })
}

impl Mac {
    /// Posts an event with exactly `flags`. Quartz fills in the modifiers it believes are
    /// down, which lags behind a modifier this helper pressed a moment ago.
    fn post(&self, event: &CGEvent, flags: CGEventFlags) {
        CGEvent::set_flags(Some(event), flags);
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event));
    }

    fn held_modifiers(&self) -> CGEventFlags {
        self.modifiers
            .iter()
            .filter_map(|key| modifier(*key))
            .fold(CGEventFlags::empty(), |flags, flag| flags | flag)
    }

    fn mouse(&self, kind: CGEventType, button: CGMouseButton) {
        let event = CGEvent::new_mouse_event(Some(&self.source), kind, self.pointer, button);
        let Some(event) = event else { return };
        if kind != CGEventType::MouseMoved {
            let field = CGEventField::MouseEventClickState;
            CGEvent::set_integer_value_field(Some(&event), field, self.clicks);
        }
        self.post(&event, self.held_modifiers());
    }

    fn press(&self, key: CGKeyCode, pressed: bool, repeat: bool) {
        let Some(event) = CGEvent::new_keyboard_event(Some(&self.source), key, pressed) else {
            return;
        };
        if repeat {
            let field = CGEventField::KeyboardEventAutorepeat;
            CGEvent::set_integer_value_field(Some(&event), field, 1);
        }
        // This Mac's own Caps Lock stays as Quartz found it.
        let caps_lock = CGEvent::flags(Some(&event)) & CGEventFlags::MaskAlphaShift;
        self.post(&event, caps_lock | placement(key) | self.held_modifiers());
    }

    /// Presses and releases `key` with no modifier, typing `text` in its place if there is any.
    fn stroke(&self, key: CGKeyCode, text: &[u16]) {
        for pressed in [true, false] {
            let event = CGEvent::new_keyboard_event(Some(&self.source), key, pressed);
            let Some(event) = event else { return };
            if !text.is_empty() {
                let length = text.len() as c_ulong;
                // SAFETY: `text` is a live slice of the length passed.
                unsafe {
                    CGEvent::keyboard_set_unicode_string(Some(&event), length, text.as_ptr())
                };
            }
            self.post(&event, CGEventFlags::empty());
        }
        thread::sleep(TEXT_PAUSE);
    }

    /// Copies a frame's rows without the padding CoreVideo may put after each. False if the
    /// frame is not the picture that was asked for.
    fn copy(&mut self, frame: &CVPixelBuffer) -> bool {
        let (Ok(width), Ok(height)) = (
            u16::try_from(CVPixelBufferGetWidth(frame)),
            u16::try_from(CVPixelBufferGetHeight(frame)),
        ) else {
            return false;
        };
        let row_bytes = usize::from(width) * BYTES_PER_PIXEL;
        let stride = CVPixelBufferGetBytesPerRow(frame);
        if CVPixelBufferGetPixelFormatType(frame) != kCVPixelFormatType_32BGRA
            || width == 0
            || height == 0
            || stride < row_bytes
        {
            return false;
        }
        let read_only = CVPixelBufferLockFlags::ReadOnly;
        // SAFETY: `frame` is a live pixel buffer, unlocked again below.
        if unsafe { CVPixelBufferLockBaseAddress(frame, read_only) } != kCVReturnSuccess {
            return false;
        }
        let base = CVPixelBufferGetBaseAddress(frame).cast::<u8>().cast_const();
        if !base.is_null() {
            self.blank = false;
            self.size = (width, height);
            self.pixels.resize(row_bytes * usize::from(height), 0);
            for (index, row) in self.pixels.chunks_exact_mut(row_bytes).enumerate() {
                // SAFETY: while locked, a 32BGRA buffer is `height` rows `stride` bytes apart
                // from `base`, each holding at least `row_bytes`.
                row.copy_from_slice(unsafe {
                    slice::from_raw_parts(base.add(index * stride), row_bytes)
                });
            }
        }
        // SAFETY: pairs with the lock above, with the same flags.
        unsafe { CVPixelBufferUnlockBaseAddress(frame, read_only) };
        !base.is_null()
    }

    /// Shows a blank display as it is, black, rather than leave its last picture standing.
    /// False if it already is.
    fn blank(&mut self) -> bool {
        let (width, height) = self.display.size;
        let was_blank = std::mem::replace(&mut self.blank, true);
        self.size = self.display.size;
        self.pixels.clear();
        self.pixels.resize(
            usize::from(width) * usize::from(height) * BYTES_PER_PIXEL,
            0,
        );
        !was_blank
    }
}

impl Backend for Mac {
    type Key = CGKeyCode;

    fn pointer(&mut self, x: i32, y: i32) {
        let CGRect { origin, size } = self.display.bounds;
        self.pointer = CGPoint {
            x: origin.x + f64::from(x) * size.width / f64::from(self.size.0),
            y: origin.y + f64::from(y) * size.height / f64::from(self.size.1),
        };
        match self.buttons.first() {
            // Moving with a button down is a drag, and applications tell the two apart.
            Some(button) => {
                let (number, [_, _, dragged]) = quartz(*button);
                self.mouse(dragged, number);
            }
            None => self.mouse(CGEventType::MouseMoved, CGMouseButton::Left),
        }
    }

    fn button(&mut self, button: Button, pressed: bool, click_count: u32) {
        self.buttons.retain(|held| *held != button);
        if pressed {
            self.buttons.push(button);
        }
        self.clicks = i64::from(click_count);
        let (number, [down, up, _]) = quartz(button);
        self.mouse(if pressed { down } else { up }, number);
    }

    fn wheel(&mut self, delta_x: f64, delta_y: f64) {
        let horizontal = whole_px(&mut self.wheel_carry.0, delta_x);
        let vertical = whole_px(&mut self.wheel_carry.1, delta_y);
        if (horizontal, vertical) == (0, 0) {
            return;
        }
        // Quartz counts up and left as positive, the DOM down and right.
        let event = CGEvent::new_scroll_wheel_event2(
            Some(&self.source),
            CGScrollEventUnit::Pixel,
            2,
            -vertical,
            -horizontal,
            0,
        );
        if let Some(event) = event {
            CGEvent::set_location(Some(&event), self.pointer);
            self.post(&event, self.held_modifiers());
        }
    }

    fn key(&mut self, key: CGKeyCode, pressed: bool) {
        if modifier(key).is_some() {
            self.modifiers.retain(|held| *held != key);
            if pressed {
                self.modifiers.push(key);
            }
        }
        self.press(key, pressed, false);
    }

    fn key_repeat(&mut self, key: CGKeyCode) {
        // Posted keys do not repeat by themselves. A held modifier has nothing to repeat.
        if modifier(key).is_none() {
            self.press(key, true, true);
        }
    }

    fn char_key(&mut self, ch: char, shift: bool) -> Option<CGKeyCode> {
        let state = CGEventSource::flags_state(CGEventSourceStateID::HIDSystemState);
        let caps_lock = state.contains(CGEventFlags::MaskAlphaShift);
        let modifiers = u32::from(shift) * LAYOUT_SHIFT + u32::from(caps_lock) * LAYOUT_CAPS_LOCK;
        Layout::current()?.key(ch, modifiers)
    }

    fn shortcut_key(&mut self, ch: char, code: &str) -> Option<CGKeyCode> {
        Layout::current()
            .and_then(|layout| layout.key(ch, 0).or_else(|| layout.key(ch, LAYOUT_SHIFT)))
            .or_else(|| virtual_key(code))
    }

    fn named_key(&mut self, key: &str, code: &str) -> Option<CGKeyCode> {
        // The name decides: a keypad 7 without Num Lock is Home. `code` only tells two keys
        // of one name apart, the right Shift from the left and the keypad's Enter.
        let twin = code.starts_with(key) && code.ends_with("Right") || code == "NumpadEnter";
        twin.then(|| virtual_key(code))
            .flatten()
            .or_else(|| virtual_key(keys::code_for_key(key).unwrap_or(code)))
    }

    fn type_text(&mut self, text: &str) -> usize {
        let mut units = Vec::with_capacity(MAX_TEXT_UNITS);
        for character in text.chars() {
            let key = match character {
                '\n' => Some(RETURN),
                '\t' => Some(TAB),
                _ => None,
            };
            let full = units.len() + character.len_utf16() > MAX_TEXT_UNITS;
            if (key.is_some() || full) && !units.is_empty() {
                self.stroke(0, &units);
                units.clear();
            }
            match key {
                Some(key) => self.stroke(key, &[]),
                None if character.is_control() => {}
                None => units.extend_from_slice(character.encode_utf16(&mut [0; 2])),
            }
        }
        if !units.is_empty() {
            self.stroke(0, &units);
        }
        text.chars().count()
    }
}

impl Desktop for Mac {
    fn size(&self) -> (u16, u16) {
        self.size
    }

    /// Posting an event sends it, so there is nothing to flush. Captures are skipped while a
    /// frame is being written, and an ended stream must end the session all the same.
    fn pump(&mut self) -> Result<(), Failure> {
        self.stream.as_ref().map_or(Ok(()), Stream::check)
    }

    fn capture(&mut self) -> Result<bool, Failure> {
        let display =
            Display::main().ok_or_else(|| Failure::Lost("this Mac's display went away".into()))?;
        if display != self.display {
            // A stream records one display at one size. Starting another here could hold the
            // session up with keys down, so a viewer that is watching connects again.
            if self.stream.is_some() {
                return Err(Failure::Lost("this Mac's main display changed".into()));
            }
            self.display = display;
        }
        if self.stream.is_none() {
            self.stream = Some(Stream::start(&display)?);
        }
        let Some(stream) = &self.stream else {
            return Ok(false);
        };
        stream.check()?;
        let picture = locked(&stream.shared.state).picture.take();
        match picture {
            Some(Picture::Frame(frame)) if self.copy(&frame) => Ok(true),
            // `pixels` may not be a picture at all yet, so there is nothing to carry on with.
            Some(Picture::Frame(_)) => Err(Failure::Lost(
                "screen capture sent a frame that cannot be read".into(),
            )),
            Some(Picture::Blank) => Ok(self.blank()),
            None => Ok(false),
        }
    }

    fn pixels(&self) -> &[u8] {
        &self.pixels
    }

    fn pause(&mut self) {
        if let Some(stream) = self.stream.take() {
            stream.stop();
        }
    }

    /// Posted releases are with the window server by now, which acts on them whether or not
    /// this process is still there.
    fn close(&mut self) {
        self.pause();
    }
}
