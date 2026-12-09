/** Derived from the public `key` in apps/chrome-extension/manifest.json, so every unpacked install shares it. */
const CHROME_EXTENSION_ID = "pnagkiejikpjdmpjkgalmmopeboiedoo";
/** The caller origin Chrome passes a native host as its first argument. */
export const CHROME_EXTENSION_ORIGIN = `chrome-extension://${CHROME_EXTENSION_ID}/`;
export const CHROME_NATIVE_HOST_NAME = "com.t3tools.t3code_chrome";
export const CHROME_EXTENSION_PROTOCOL_VERSION = 1;

/** Server state subdirectory holding the private socket, the host launcher, and the opt-out marker. */
export const CHROME_EXTENSION_STATE_DIR = "chrome-extension";
/** The folder under the state subdirectory Chrome loads the unpacked extension from. */
export const CHROME_EXTENSION_FOLDER_NAME = "extension";
export const CHROME_EXTENSION_SOCKET_NAME = "s";
export const CHROME_EXTENSION_HOST_LAUNCHER_NAME = "native-host";
export const CHROME_EXTENSION_DISABLED_MARKER = "disabled";
export const CHROME_EXTENSION_SECRET_NAME = "chrome-extension";

/** Chrome refuses a larger message from a native host. */
export const CHROME_NATIVE_MESSAGE_MAX_BYTES = 1024 * 1024;
