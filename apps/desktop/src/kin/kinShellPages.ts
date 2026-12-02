import { KIN_DEVICE_LIMIT } from "@t3tools/contracts";

/** What the app's own page shows; the main process owns it, the page only renders it. */
export interface KinShellView {
  readonly view: "join" | "unreachable" | "stopped";
  /** The team's host, as a person reads it (`kin.example.com`), or null before joining. */
  readonly host: string | null;
  readonly problem: string | null;
  /** On the join page after a link that didn't work: the host it can still go back to. */
  readonly canGoBack: boolean;
}

export const KIN_SHELL_COPY = {
  notALink: "That isn't an Avalon Flow join link. Ask whoever sent it for a new one.",
  insecure:
    "That link starts with http://, so it isn't safe to sign in with. Ask whoever sent it for a link that starts with https://.",
  spent: "That link has already been used or has run out. Ask whoever sent it for a new one.",
  limit: `You already have ${KIN_DEVICE_LIMIT} devices signed in. Remove one you no longer use under Settings → Your devices, then make a new link.`,
  signedOut:
    "You've been signed out of your team's Avalon Flow. Paste a new join link to sign in again.",
  stillUnreachable: "Still can't reach it.",
  ambiguous: "That has more than one link in it. Paste just the join link.",
  redirected:
    "That link sent Avalon Flow somewhere else, so it stopped. Ask whoever sent it for a new one.",
  tryAgain: "Couldn't reach your team's Avalon Flow just now. Try again.",
  backOnTeam: (origin: string) =>
    `Reconnected to your team's Avalon Flow at ${origin}, still signed in.`,
  signOutQuestion: "Sign out of your team's Avalon Flow?",
  signOutDetail: (host: string) =>
    `Avalon Flow on this computer signs out of ${host}. To come back, you'll need a new join link.`,
  signOutConfirm: "Sign Out",
  signOutClearFailed: (host: string) =>
    `Avalon Flow signed out, but it couldn't remove what ${host} stored on this computer.`,
  clearFailed: "Couldn't finish signing out of your old team's Avalon Flow.",
  clearFailedDetail: (newOrigin: string, oldOrigin: string) =>
    `Avalon Flow is now on ${newOrigin}, but it couldn't remove what ${oldOrigin} stored on this computer.`,
} as const;

/**
 * The question before a link signs this computer in somewhere. A link from outside the app always
 * asks, defaulting to Cancel; a pasted link asks only when it would replace the team.
 */
export function kinShellJoinQuestion(input: {
  readonly origin: string;
  readonly current: string | null;
  readonly fromOutside: boolean;
}): {
  readonly message: string;
  readonly detail: string;
  readonly confirm: string;
  readonly defaultToCancel: boolean;
} | null {
  const { origin, current } = input;
  const staysUntil = `It stays signed in there until the new link works, then signs out of it.`;
  if (!input.fromOutside) {
    if (current === null || current === origin) return null;
    return {
      message: "Join a different team's Avalon Flow?",
      detail: `This link is for ${origin}. Avalon Flow on this computer is signed in to ${current}. ${staysUntil}`,
      confirm: "Join",
      defaultToCancel: false,
    };
  }
  if (current === null) {
    return {
      message: `Join Avalon Flow at ${origin}?`,
      detail:
        "A link from outside Avalon Flow asked to sign this computer in there. Join only if you expected this link.",
      confirm: "Join",
      defaultToCancel: true,
    };
  }
  if (current === origin) {
    return {
      message: `Sign in to Avalon Flow at ${origin} again?`,
      detail:
        "Avalon Flow on this computer is already signed in there. A link from outside Avalon Flow asked to sign it in again.",
      confirm: "Sign In Again",
      defaultToCancel: true,
    };
  }
  return {
    message: `Switch to Avalon Flow at ${origin}?`,
    detail: `Avalon Flow on this computer is signed in to ${current}. ${staysUntil}`,
    confirm: "Switch",
    defaultToCancel: true,
  };
}

