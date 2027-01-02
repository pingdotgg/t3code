export const START_PICK_CHANNEL = "preview:start-pick";
export const CANCEL_PICK_CHANNEL = "preview:cancel-pick";
export const ELEMENT_PICKED_CHANNEL = "preview:element-picked";
export const ANNOTATION_CAPTURED_CHANNEL = "preview:annotation-captured";
export const ANNOTATION_THEME_CHANNEL = "preview:annotation-theme";
export const ANNOTATION_SEND_ENABLED_CHANNEL = "preview:annotation-send-enabled";
export const HUMAN_INPUT_CHANNEL = "preview:human-input";
export const REPORT_FOCUS_CHANNEL = "preview:report-focus";
// Between a guest and its hosting <webview> element. HostedBrowserWebview mirrors these literals.
export const SECURE_INPUT_HELD_CHANNEL = "preview:secure-input-held";
export const SECURE_INPUT_CHECK_CHANNEL = "preview:secure-input-check";
export const SECURE_INPUT_STALE_CHANNEL = "preview:secure-input-stale";
export const SECURE_INPUT_RELEASED_CHANNEL = "preview:secure-input-released";
// Sent to the hosting <webview> element (ipc-message). The web app mirrors this
// literal in HostedBrowserWebview because it cannot import from the desktop app.
export const POINTER_DOWN_HOST_CHANNEL = "preview:pointer-down";
export const PAGE_UNHANDLED_SHORTCUT_CHANNEL = "preview:page-unhandled-shortcut";
export const RECORDING_CURSOR_CHANNEL = "preview:recording-cursor";
export const RECORDING_POINTER_CHANNEL = "preview:recording-pointer";
export const RECORDING_KEY_CHANNEL = "preview:recording-key";
export const RECORDING_INPUT_CHANNEL = "preview:recording-input";
export const RECORDING_CONTROLLER_CHANNEL = "preview:recording-controller";
export const THUMB_PRESS_CHANNEL = "preview:thumb-press";
export const PASSKEY_CREATE_CHANNEL = "preview:passkey-create";
export const PASSKEY_GET_CHANNEL = "preview:passkey-get";
export const PASSKEY_BRIDGE_ARGUMENT = "--t3code-preview-passkey-bridge";
export const ANNOTATION_VOICE_EVENT_CHANNEL = "preview:annotation-voice-event";
export const ANNOTATION_VOICE_STATE_CHANNEL = "preview:annotation-voice-state";
export const PRIMARY_PASTE_DISABLED_ARGUMENT = "--t3code-preview-primary-paste-disabled";
