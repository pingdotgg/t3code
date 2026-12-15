/**
 * The fork's product name, shown wherever upstream shows "T3 Code". Changing it here renames the
 * web app (through apps/web/vite/productName.ts) and the desktop app.
 */
export const PRODUCT_NAME = "Moorage Next";

// The desktop app's names on the computer, kept apart from the official T3 Code's (`~/.t3`,
// `com.t3tools.t3code`, `t3code://`, `t3`) so both apps can be installed and run at once.

/** App ID (Windows, macOS) and Linux desktop entry and window class. */
export const DESKTOP_APP_ID = "io.github.herki18.MoorageNext";
/** Program, `PATH` command, OS link scheme and Electron profile folder. */
export const DESKTOP_COMMAND_NAME = "moorage-next";
/** Data folder in the home folder when T3CODE_HOME is not set. */
export const DESKTOP_HOME_DIRECTORY = ".moorage-next";

// The server's names, kept apart from the official T3 Code's so its updater and background service
// can be used. scripts/lib/moorage-next-identity.ts puts them in at build time.

/** GitHub repository the server's updater reads releases from; the desktop recovery screen links to it. */
export const RELEASE_REPOSITORY = "herki18/moorage-next";
/** systemd unit, scheduled task, and the folder Windows keeps the task's file in. */
export const SERVICE_NAME = "moorage-next";