const KIN_MARK_SVG = `<svg class="mark" viewBox="0 0 1024 1024" aria-hidden="true"><rect x="8" y="8" width="1008" height="1008" rx="222" fill="#2A1810" stroke="#F3E3CC" stroke-opacity="0.22" stroke-width="16"/><g transform="translate(92.2 202.6) scale(0.8397)"><path d="M503 0c-2 1 -22 22 -31 32 -11 12 -22 25 -29 34 -8 10 -10 13 -14 19 -12 16 -28 39 -37 54 -1 2 -3 4 -4 6 -1 2 -3 5 -4 7 -1 2 -3 5 -3 6 -1 1 -2 4 -3 6 -1 2 -3 6 -4 7 -6 11 -19 38 -25 53 -1 2 -2 5 -3 7 -2 6 -8 21 -10 27 -2 7 -4 14 -5 16 -2 7 -3 11 -4 16 -3 14 -5 24 -8 43 -1 8 -3 24 -3 34 0 7 0 35 0 40 0 2 0 5 1 7 0 4 2 16 3 22 5 29 16 61 29 84 15 27 28 43 52 65 8 8 21 18 23 19 1 0 5 -3 16 -15 9 -9 8 -8 3 -13 -37 -31 -62 -67 -78 -114 -2 -6 -4 -16 -6 -23 -2 -9 -2 -14 -4 -29 -1 -6 -1 -30 0 -37 1 -8 1 -14 1 -16 0 -2 0 -4 0 -4 0 -1 0 -2 0 -4 0 -1 0 -3 0 -4 0 -1 0 -2 0 -3 0 -1 1 -4 1 -6 1 -6 3 -16 5 -26 5 -22 17 -58 25 -76 1 -1 2 -5 3 -7 1 -2 3 -6 3 -7 1 -2 2 -5 3 -7 2 -4 6 -12 10 -19 1 -3 3 -6 5 -8 5 -9 18 -30 23 -38 1 -1 3 -4 4 -6 1 -2 3 -5 5 -7 1 -2 5 -6 7 -10 6 -8 10 -14 13 -18 1 -2 4 -4 5 -6 8 -11 33 -39 34 -39 1 0 1 0 7 7 6 7 12 13 18 21 2 3 4 5 5 6 5 5 17 21 21 28 2 2 4 5 5 7 6 9 21 32 26 41 5 9 6 10 8 13 13 24 23 46 32 72 12 33 19 65 23 98 1 12 2 33 1 42 0 2 0 5 0 7 0 2 0 5 0 6 0 2 0 4 0 4 0 2 -1 9 -1 11 -2 13 -3 15 -5 23 -1 5 -3 10 -4 15 -1 2 -1 5 -2 6 -11 37 -37 75 -72 107 -4 3 -4 4 -3 5 1 2 22 22 23 23 3 1 23 -19 38 -36 8 -9 15 -18 24 -32 1 -1 2 -4 4 -6 1 -2 3 -5 4 -6 7 -11 16 -33 21 -49 6 -19 11 -45 13 -64 0 -2 0 -5 0 -5 1 -6 1 -42 0 -49 0 0 0 -3 0 -5 0 -2 0 -5 -1 -7 0 -1 0 -4 -1 -6 -1 -5 -2 -18 -3 -22 -5 -28 -9 -43 -18 -72 -9 -28 -24 -61 -39 -88 -1 -2 -3 -5 -4 -6 -2 -4 -7 -12 -12 -20 -5 -8 -17 -27 -20 -31 -1 -1 -3 -3 -4 -5 -3 -4 -11 -15 -15 -20 -1 -1 -4 -5 -5 -7 -4 -5 -15 -18 -20 -24 -9 -10 -8 -10 -20 -22 -7 -8 -19 -20 -20 -20 -1 0 -1 0 -2 0z M77 331c-4 0 -9 0 -11 1 -8 1 -13 1 -16 1 -2 0 -5 1 -8 1 -11 1 -32 4 -39 5 -3 1 -3 0 0 20 2 18 8 46 14 67 10 37 27 78 44 109 1 2 3 5 4 7 5 9 15 26 25 39 4 6 15 20 20 26 2 2 5 5 6 8 2 2 4 5 5 6 1 1 3 3 5 5 8 9 24 25 37 36 5 5 5 4 3 11 -1 2 -2 6 -3 7 -1 4 -6 15 -11 28 -1 3 -3 8 -4 9 -1 2 -2 5 -3 8 -3 7 -3 6 8 8 17 2 30 4 43 4 2 0 5 0 7 0 14 1 44 0 56 -1 1 0 4 0 6 -1 10 -1 24 -3 36 -5 10 -2 28 -7 36 -9 2 -1 5 -2 7 -2 9 -3 20 -7 33 -13 22 -9 42 -21 61 -34 11 -8 15 -11 28 -22 6 -5 26 -25 27 -27 1 -1 1 -2 -4 -7 -2 -2 -5 -5 -6 -7 -1 -2 -3 -4 -4 -5 -1 -1 -3 -3 -4 -5 -3 -4 -5 -6 -6 -6 -1 0 -2 1 -14 13 -4 4 -13 13 -20 18 -24 21 -50 36 -80 49 -18 8 -37 14 -56 18 -16 4 -26 5 -46 7 -14 1 -51 0 -54 -1 -1 -1 -1 -1 2 -8 1 -2 2 -5 3 -7 1 -2 2 -5 3 -8 1 -4 4 -11 7 -18 2 -6 2 -5 -3 -9 -18 -13 -38 -32 -53 -48 -6 -7 -6 -7 -13 -15 -12 -14 -22 -29 -35 -48 -1 -2 -6 -10 -9 -16 -13 -23 -26 -53 -35 -80 -7 -23 -13 -48 -15 -62 -1 -5 -1 -4 9 -5 7 -1 16 -1 22 -2 3 0 7 0 9 0 8 0 29 0 40 1 1 0 5 0 7 1 10 1 26 3 37 5 3 1 17 4 22 5 16 4 47 13 57 18 1 0 4 1 6 2 6 2 19 8 24 10 11 5 16 7 17 7 1 0 1 -8 1 -13 0 -1 0 -7 0 -15 0 -10 0 -13 0 -14 0 -1 -1 -1 -5 -3 -2 -1 -5 -2 -8 -3 -5 -2 -13 -5 -17 -7 -1 0 -4 -1 -6 -2 -19 -7 -48 -15 -70 -20 -26 -5 -49 -8 -74 -9 -9 0 -30 0 -38 0z M894 331c-2 0 -6 0 -9 0 -21 1 -46 4 -72 9 -10 2 -27 6 -32 7 -1 0 -5 1 -7 2 -17 5 -48 16 -65 24 -2 1 -2 0 -3 17 0 4 0 10 0 12 -1 14 -1 14 1 14 1 0 7 -2 15 -6 3 -2 8 -4 10 -4 2 -1 6 -2 8 -3 3 -1 6 -2 8 -3 2 -1 5 -2 7 -3 6 -3 25 -9 33 -11 2 0 5 -1 8 -2 4 -1 14 -4 18 -5 19 -4 28 -6 43 -7 4 0 8 -1 8 -1 1 0 3 0 6 0 2 0 6 0 8 -1 19 -2 44 -1 61 0 16 2 16 2 16 4 0 4 -4 20 -5 28 -8 35 -24 78 -38 106 -1 1 -2 5 -4 7 -2 4 -5 10 -9 16 -13 22 -30 47 -49 68 -14 16 -33 33 -53 48 -7 5 -6 4 -4 11 1 2 2 7 4 10 1 3 3 8 4 10 1 3 2 7 3 9 1 2 2 5 2 7 2 5 2 5 -14 6 -6 1 -31 0 -37 0 -17 -1 -29 -3 -47 -7 -14 -3 -36 -10 -50 -16 -56 -23 -99 -58 -129 -103 -3 -5 -4 -4 3 -14 11 -17 21 -30 31 -40 7 -7 14 -15 21 -21 1 -1 3 -3 4 -4 3 -3 12 -11 20 -16 4 -3 4 -3 7 -13 3 -8 7 -30 8 -39 0 -3 0 -4 -1 -4 -2 0 -25 15 -38 25 -13 10 -18 15 -32 27 -5 5 -13 13 -20 21 -7 9 -16 20 -22 28 -4 6 -3 6 -10 -3 -3 -5 -8 -10 -15 -19 -9 -11 -19 -22 -32 -34 -3 -2 -9 -8 -16 -14 -2 -2 -11 -8 -16 -12 -8 -6 -19 -13 -27 -18 -6 -3 -6 -3 -5 5 2 13 5 28 8 38 3 8 3 8 4 10 6 4 14 11 23 18 4 4 19 18 22 22 8 9 10 12 13 16 2 3 5 6 6 7 1 1 4 5 6 9 5 8 8 12 25 41 38 63 105 111 189 135 11 3 28 7 38 9 2 0 5 1 5 1 12 2 28 4 42 4 8 0 30 0 35 0 2 0 5 0 7 0 11 -1 24 -2 31 -3 16 -2 16 -2 17 -3 1 -1 1 -2 -5 -16 -1 -3 -3 -7 -3 -9 -1 -2 -2 -5 -3 -7 -1 -2 -2 -5 -2 -6 -1 -3 -5 -14 -7 -18 -3 -7 -3 -7 0 -10 12 -10 34 -32 47 -47 4 -5 12 -14 17 -20 12 -15 23 -32 34 -52 7 -11 17 -31 21 -42 1 -3 3 -7 4 -9 8 -19 18 -46 24 -69 8 -29 12 -48 15 -74 0 -1 1 -4 1 -6 1 -7 2 -6 -10 -8 -4 -1 -9 -1 -10 -1 -24 -4 -64 -6 -86 -5z" fill="#F3E3CC" fill-rule="evenodd" stroke="#F3E3CC" stroke-width="16"/><path d="M500 198c0 1 -1 2 -2 7 -2 9 -9 26 -13 34 -4 7 -10 15 -15 21 -13 14 -34 27 -56 32 -8 2 -8 2 1 5 22 6 39 15 55 32 12 12 22 32 28 53 3 12 3 12 5 5 1 -3 1 -6 4 -14 2 -5 7 -19 10 -24 3 -6 10 -15 14 -20 14 -16 36 -28 58 -32 6 -1 5 -2 -3 -4 -37 -8 -67 -36 -79 -72 -3 -8 -3 -10 -4 -13 -2 -9 -2 -10 -3 -9z" fill="#FF8A2A"/></g></svg>`;

