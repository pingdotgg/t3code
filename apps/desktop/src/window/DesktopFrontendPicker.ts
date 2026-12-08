import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";

const PICKER_ORIGIN = "https://frontend-picker.invalid";
const GUIDE = "https://github.com/pingdotgg/t3code/blob/main/docs/user/custom-frontend.md";
const TERMS = "https://t3.codes/terms-of-service#liability";
const escapeText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

function pickerHtml(source: string) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${PICKER_ORIGIN}">
<title>${escapeText(m(msg("Custom frontend")))}</title>
<style>
:root {
  color-scheme: light dark;
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --text: light-dark(#18181b, #f5f5f5);
  --muted: light-dark(#62626b, #a3a3a3);
  --border: light-dark(#d4d4d8, #393939);
  --accent: light-dark(oklch(0.488 0.217 264), oklch(0.571 0.21 264));
  --warning: light-dark(#92400e, #fbbf24);
}
* { box-sizing: border-box; }
body, h1, p { margin: 0; }
body { color: var(--text); background: light-dark(#fdfdfd, #101010); }
form:not([hidden]) { display: grid; gap: 20px; padding: 22px 24px; }
h1 { font-size: 18px; font-weight: 600; }
header p { margin-top: 3px; color: var(--muted); }
.field, .source, footer, .actions, button, footer a { display: flex; align-items: center; gap: 8px; }
.field { justify-content: space-between; margin-bottom: 7px; }
label, strong { font-weight: 600; }
code { color: var(--muted); font: 12px var(--mono); white-space: nowrap; }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
input, button {
  height: 34px; border: 1px solid var(--border); border-radius: 8px;
  background: light-dark(white, #1c1c1c); color: inherit; font: inherit;
  box-shadow: 0 1px 2px #0000000a;
}
input { flex: 1; min-width: 0; padding: 0 10px; font-family: var(--mono); }
input::placeholder { color: var(--muted); }
input:focus { outline: none; border-color: var(--accent); box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--accent) 18%, transparent); }
button { justify-content: center; padding: 0 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
button svg, footer a { color: var(--muted); }
button:hover { background: light-dark(#f4f4f5, #292929); }
.primary { background: var(--accent); color: white; border-color: transparent; box-shadow: inset 0 1px #ffffff29, 0 1px 2px #0001; }
.primary:hover { background: color-mix(in srgb, var(--accent) 90%, white); }
button:active { box-shadow: inset 0 1px 3px #0002; }
a { color: inherit; text-underline-offset: 3px; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
aside {
  display: grid; grid-template-columns: auto 1fr; gap: 10px; padding: 12px 14px;
  border: 1px solid #f59e0b45; border-radius: 12px;
  background: light-dark(#f59e0b0f, #f59e0b17); color: var(--warning);
}
aside svg { margin-top: 1px; }
aside p { margin-top: 4px; color: light-dark(#75451a, #e6bf80); }
aside a { white-space: nowrap; }
footer { flex-wrap: wrap; justify-content: end; row-gap: 14px; }
footer a { gap: 6px; margin-right: auto; text-decoration: none; }
footer a:hover { color: var(--text); text-decoration: underline; }
</style></head><body>
<form action="${PICKER_ORIGIN}/use">
<header>
<h1>${escapeText(m(msg("Custom frontend")))}</h1>
<p>${escapeText(m(msg("T3 Code will load this frontend at startup. Switch back anytime from View.")))}</p>
</header>
<div>
<div class="field">
<label for="source">${escapeText(m(msg("Development server URL or build folder")))}</label>
<code>vp run dev:web</code>
</div>
<div class="source">
<input id="source" name="source" required autofocus autocomplete="off" spellcheck="false" placeholder="http://127.0.0.1:5733" value="${escapeText(source)}">
<button type="submit" form="browse">
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 8V5a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v2M3 8v11m0 0 3-9h17l-3 9a2 2 0 0 1-2 1H5a2 2 0 0 1-2-1Z"/></svg>
${escapeText(m(msg("Browse…")))}
</button>
</div>
</div>
<aside>
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Z M12 9v4 M12 17h.01"/></svg>
<div>
<strong>${escapeText(m(msg("Only use code you trust.")))}</strong>
<p>${escapeText(m(msg("This frontend and future edits can access your connected environments and run commands with your permissions.")))}</p>
<p>${escapeText(m(msg("Use at your own risk. T3 Tools’ liability is limited.")))} <a href="${TERMS}">${escapeText(m(msg("Terms of Service")))}</a></p>
</div>
</aside>
<footer>
<a href="${GUIDE}">
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14"/></svg>
${escapeText(m(msg("Custom frontend guide")))}
</a>
<div class="actions">
<button type="submit" form="cancel">${escapeText(m(msg("Cancel")))}</button>
<button class="primary" type="submit">${escapeText(m(msg("Trust and Use")))}</button>
</div>
</footer></form>
<form hidden id="browse" action="${PICKER_ORIGIN}/browse"></form>
<form hidden id="cancel" action="${PICKER_ORIGIN}/cancel"></form></body></html>`;
}

export const pickCustomFrontend = Effect.fn("desktop.menu.pickCustomFrontend")(function* (
  initial: string,
) {
  const windows = yield* ElectronWindow.ElectronWindow;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const shell = yield* ElectronShell.ElectronShell;
  const owner = yield* windows.main;
  if (Option.isNone(owner)) return;
  const picker = yield* windows.create(
    {
      parent: owner.value,
      modal: true,
      width: 560,
      height: 355,
      useContentSize: true,
      resizable: false,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        enablePreferredSizeMode: true,
      },
    },
    { auxiliary: true },
  );

  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const choice = yield* Effect.callback<string | undefined>((resume) => {
    const render = (value: string) => {
      if (picker.isDestroyed()) return;
      void picker
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pickerHtml(value))}`)
        .catch(() => resume(Effect.undefined));
    };
    picker.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    picker.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      if (url === GUIDE || url === TERMS) {
        runFork(shell.openExternal(url));
        return;
      }
      const target = URL.parse(url);
      if (target?.origin !== PICKER_ORIGIN) return;
      if (target.pathname === "/browse") {
        runFork(
          dialog.pickFolder({ owner: Option.some(picker), defaultPath: Option.none() }).pipe(
            Effect.map((directory) => {
              if (Option.isSome(directory)) render(directory.value);
            }),
            Effect.catch(() => Effect.sync(() => resume(Effect.undefined))),
          ),
        );
      } else if (target.pathname === "/use") {
        resume(Effect.succeed(target.searchParams.get("source")?.trim()));
      } else {
        resume(Effect.undefined);
      }
    });
    picker.webContents.on("before-input-event", (_, input) => {
      if (input.key === "Escape") picker.close();
    });
    picker.webContents.on("preferred-size-changed", (_, size) => {
      if (picker.isDestroyed()) return;
      const { width, height } = picker.getContentBounds();
      if (size.height > height && height < 480) {
        picker.setContentSize(width, Math.min(size.height, 480));
      }
    });
    picker.once("closed", () => resume(Effect.undefined));
    picker.once("ready-to-show", () => {
      if (!picker.isDestroyed()) picker.show();
    });
    render(initial);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (!picker.isDestroyed()) picker.destroy();
      }),
    ),
  );

  return choice || undefined;
});
