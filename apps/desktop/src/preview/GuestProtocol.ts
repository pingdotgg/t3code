export const START_PICK_CHANNEL = "preview:start-pick";
export const CANCEL_PICK_CHANNEL = "preview:cancel-pick";
export const ELEMENT_PICKED_CHANNEL = "preview:element-picked";
export const ANNOTATION_CAPTURED_CHANNEL = "preview:annotation-captured";
export const ANNOTATION_THEME_CHANNEL = "preview:annotation-theme";
export const ANNOTATION_SEND_ENABLED_CHANNEL = "preview:annotation-send-enabled";
export const HUMAN_INPUT_CHANNEL = "preview:human-input";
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
// Search fields are retyped in a moment, and most sites leave the last query in one.
const NON_TEXT_INPUT_TYPES =
  "hidden checkbox radio range color submit button reset image search".split(" ");
export const TEXT_FIELD_SELECTOR = `textarea, input:not(${NON_TEXT_INPUT_TYPES.map(
  (type) => `[type="${type}"]`,
).join(", ")}, [role="searchbox"], [role="combobox"])`;
// Marks a guest that brings back an unloaded page, whose session storage went with the old guest.
export const RESTORES_PAGE_ARGUMENT = "--t3code-preview-restores-page";
export const SAVE_SESSION_STORAGE_CHANNEL = "preview:save-session-storage";
export const RESTORE_SESSION_STORAGE_CHANNEL = "preview:restore-session-storage";
export type SavedSessionStorage = readonly [origin: string, entries: Array<[string, string]>];
// The main process calls these in the preload's isolated world, which page script cannot reach.
export const KEEPS_PAGE_LOADED_GLOBAL = "__t3KeepsPageLoaded";
export const PREPARE_UNLOAD_GLOBAL = "__t3PrepareUnload";