export const KIN_SHELL_PAGE_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const KIN_SHELL_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Avalon Flow</title>
<style>
:root { color-scheme: light dark; --bg: #ffffff; --fg: #1f1611; --muted: #655c54; --line: #ddd6cc; --field: #ffffff; --primary: #2a1810; --on-primary: #f3e3cc; --danger: #b42318; --focus: #e8641a; }
@media (prefers-color-scheme: dark) { :root { --bg: #14100d; --fg: #f3efe9; --muted: #a89f95; --line: #3a302a; --field: #1c1613; --primary: #f3e3cc; --on-primary: #2a1810; --danger: #ff8a7a; --focus: #ff8a2a; } }
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body { background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; display: flex; align-items: center; justify-content: center; padding: 32px 24px; }
main { width: 100%; max-width: 400px; }
main[hidden] { display: none; }
.brand { display: flex; align-items: center; gap: 12px; margin-bottom: 40px; }
.mark { width: 44px; height: 44px; flex: none; }
.name { font-size: 22px; font-weight: 650; letter-spacing: -0.01em; }
h1 { font-size: 24px; line-height: 1.25; font-weight: 650; letter-spacing: -0.015em; margin: 0 0 8px; }
p { margin: 0; }
.lead { color: var(--muted); margin-bottom: 24px; }
label { display: block; font-weight: 550; margin-bottom: 8px; }
input { width: 100%; height: 44px; padding: 0 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--field); color: var(--fg); font: inherit; }
input:focus-visible, button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
input[aria-invalid="true"] { border-color: var(--danger); }
.problem { color: var(--danger); margin-top: 8px; }
.problem:empty { display: none; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
button { height: 44px; padding: 0 18px; border-radius: 8px; font: inherit; font-weight: 600; cursor: pointer; border: 1px solid transparent; }
button.primary { background: var(--primary); color: var(--on-primary); }
button.secondary { background: transparent; color: var(--fg); border-color: var(--line); }
button:disabled { opacity: 0.55; cursor: default; }
.hint { color: var(--muted); font-size: 13.5px; margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--line); }
.hint p + p { margin-top: 8px; }
.titlebar { position: fixed; inset: 0 0 auto 0; height: 52px; -webkit-app-region: drag; }
</style>
</head>
<body>
<div class="titlebar" aria-hidden="true"></div>
<main id="join" hidden>
  <div class="brand">${KIN_MARK_SVG}<span class="name">Avalon Flow</span></div>
  <h1>Paste your join link</h1>
  <p class="lead">It signs this computer in to your team's Avalon Flow.</p>
  <form id="join-form" novalidate>
    <label for="link">Join link</label>
    <input id="link" name="link" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://" aria-describedby="join-problem">
    <p id="join-problem" class="problem" role="alert"></p>
    <div class="actions">
      <button id="join-button" class="primary" type="submit" disabled>Join</button>
      <button id="back-button" class="secondary" type="button" hidden>Back to your team's Avalon Flow</button>
    </div>
  </form>
  <div class="hint">
    <p>Someone on your team sends you this link.</p>
    <p>Already use Avalon Flow in a browser? Make a link there for this computer: Settings → Profile → Link a device. If you set up your company's Avalon Flow: Settings → Sharing &amp; access → Create link.</p>
  </div>
</main>
<main id="unreachable" hidden>
  <div class="brand">${KIN_MARK_SVG}<span class="name">Avalon Flow</span></div>
  <h1 id="unreachable-title">Can't reach your team's Avalon Flow.</h1>
  <p class="lead" id="unreachable-detail">Check this computer's internet connection, or ask whoever runs your team's Avalon Flow whether it's up.</p>
  <p id="unreachable-problem" class="problem" role="status"></p>
  <div class="actions">
    <button id="retry-button" class="primary" type="button">Try again</button>
    <button id="different-button" class="secondary" type="button">Use a different link</button>
  </div>
</main>
<script src="/shell.js"></script>
</body>
</html>
`;

export const KIN_SHELL_PAGE_SCRIPT = `"use strict";
(async () => {
  const shell = window.kinShell;
  if (!shell) return;
  const state = await shell.state();
  const $ = (id) => document.getElementById(id);
  if (state.view === "unreachable" || state.view === "stopped") {
    $("unreachable").hidden = false;
    if (state.view === "stopped") {
      $("unreachable-title").textContent = "Your team's Avalon Flow stopped working.";
      $("unreachable-detail").textContent = "Avalon Flow reloaded it a few times, but it kept stopping.";
    } else if (state.host) $("unreachable-detail").textContent = "Avalon Flow couldn't connect to " + state.host + ". Check this computer's internet connection, or ask whoever runs your team's Avalon Flow whether it's up.";
    $("unreachable-problem").textContent = state.problem || "";
    const retry = $("retry-button");
    retry.focus();
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      retry.textContent = "Trying…";
      await shell.retry();
    });
    $("different-button").addEventListener("click", () => shell.useDifferentLink());
    return;
  }
  $("join").hidden = false;
  const input = $("link");
  const button = $("join-button");
  const problem = $("join-problem");
  const showProblem = (text) => {
    problem.textContent = text || "";
    input.setAttribute("aria-invalid", text ? "true" : "false");
  };
  showProblem(state.problem);
  if (state.canGoBack && state.host) {
    const back = $("back-button");
    back.textContent = "Back to " + state.host;
    back.hidden = false;
    back.addEventListener("click", () => shell.back());
  }
  input.addEventListener("input", () => {
    button.disabled = input.value.trim() === "";
    if (problem.textContent) showProblem(null);
  });
  input.focus();
  $("join-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (input.value.trim() === "") return;
    button.disabled = true;
    input.readOnly = true;
    button.textContent = "Joining…";
    const result = await shell.join(input.value);
    if (!result.leaving) {
      showProblem(result.problem);
      button.textContent = "Join";
      button.disabled = false;
      input.readOnly = false;
      input.focus();
      input.select();
    }
  });
})();
`;
