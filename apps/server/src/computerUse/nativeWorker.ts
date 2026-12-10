// @effect-diagnostics nodeBuiltinImport:off -- This isolated CLI worker runs before an Effect runtime exists.
import type { Element } from "@crowecawcaw/xa11y";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { type FocusGuard, focusGuardFor, makeFocusGuard, OPEN_SETTLE_MS } from "./focusGuard.ts";
import {
  isShortcut,
  type KeyChord,
  menuModifierMask,
  modifierKeyCode,
  parseKeyChord,
  textKey,
} from "./keys.ts";
import { loadMacNative, type MacNative, type MenuItem, type PointerWindow } from "./macNative.ts";
import {
  clickTransitions,
  dragTransitions,
  type Transition,
  wheelDeltas,
  windowFor,
} from "./pointerEvents.ts";
import { pointerTarget, sameWindowBounds } from "./pointerTarget.ts";
import {
  captureFileName,
  MAX_REQUEST_BYTES,
  type ComputerAction,
  type NativeSnapshot,
  WorkerRequest,
  type ElementTarget,
  type WorkerResponse,
  type FailureStage,
} from "./protocol.ts";
import {
  childClip,
  isAnonymousContainer,
  isOffscreen,
  matchesQuery,
  queryTerms,
} from "./snapshotTree.ts";

// Loaded only in a short-lived child. Native accessibility can block or crash;
// it must never load inside the server or Electron's main process.
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(WorkerRequest));
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
type Xa11y = typeof import("@crowecawcaw/xa11y");
// A single-executable server resolves packages on disk only through `require`.
const requireNative = NodeModule.createRequire(import.meta.url);
type App = import("@crowecawcaw/xa11y").App;
type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

const MAX_TEXT = 24_000;
const MAX_VISITED = 6_000;
const MAX_DEPTH = 48;
// The driver kills the worker at 12 s; leave room for capture and the reply.
const WALK_BUDGET_MS = 6_500;
// Electron's Chromium rebuilds its web trees about two seconds after
// AXManualAccessibility is set when the window is in the background.
const ELECTRON_SETTLE_MS = 2_500;
const MAX_IMAGE_SIDE = 1600;
/**
 * How long an in-process window capture may take before screencapture takes over. A good one
 * takes 8-130 ms in a fresh process; a stalled one never returns, while screencapture still
 * answers in about 300 ms.
 */
const NATIVE_CAPTURE_TIMEOUT_MS = 500;
// How long a type step waits for typed text to show in the field, and at most
// for it to stop changing; both well inside the driver's 12 s deadline.
const TYPE_SETTLE_MS = 500;
const TYPE_TIMEOUT_MS = 3_000;
/** Lets a person see where the pointer lands before it acts. */
const POINTER_LEAD_MS = 160;

// xa11y reports a secure field's AX role as plain text_field, so read the raw role too.
const secure = (element: Element) =>
  /password|secure/i.test(
    `${element.role} ${String(element.raw.ax_role ?? "")} ${String(element.raw.ax_subrole ?? "")}`,
  );
// xa11y names a top-level window with the AXDialog subrole a dialog.
const isWindow = (element: { readonly role: string }) =>
  element.role === "window" || element.role === "dialog";
const clippedValue = (element: { readonly value: string | null }) =>
  element.value?.slice(0, 1000) ?? null;
const sameBounds = (a: Rect | null, b: Rect | null) =>
  a === b ||
  (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);

type Identity = Pick<Element, "role" | "name" | "value" | "stableId" | "bounds">;
/**
 * Whether a live element looks like the one a snapshot described, wherever it
 * is now. Text inputs keep their identity while their value changes, so a
 * batch can type and then press Return in the same field.
 */
const sameIdentity = (element: Identity, target: ElementTarget) =>
  element.role === target.role &&
  element.name === target.name &&
  (target.stableId === null || element.stableId === target.stableId) &&
  (target.editable || clippedValue(element) === target.value);

/** Whether a live element is the one a snapshot described, in the same place. */
export function identityMatches(element: Identity, target: ElementTarget): boolean {
  return sameIdentity(element, target) && sameBounds(element.bounds, target.bounds);
}

/**
 * Whether a live element can stand in for a target whose tree position moved,
 * for example after a row was inserted above it. Layout may shift, so bounds
 * are only required for unnamed elements; the caller also requires uniqueness.
 */
export function relocationMatches(element: Identity, target: ElementTarget): boolean {
  return (
    sameIdentity(element, target) &&
    (target.name !== null || target.stableId !== null || sameBounds(element.bounds, target.bounds))
  );
}

/**
 * The accessibility action that performs `action` without synthesized pointer
 * input. Accessibility actions reach background apps without focusing them or
 * moving the user's mouse. Undefined means only pointer input can do it.
 */
export function backgroundAction(
  action: Extract<ComputerAction, { kind: "press" | "move" | "click" | "scroll" | "perform" }>,
  available: readonly string[],
): string | undefined {
  const name =
    action.kind === "press"
      ? "press"
      : action.kind === "perform"
        ? action.action
        : action.kind === "click" && action.count === 1
          ? action.button === "left"
            ? "press"
            : "show_menu"
          : action.kind === "scroll"
            ? scrollPageAction(action.dx, action.dy)
            : undefined;
  return name !== undefined && available.includes(name) ? name : undefined;
}

// Chromium answers an accessibility press on these roles by selecting the item, where a click
// opens it: pressing a Slack sidebar channel highlights it and leaves the old channel open.
const SELECTED_BY_PRESS = new Set(["tree_item", "row", "cell", "list_item"]);

/** Whether a click on `role` must be a posted click because pressing it would only select it. */
export function clickNeedsPointer(
  action: Extract<ComputerAction, { kind: "press" | "move" | "click" | "scroll" | "perform" }>,
  role: string,
  inWebContent: boolean,
): boolean {
  return (
    action.kind === "click" &&
    action.button === "left" &&
    action.count === 1 &&
    inWebContent &&
    SELECTED_BY_PRESS.has(role)
  );
}

// A native outline row (file dialogs, sidebars) is chosen by selecting it. Pressing the row or
// the text in it does nothing, and a posted click only focuses a background window's list.
const ROW_CONTENT = new Set(["table_cell", "text_field", "static_text", "image"]);

/** The outline row `element` is, or sits in as its text, cell or icon. */
async function outlineRow(element: Element): Promise<Element | undefined> {
  let current: Element | null = element;
  for (let level = 0; current && level < 4; level++) {
    // xa11y also names disclosure triangles tree_item; only AXRow is a row.
    if (current.role === "tree_item" && current.raw.ax_role === "AXRow") return current;
    if (!ROW_CONTENT.has(current.role)) return undefined;
    current = await current.parent();
  }
  return undefined;
}

/** The unselected native outline row a left click on `element` should select, if any. */
async function rowToSelect(
  element: Element,
  elementInWeb: boolean | undefined,
): Promise<Element | undefined> {
  const row = await outlineRow(element);
  if (!row || row.selected) return undefined;
  const inWeb =
    row === element && elementInWeb !== undefined ? elementInWeb : await insideWebArea(row);
  return inWeb ? undefined : row;
}

const LIST_ROLES = new Set(["AXOutline", "AXTable", "AXBrowser", "AXScrollArea"]);

/** The file dialog's Open button, searched for outside its file lists and sidebar. */
async function dialogOpenButton(dialog: Element): Promise<Element | undefined> {
  const queue = [dialog];
  for (let visited = 0; queue.length && visited < 400; visited++) {
    const next = queue.shift()!;
    if (next.role === "button" && next.stableId === "OKButton") return next;
    if (!LIST_ROLES.has(String(next.raw.ax_role))) queue.push(...(await next.children()));
  }
  return undefined;
}

/**
 * Opens a file or folder in the macOS open dialog by selecting its row and pressing Open. Its
 * accessibility open action errors, often leaves the file unpicked and brings the app forward.
 * The dialog and its Open button carry identifiers that don't change with the language.
 */
async function openFromFileDialog(element: Element): Promise<WorkerResponse | undefined> {
  if (!element.actions.includes("open")) return undefined;
  const row = await outlineRow(element);
  const list = await row?.parent();
  if (!row || !list) return undefined;
  let dialog: Element | null = list;
  for (let level = 0; dialog && level < 16 && dialog.stableId !== "open-panel"; level++)
    dialog = await dialog.parent();
  if (dialog?.stableId !== "open-panel") return undefined;
  const found = await dialogOpenButton(dialog);
  const parent = await found?.parent();
  if (!found || !parent) return undefined;
  const othersSelected = async () =>
    (await list.children()).some(
      (e) => e.raw.ax_role === "AXRow" && e.selected && !sameBounds(e.bounds, row.bounds),
    );
  // Open is enabled with nothing selected only where the dialog chooses folders, and there it
  // picks the folder instead of going into it.
  if (found.enabled && !row.selected && !(await othersSelected())) return undefined;
  if (!row.selected) await row.select();
  // Where the dialog takes several files, Open would also send the ones already selected.
  if (await othersSelected()) return { ok: false, code: "failed" };
  // The dialog enables Open a moment after the selection changes.
  for (let waited = 0; waited <= 500; waited += 50) {
    const open = (await parent.children()).find((e) => e.stableId === "OKButton");
    if (open?.enabled) {
      await open.performAction("press");
      return { ok: true, via: "accessibility" };
    }
    await NodeTimersPromises.setTimeout(50);
  }
  return { ok: false, code: "failed" };
}

async function insideWebArea(element: Element): Promise<boolean> {
  let ancestor = await element.parent();
  for (let level = 0; ancestor && level < 64; level++) {
    if (ancestor.role === "web_area") return true;
    ancestor = await ancestor.parent();
  }
  return false;
}

/** Positive dy scrolls down, positive dx scrolls right. */
const scrollPageAction = (dx: number, dy: number) =>
  Math.abs(dy) >= Math.abs(dx)
    ? dy > 0
      ? "scroll_down_by_page"
      : "scroll_up_by_page"
    : dx > 0
      ? "scroll_right_by_page"
      : "scroll_left_by_page";

/**
 * Returns pids of running GUI apps whose LaunchServices name is `name`, taken
 * from `lsappinfo list` output. Regular apps come before menu-bar agents, and
 * background-only processes that share a name (Chrome shims) are skipped.
 */
export function launchServicesPids(listing: string, name: string): number[] {
  const matches: { pid: number; foreground: boolean }[] = [];
  for (const entry of listing.split(/^(?=\s*\d+\) ")/m)) {
    const app = launchServicesApp(entry);
    if (app && /^\s*\d+\) "(.*)" ASN:/.exec(entry)?.[1] === name) matches.push(app);
  }
  return matches
    .toSorted((a, b) => Number(b.foreground) - Number(a.foreground))
    .map((match) => match.pid);
}

const lsappinfo = (args: string[]) =>
  execFile("/usr/bin/lsappinfo", args, { timeout: 3_000, maxBuffer: 8 * 1024 * 1024 }).then(
    (result) => result.stdout,
  );

/**
 * The pid of one app from its `lsappinfo` record, when it is a GUI app. Read the whole record:
 * with `-only`, macOS 27 prints it with the other fields empty instead of `"pid"=…` lines.
 */
export function launchServicesApp(
  record: string,
): { pid: number; foreground: boolean } | undefined {
  const fields = /\bpid = (\d+)[^\n]*?\btype="(Foreground|UIElement)"/.exec(record);
  return fields ? { pid: Number(fields[1]), foreground: fields[2] === "Foreground" } : undefined;
}

/**
 * Pids of the GUI apps named `name`, foreground apps first. Asking LaunchServices
 * about one name takes a few milliseconds; `lsappinfo list` describes every
 * process and takes about 50, so it is only the fallback.
 */
async function pidsNamed(name: string): Promise<number[]> {
  const asns = (await lsappinfo(["find", `name=${name}`])).match(/ASN:0x[\da-f]+-0x[\da-f]+-/gi);
  if (!asns) return launchServicesPids(await lsappinfo(["list"]), name);
  const infos = await Promise.all(asns.map((asn) => lsappinfo(["info", asn])));
  return infos
    .flatMap((info) => launchServicesApp(info) ?? [])
    .toSorted((a, b) => Number(b.foreground) - Number(a.foreground))
    .map((app) => app.pid);
}

// xa11y's App.byName and App.foreground query every windowed app, so one unresponsive app stalls
// them for a full AX timeout (a minute). LaunchServices names apps without contacting them, then
// attaching by pid talks only to the target. A windowless same-name helper (Wispr Flow's
// accessibility agent) can come first, so a match with windows wins.
async function appByName(App: Xa11y["App"], name: string): Promise<App | undefined> {
  let first: App | undefined;
  for (const pid of await pidsNamed(name)) {
    const app = await App.byPid(pid, { timeout: 0 }).catch((cause: unknown) => {
      // The process exited or has no accessibility bridge; permission errors propagate.
      if (cause instanceof Error && cause.name === "SelectorNotMatchedError") return undefined;
      throw cause;
    });
    if (app?.name !== name) continue;
    if ((await app.children()).some(isWindow)) return app;
    first ??= app;
  }
  return first;
}

type Resolved = {
  readonly element: Element;
  readonly window: Element | undefined;
  /** Where the element is in the tree now. */
  readonly path: readonly number[];
};
/** The element at `path` as it is now, when it still has the target's identity. */
async function reread(
  app: App,
  target: ElementTarget,
  path: readonly number[],
): Promise<Resolved | undefined> {
  let element = app.asElement();
  let window: Element | undefined;
  for (const index of path) {
    const child = (await element.children())[index];
    if (!child) return undefined;
    element = child;
    if (isWindow(element)) window ??= element;
  }
  return sameIdentity(element, target) ? { element, window, path } : undefined;
}

const RELOCATION_VISIT_LIMIT = 3_000;

/** Finds a snapshot's element again: by tree path first, then by unique identity in its window. */
async function resolve(app: App, target: ElementTarget): Promise<Resolved | undefined> {
  let element = app.asElement();
  let window: Element | undefined;
  let found = true;
  for (const index of target.path) {
    if (secure(element)) return undefined;
    const child = (await element.children())[index];
    if (!child) {
      found = false;
      break;
    }
    element = child;
    if (isWindow(element)) window ??= element;
  }
  if (found && identityMatches(element, target)) return { element, window, path: target.path };
  const children = await app.children();
  const home = children[target.path[0] ?? -1];
  const scopes =
    home && isWindow(home)
      ? [{ element: home, path: [target.path[0]!] }]
      : children.flatMap((child, index) =>
          isWindow(child) ? [{ element: child, path: [index] }] : [],
        );
  const matches: Resolved[] = [];
  let visited = 0;
  for (const scope of scopes) {
    const queue = [scope];
    while (queue.length && matches.length < 2) {
      // An unfinished search cannot show that a single match is the only one.
      if (visited >= RELOCATION_VISIT_LIMIT) return undefined;
      const next = queue.shift()!;
      visited++;
      if (secure(next.element) || (next.element.pid !== null && next.element.pid !== app.pid))
        continue;
      if (relocationMatches(next.element, target))
        matches.push({ element: next.element, window: scope.element, path: next.path });
      for (const [index, child] of (await next.element.children()).entries())
        queue.push({ element: child, path: [...next.path, index] });
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** Roles that open and close. */
const EXPANDABLE_ROLES = new Set([
  "tree_item",
  "row",
  "table_row",
  "list_item",
  "button",
  "combo_box",
  "pop_up_button",
  "menu_button",
  "menu_item",
  "disclosure_triangle",
  "link",
]);

/**
 * An element's open or closed state, on roles that can have one. Chromium apps (Slack, Notion,
 * Discord) report nearly every node as collapsed, static text and images included.
 */
export function expansionState(role: string, expanded: boolean | null) {
  if (expanded === null || !EXPANDABLE_ROLES.has(role)) return undefined;
  return expanded ? "expanded" : "collapsed";
}

const elementStates = (element: Element) =>
  [
    element.focused && "focused",
    element.selected && "selected",
    element.checked === "on" && "checked",
    element.checked === "off" && "unchecked",
    element.checked === "mixed" && "mixed",
    expansionState(element.role, element.expanded),
  ].filter((state): state is string => typeof state === "string");

async function takeSnapshot(
  native: MacNative,
  app: App & { pid: number },
  request: Extract<WorkerRequest, { kind: "snapshot" }>,
  stage: (value: FailureStage) => void,
): Promise<WorkerResponse> {
  const { options } = request;
  const terms = queryTerms(options.query);
  const roles = options.roles?.length ? new Set(options.roles) : undefined;
  const filtering = terms.length > 0 || roles !== undefined;
  // The wait below counts against the walk budget, so the reply stays in time.
  const started = performance.now();
  // Electron web elements list press before this, so the check after the walk
  // never fires for them, yet pressing them does nothing until it is enabled.
  if (native.isElectron(app.pid) && !native.webAccessibilityEnabled(app.pid)) {
    native.enableWebAccessibility(app.pid);
    await NodeTimersPromises.setTimeout(ELECTRON_SETTLE_MS);
  }
  let start = app.asElement();
  let startClip: Rect | null = null;
  let window: Element | undefined;
  let startPath: number[] = [];
  if (options.root) {
    const resolved = await resolve(app, options.root);
    if (!resolved) return { ok: false, code: "target_changed" };
    start = resolved.element;
    window = resolved.window;
    startClip = window?.bounds ?? null;
    startPath = [...resolved.path];
  }
  const elements: ElementTarget[] = [];
  let textSize = 0;
  let visited = 0;
  let matched = 0;
  let offscreen = 0;
  let truncated = false;
  let more = false;
  let sawWebContent = false;
  let sawWebPress = false;
  const visit = async (
    element: Element,
    path: number[],
    depth: number,
    walkDepth: number,
    clip: Rect | null,
    context: readonly string[],
    inWeb: boolean,
  ): Promise<void> => {
    if (more || truncated) return;
    if (
      visited >= MAX_VISITED ||
      walkDepth > MAX_DEPTH ||
      performance.now() - started > WALK_BUDGET_MS
    ) {
      truncated = true;
      return;
    }
    visited++;
    if (element.pid !== null && element.pid !== app.pid) return;
    // xa11y lists the application as its own child when it has no windows
    // (for example while the screen is locked); never walk into that cycle.
    if (walkDepth > 0 && element.role === "application") return;
    // Never return password values, names, or descendants to the agent.
    if (secure(element)) return;
    if (element.role === "web_area") sawWebContent = true;
    if (inWeb && element.actions.includes("press")) sawWebPress = true;
    const bounds = element.bounds;
    const hidden = isOffscreen(bounds, clip);
    if (hidden && !options.includeOffscreen) {
      offscreen++;
      return;
    }
    const name = element.name;
    const value = clippedValue(element);
    const description = element.description?.slice(0, 500) ?? null;
    const anonymous =
      element.role !== "application" &&
      isAnonymousContainer({
        role: element.role,
        name,
        value,
        description,
        actions: element.actions,
      });
    const wanted =
      !anonymous &&
      element.role !== "application" &&
      (!filtering ||
        ((roles === undefined || roles.has(element.role)) &&
          matchesQuery(terms, { name, value, description })));
    if (wanted && matched++ >= options.offset) {
      if (elements.length >= options.limit) {
        more = true;
        return;
      }
      textSize += (name?.length ?? 0) + (value?.length ?? 0) + (description?.length ?? 0);
      if (textSize > MAX_TEXT) {
        // The next page starts at this element; one too big alone can only be cut.
        if (elements.length) more = true;
        else truncated = true;
        return;
      }
      elements.push({
        ref: elements.length + 1,
        role: element.role,
        name,
        value,
        description,
        enabled: element.enabled,
        editable: element.editable,
        actions: element.actions,
        states: hidden ? [...elementStates(element), "offscreen"] : elementStates(element),
        depth: filtering ? 0 : depth,
        path,
        stableId: element.stableId,
        bounds,
        ...(filtering && context.length ? { context: context.slice(-2) } : {}),
      });
    }
    const nextClip = childClip(String(element.raw.ax_role ?? ""), bounds, clip);
    const nextContext =
      name && element.role !== "static_text" && element.role !== "application"
        ? [...context, name.slice(0, 60)]
        : context;
    const children = await element.children();
    for (const [index, child] of children.entries()) {
      if (more || truncated) break;
      await visit(
        child,
        [...path, index],
        wanted || (!filtering && !anonymous) ? depth + 1 : depth,
        walkDepth + 1,
        nextClip,
        nextContext,
        inWeb || element.role === "web_area",
      );
    }
  };
  await visit(start, startPath, 0, 0, startClip, [], false);
  // Chromium and WebKit list press and the other actions of web elements only
  // for an assistive app that asked for their enhanced interface. Ask once,
  // then walk again while they rebuild the tree.
  if (
    sawWebContent &&
    !sawWebPress &&
    !truncated &&
    !more &&
    !native.webAccessibilityEnabled(app.pid)
  ) {
    native.enableWebAccessibility(app.pid);
    await NodeTimersPromises.setTimeout(400);
    elements.length = 0;
    textSize = visited = matched = offscreen = 0;
    await visit(start, startPath, 0, 0, startClip, [], false);
  }
  const menus = options.root
    ? undefined
    : agentMenuBar(native.menuBar(app.pid)).flatMap((item) => (item.title ? [item.title] : []));
  const frontmost = native.frontmostPid() === app.pid;
  let image: NativeSnapshot["image"];
  if (request.includeImage) {
    stage("capture");
    const captured = await captureWindow(native, app, window, options.root !== undefined);
    if ("ok" in captured) return captured;
    image = captured;
  }
  return {
    ok: true,
    snapshot: {
      app: app.name,
      pid: app.pid,
      elements,
      truncated,
      offscreen,
      frontmost,
      ...(more ? { nextOffset: options.offset + elements.length } : {}),
      ...(menus?.length ? { menus } : {}),
      ...(image ? { image } : {}),
    },
  };
}

/** PNG dimensions from its IHDR chunk. */
const pngSize = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

/**
 * Captures one window by its window-server id. This works while the window is
 * behind other apps' windows and never includes them.
 */
async function captureWindow(
  native: MacNative,
  app: App & { pid: number },
  window: Element | undefined,
  rooted: boolean,
): Promise<NonNullable<NativeSnapshot["image"]> | WorkerResponse> {
  if (!native.canCaptureScreen())
    return {
      ok: false,
      code: "permissions",
      detail: { stage: "capture", reason: "screen_recording_permission" },
    };
  // A rooted snapshot's pixels must show the root's own window, never another one.
  const target = rooted
    ? (window?.bounds ?? null)
    : (window?.bounds ?? (await app.children()).find(isWindow)?.bounds ?? null);
  const windows = native.windows(app.pid).filter((item) => item.layer === 0);
  const match =
    (target &&
      windows.find(
        (item) =>
          Math.abs(item.bounds.x - target.x) < 2 &&
          Math.abs(item.bounds.y - target.y) < 2 &&
          Math.abs(item.bounds.width - target.width) < 2 &&
          Math.abs(item.bounds.height - target.height) < 2,
      )) ||
    (rooted || window
      ? undefined
      : windows.find((item) => item.bounds.width >= 100 && item.bounds.height >= 100));
  if (!match) return { ok: false, code: "capture_requires_foreground" };
  const file = NodePath.join(NodeOS.tmpdir(), captureFileName(process.pid, match.id));
  try {
    // Retina captures are twice the window's point size; models need far less.
    const written = await native
      .windowPng(match.id, MAX_IMAGE_SIDE, file, NATIVE_CAPTURE_TIMEOUT_MS)
      .catch(() => undefined);
    if (!written) {
      await execFile("/usr/sbin/screencapture", ["-x", "-o", "-t", "png", `-l${match.id}`, file], {
        timeout: 5_000,
      });
    }
    let png = await NodeFSP.readFile(file);
    let size = pngSize(png);
    if (Math.max(size.width, size.height) > MAX_IMAGE_SIDE) {
      await execFile("/usr/bin/sips", ["-Z", String(MAX_IMAGE_SIDE), file], { timeout: 5_000 });
      png = await NodeFSP.readFile(file);
      size = pngSize(png);
    }
    if (png.length > 8 * 1024 * 1024) return { ok: false, code: "failed" };
    return {
      data: png.toString("base64"),
      mimeType: "image/png",
      ...size,
      window: { id: match.id, bounds: match.bounds },
    };
  } finally {
    await NodeFSP.rm(file, { force: true });
  }
}

// Agents write menu titles with straight quotes and spaces; macOS menus use typographic ones.
const menuTitle = (title: string | null) =>
  (title ?? "")
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(\.\.\.|…)$/, "")
    .trim()
    .toLowerCase();

/**
 * The menu bar an agent may use. The Apple menu runs system commands (System
 * Settings, Force Quit, Log Out, Lock Screen) and the application menu's
 * submenus (Services) run other apps, so neither is reachable from an
 * allowlisted app. AppKit always puts those two menus first.
 */
export function agentMenuBar(bar: readonly MenuItem[]): MenuItem[] {
  const [, application, ...rest] = bar;
  if (!application) return [];
  return [
    {
      ...application,
      children: () => application.children().filter((item) => !item.hasSubmenu()),
    },
    ...rest,
  ];
}

/** The menus agentMenuBar withholds, whose shortcuts must not be sent as keys either. */
export function systemMenus(bar: readonly MenuItem[]): MenuItem[] {
  const [apple, application] = bar;
  return [
    ...(apple ? [apple] : []),
    ...(application ? application.children().filter((item) => item.hasSubmenu()) : []),
  ];
}

/** The enabled item within two levels below `items` whose key equivalent is `character` with `mask`. */
export function findShortcut(
  items: readonly MenuItem[],
  character: string,
  mask: number,
  depth = 0,
): MenuItem | undefined {
  for (const item of items) {
    if (item.enabled && item.shortcut?.character === character && item.shortcut.mask === mask)
      return item;
    if (depth < 2) {
      const found = findShortcut(item.children(), character, mask, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

/** The item at `path` in an agent's menu bar, or why the path stopped. */
export function menuPathItem(
  bar: readonly MenuItem[],
  path: readonly string[],
): MenuItem | Extract<WorkerResponse, { ok: false }> {
  let items = bar;
  for (const [index, title] of path.entries()) {
    const item = items.find((candidate) => menuTitle(candidate.title) === menuTitle(title));
    if (index === path.length - 1 && item && !item.enabled)
      return { ok: false, code: "menu_item_disabled" };
    if (!item)
      return {
        ok: false,
        code: "menu_not_found",
        available: items
          .flatMap((candidate) =>
            candidate.title && candidate.enabled ? [candidate.title.slice(0, 80)] : [],
          )
          .slice(0, 40),
      };
    if (index === path.length - 1) return item;
    items = item.children();
  }
  return { ok: false, code: "menu_not_found" };
}

function pressMenuPath(native: MacNative, pid: number, path: readonly string[]): WorkerResponse {
  const item = menuPathItem(agentMenuBar(native.menuBar(pid)), path);
  if ("ok" in item) return item;
  return item.press() ? { ok: true, via: "menu" } : { ok: false, code: "failed" };
}

const TAB = parseKeyChord("tab")!.keyCode;
const ESCAPE = parseKeyChord("escape")!.keyCode;

/** Escape, Tab and Shift+Tab, the keys that leave a password field without typing into it. */
function leavesField(chord: KeyChord) {
  const modifiers = chord.modifiers.join("+");
  return (
    (chord.keyCode === TAB && (modifiers === "" || modifiers === "shift")) ||
    (chord.keyCode === ESCAPE && modifiers === "")
  );
}

// Apps take a moment to move focus after a posted Tab or Return; a background AppKit app took
// up to 85 ms.
const FOCUS_SETTLE_MS = 100;
let lastInputAt = 0;

/** Whether a password field has focus, once input posted a moment ago has moved it. */
async function passwordFocused(native: MacNative, pid: number) {
  const wait = lastInputAt + FOCUS_SETTLE_MS - performance.now();
  if (wait > 0) await NodeTimersPromises.setTimeout(wait);
  return native.focusedIsSecure(pid);
}

async function pressKey(
  native: MacNative,
  pid: number,
  action: Extract<ComputerAction, { kind: "key" }>,
): Promise<WorkerResponse> {
  const chord = parseKeyChord(action.key);
  if (!chord) return { ok: false, code: "unsupported_action" };
  // Focus can stay on a password field when a step names another control.
  const guarded = !leavesField(chord);
  if (guarded && (await passwordFocused(native, pid))) return { ok: false, code: "password_field" };
  if (isShortcut(chord) && chord.character) {
    const bar = native.menuBar(pid);
    const mask = menuModifierMask(chord);
    // Posted keys still reach the Apple and Services menus (shift+cmd+q logs out).
    if (findShortcut(systemMenus(bar), chord.character, mask))
      return { ok: false, code: "unsupported_action" };
    // Background AppKit apps ignore posted command shortcuts, but their menu
    // items still run through accessibility. Shortcuts with no menu item fall
    // through to key events, which web and Electron content does handle.
    if (native.frontmostPid() !== pid) {
      const item = findShortcut(agentMenuBar(bar), chord.character, mask);
      if (item) {
        for (let index = 0; index < (action.repeat ?? 1); index++)
          if (!item.press()) return { ok: false, code: "failed" };
        return { ok: true, via: "menu" };
      }
    }
  }
  let flags = 0;
  for (const modifier of chord.modifiers) {
    flags |= parseKeyChord(`${modifier}+a`)!.flags;
    native.postKey(pid, modifierKeyCode(modifier), true, flags);
  }
  try {
    for (let index = 0; index < (action.repeat ?? 1); index++) {
      // A press can move focus into a password field, so the next one checks again.
      if (index > 0 && guarded) {
        lastInputAt = performance.now();
        if (await passwordFocused(native, pid)) return { ok: false, code: "password_field" };
      }
      native.postKey(pid, chord.keyCode, true, chord.flags);
      native.postKey(pid, chord.keyCode, false, chord.flags);
      await NodeTimersPromises.setTimeout(8);
    }
  } finally {
    for (const modifier of chord.modifiers.toReversed()) {
      flags &= ~parseKeyChord(`${modifier}+a`)!.flags;
      native.postKey(pid, modifierKeyCode(modifier), false, flags);
    }
  }
  return { ok: true, via: "keyboard_event" };
}

const within = (point: Point, rect: Rect) =>
  point.x >= rect.x &&
  point.y >= rect.y &&
  point.x < rect.x + rect.width &&
  point.y < rect.y + rect.height;
const asPoint = (tuple: readonly [number, number] | undefined): Point | undefined =>
  tuple && { x: tuple[0], y: tuple[1] };

// How long a background app gets to process a posted activation before the
// input that must not raise its window, and the input before the deactivation.
const ACTIVATION_SETTLE_MS = 150;

/**
 * Runs `post` while a background app believes it is active with `window` as key, then tells it it
 * is inactive again: a press to a believed-inactive app raises its window, Chromium drops mouse
 * moves unless its window is key, and keys go to the key window even when accessibility focused an
 * element in another. The front app is never told anything.
 */
async function whileActive<A>(
  native: MacNative,
  pid: number,
  window: PointerWindow | undefined,
  post: () => Promise<A>,
): Promise<A> {
  const activate = window !== undefined && native.frontmostPid() !== pid;
  try {
    if (activate) {
      native.postActivation(pid, window, true);
      native.postKeyWindowClick(pid, window);
      await NodeTimersPromises.setTimeout(ACTIVATION_SETTLE_MS);
    }
    return await post();
  } finally {
    if (activate) {
      await NodeTimersPromises.setTimeout(ACTIVATION_SETTLE_MS);
      native.postActivation(pid, window, false);
    }
  }
}

/** Posts pointer transitions to the app one by one, pacing them as a person would. */
const postTransitions = (
  native: MacNative,
  pid: number,
  window: PointerWindow,
  transitions: readonly Transition[],
) =>
  whileActive(native, pid, window, async () => {
    for (const [index, transition] of transitions.entries()) {
      if (index > 0) await NodeTimersPromises.setTimeout(transition.kind === "drag" ? 16 : 40);
      native.postMouse(pid, window, transition.point, transition);
    }
  });

/**
 * The window to make key before posting keys to an element of `window`, or
 * undefined when the app already sends keys there. Making a window key takes
 * a click, which would also close a popover or menu the app has open.
 */
const keyWindowFor = (native: MacNative, pid: number, window: Element | undefined) => {
  const bounds = window?.bounds;
  if (!bounds || window.active) return undefined;
  const centre = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  return windowFor(native.windows(pid), bounds, centre);
};

/**
 * Delivers a pointer-only step on an element to the app in the background:
 * through the pressable element at the point for a single left click, else as
 * pointer events posted to the app and addressed to `window`. The app stays
 * where it is and the user's pointer never moves.
 */
async function postPointer(
  native: MacNative,
  pid: number,
  window: PointerWindow,
  point: Point,
  action:
    | { readonly kind: "move" }
    | { readonly kind: "click"; readonly button: "left" | "right"; readonly count: 1 | 2 }
    | { readonly kind: "scroll"; readonly dx: number; readonly dy: number },
  pressFirst = true,
): Promise<WorkerResponse> {
  if (
    pressFirst &&
    action.kind === "click" &&
    action.button === "left" &&
    action.count === 1 &&
    native.pressAt(pid, point)
  )
    return { ok: true, via: "accessibility" };
  if (action.kind === "scroll") {
    native.postMouse(pid, window, point, { kind: "move", button: "left", clickState: 0 });
    native.postScroll(pid, window, point, wheelDeltas(action.dx, action.dy));
    return { ok: true, via: "pointer_event" };
  }
  await postTransitions(
    native,
    pid,
    window,
    action.kind === "click"
      ? clickTransitions(point, action.button, action.count)
      : [{ kind: "move", button: "left", clickState: 0, point }],
  );
  return { ok: true, via: "pointer_event" };
}

/**
 * Runs real pointer input at `points` only when the app is already frontmost
 * and owns every target point.
 */
async function runPointer(
  xa11y: Xa11y,
  native: MacNative,
  request: Extract<WorkerRequest, { kind: "action" }>,
  points: readonly Point[],
  gesture: (input: ReturnType<Xa11y["inputSim"]>) => Promise<void>,
): Promise<WorkerResponse> {
  const lead = points[0];
  const owned = () => points.every((point) => native.pidAt([point.x, point.y]) === request.pid);
  if (!lead || native.frontmostPid() !== request.pid || !owned())
    return { ok: false, code: "input_requires_foreground" };
  const input = xa11y.inputSim();
  await input.moveTo([lead.x, lead.y]);
  await NodeTimersPromises.setTimeout(POINTER_LEAD_MS);
  if (native.frontmostPid() !== request.pid || !owned())
    return { ok: false, code: "input_requires_foreground" };
  const action = request.action;
  const release =
    action.kind === "click" || action.kind === "click_at"
      ? { button: action.button, count: action.count }
      : action.kind === "drag"
        ? { button: "left" as const, count: 1 }
        : undefined;
  const before = release && native.pointerReleaseCount(release.button);
  await gesture(input);
  // xa11y resolves after posting events, before macOS delivers them; wait for mouse-up.
  if (release && before !== undefined) {
    const deadline = performance.now() + 1_000;
    while ((native.pointerReleaseCount(release.button) - before) >>> 0 < release.count) {
      if (performance.now() >= deadline) throw new Error("Pointer release was not delivered");
      await NodeTimersPromises.setTimeout(10);
    }
  }
  return { ok: true, via: "pointer" };
}

/** click_at, move_at and drag: pointer gestures between capture pixels and elements. */
async function pointerGesture(
  xa11y: Xa11y,
  native: MacNative,
  app: App & { pid: number },
  request: Extract<WorkerRequest, { kind: "action" }>,
  source: Resolved | undefined,
): Promise<WorkerResponse> {
  const { action, screen } = request;
  if (action.kind !== "click_at" && action.kind !== "move_at" && action.kind !== "drag")
    return { ok: false, code: "unsupported_action" };
  let window = source?.window;
  let captured: PointerWindow | undefined;
  if (screen) {
    // Capture pixels are only meaningful while the window has not moved or resized.
    const live = native.windows(app.pid).find((item) => item.id === screen.window.id);
    if (!live || !sameWindowBounds(live.bounds, screen.window.bounds))
      return { ok: false, code: "target_changed" };
    for (const point of [screen.from, screen.to])
      if (point && !within(point, live.bounds)) return { ok: false, code: "target_changed" };
    captured = { id: live.id, bounds: live.bounds };
    window ??= (await app.children()).find(
      (item) => isWindow(item) && !!item.bounds && sameWindowBounds(item.bounds, live.bounds),
    );
  }
  if (action.kind !== "drag") {
    const at = screen?.to;
    if (!at) return { ok: false, code: "unsupported_action" };
    if (!action.foreground) {
      const target = captured ?? windowFor(native.windows(app.pid), window?.bounds ?? null, at);
      if (!target) return { ok: false, code: "input_requires_foreground" };
      // Never an accessibility press: it would land at the element's centre, not the point.
      await postTransitions(
        native,
        app.pid,
        target,
        action.kind === "click_at"
          ? clickTransitions(at, action.button, action.count)
          : [{ kind: "move", button: "left", clickState: 0, point: at }],
      );
      return { ok: true, via: "pointer_event" };
    }
    return runPointer(xa11y, native, request, [at], async (input) => {
      if (action.kind === "click_at")
        await input.click([at.x, at.y], { button: action.button, count: action.count });
    });
  }
  const from = source
    ? asPoint(pointerTarget(source.element.bounds, source.window?.bounds ?? null))
    : screen?.from;
  let to = screen?.to;
  let dropWindow: Element | undefined;
  if (request.drop) {
    const drop = await resolve(app, request.drop);
    if (
      !drop ||
      secure(drop.element) ||
      (drop.element.pid !== null && drop.element.pid !== app.pid)
    )
      return { ok: false, code: "target_changed" };
    to = asPoint(pointerTarget(drop.element.bounds, drop.window?.bounds ?? null));
    dropWindow = drop.window;
  }
  if (!from || !to) return { ok: false, code: "input_requires_foreground" };
  if (!action.foreground) {
    const windows = native.windows(app.pid);
    const target = captured ?? windowFor(windows, window?.bounds ?? null, from);
    // Posted events are all addressed to one window, so a drag that starts or drops in
    // another needs real input.
    if (
      !target ||
      !within(from, target.bounds) ||
      (source && windowFor(windows, source.window?.bounds ?? null, from)?.id !== target.id) ||
      (request.drop && windowFor(windows, dropWindow?.bounds ?? null, to)?.id !== target.id)
    )
      return { ok: false, code: "input_requires_foreground" };
    await postTransitions(native, app.pid, target, dragTransitions(from, to));
    return { ok: true, via: "pointer_event" };
  }
  return runPointer(xa11y, native, request, [from, to], async () => {
    let at = from;
    native.postDrag(at, "down");
    try {
      for (let step = 1; step <= 25; step++) {
        await NodeTimersPromises.setTimeout(16);
        at = {
          x: from.x + ((to.x - from.x) * step) / 25,
          y: from.y + ((to.y - from.y) * step) / 25,
        };
        native.postDrag(at, "move");
      }
    } finally {
      native.postDrag(at, "up");
    }
  });
}

/** Focuses `element` before keys are posted; a failure stops the step so keys never reach another field. */
async function focusElement(element: Element): Promise<void> {
  if (element.focused) return;
  await element.focus();
  await NodeTimersPromises.setTimeout(40);
}

/**
 * A text element's value as the app reports it now. Element getters keep what
 * was read when the element was found; only navigating reads the app again.
 */
async function liveValue(element: Element, target: ElementTarget): Promise<string | null> {
  const parent = await element.parent().catch(() => null);
  const siblings = parent ? await parent.children().catch(() => []) : [];
  // The field may have been found somewhere new, so match its bounds as found.
  const found = { ...target, bounds: element.bounds };
  return siblings.find((sibling) => identityMatches(sibling, found))?.value ?? null;
}

/**
 * Whether a type step changed a field that read `before` and now reads
 * `after`. A value the app does not report cannot be checked, so it counts.
 * Keys that replace `selected` with the same text leave the value as it was.
 */
export function typeTookEffect(
  before: string | null,
  after: string | null,
  text: string,
  replace: boolean,
  selected: string | null = null,
): boolean {
  if (after === null) return true;
  if (replace ? after === text : text === "" || selected === text) return true;
  return after !== before;
}

/**
 * The field's value once typed input has shown up and held still for a poll.
 * Apps take posted keys at their own pace, so long text keeps arriving after
 * the first change.
 */
async function valueAfterTyping(element: Element, target: ElementTarget, before: string | null) {
  let value = await liveValue(element, target);
  for (
    let waited = 0;
    waited < (value === before ? TYPE_SETTLE_MS : TYPE_TIMEOUT_MS);
    waited += 50
  ) {
    await NodeTimersPromises.setTimeout(50);
    const next = await liveValue(element, target);
    if (next === value && next !== before) return next;
    value = next;
  }
  return value;
}

// Characters that can move focus to the next field: Tab, Return and back-tab.
const MOVES_FOCUS = new Set(["\t", "\n", "\r", "\u0019"]);

/**
 * Posts `text` to the app's focused element as one key press per character. Stops where a
 * password field has focus: "refused" before any character, "stopped" after some.
 */
async function postText(native: MacNative, pid: number, text: string) {
  if (await passwordFocused(native, pid)) return "refused";
  const characters = [...text];
  for (const [index, character] of characters.entries()) {
    const key = textKey(character);
    native.postKey(pid, key.keyCode, true, 0, key.text);
    native.postKey(pid, key.keyCode, false, 0, key.text);
    if (MOVES_FOCUS.has(character) && index < characters.length - 1) {
      lastInputAt = performance.now();
      if (await passwordFocused(native, pid)) return "stopped";
    }
  }
  return "typed";
}

/**
 * Replacing sets the value through accessibility. Inserting types real keys,
 * which web apps need to see, and falls back to inserting through
 * accessibility when the app ignores them. Text that never arrived fails.
 */
async function typeText(
  native: MacNative,
  pid: number,
  { element, window }: Resolved,
  target: ElementTarget,
  action: Extract<ComputerAction, { kind: "type" }>,
): Promise<WorkerResponse> {
  const before = element.value;
  const took = async (selected: string | null = null) =>
    typeTookEffect(
      before,
      await valueAfterTyping(element, target, before),
      action.text,
      action.replace,
      selected,
    );
  if (action.replace) {
    await element.setValue(action.text);
    return (await took()) ? { ok: true, via: "accessibility" } : { ok: false, code: "failed" };
  }
  const keyed = await whileActive(native, pid, keyWindowFor(native, pid, window), async () => {
    await focusElement(element);
    // Focus can stay on another field, so trust a selection only where the target's value is.
    const focus = native.focusedText(pid);
    const selected = focus?.value === before ? focus.selected : null;
    const posted = await postText(native, pid, action.text);
    return posted === "typed" ? took(selected) : posted;
  });
  // Falling back would insert the rest of the text, past where a password field took focus.
  if (keyed === "stopped") return { ok: false, code: "password_field" };
  if (keyed === true) return { ok: true, via: "keyboard_event" };
  await element.typeText(action.text);
  return (await took()) ? { ok: true, via: "accessibility" } : { ok: false, code: "failed" };
}

async function act(
  xa11y: Xa11y,
  native: MacNative,
  app: App & { pid: number },
  request: Extract<WorkerRequest, { kind: "action" }>,
): Promise<WorkerResponse> {
  const { action } = request;
  if (action.kind === "wait") return { ok: true };
  if (action.kind === "menu") return pressMenuPath(native, app.pid, action.path);
  let resolved: Resolved | undefined;
  if (request.target) {
    resolved = await resolve(app, request.target);
    if (
      !resolved ||
      secure(resolved.element) ||
      !resolved.element.enabled ||
      (resolved.element.pid !== null && resolved.element.pid !== app.pid)
    )
      return { ok: false, code: "target_changed" };
  }
  if (action.kind === "key") {
    const target = resolved;
    if (!target) return pressKey(native, app.pid, action);
    return whileActive(native, app.pid, keyWindowFor(native, app.pid, target.window), async () => {
      await focusElement(target.element);
      return pressKey(native, app.pid, action);
    });
  }
  if (action.kind === "type" && !request.target) {
    // Like press: keys go to whatever has focus. A value can only be replaced on a target.
    if (action.replace) return { ok: false, code: "unsupported_action" };
    return (await postText(native, app.pid, action.text)) === "typed"
      ? { ok: true, via: "keyboard_event" }
      : { ok: false, code: "password_field" };
  }
  if (action.kind === "click_at" || action.kind === "move_at" || action.kind === "drag")
    return pointerGesture(xa11y, native, app, request, resolved);
  if (!resolved) return { ok: false, code: "target_changed" };
  const { element, window } = resolved;
  if (action.kind === "type") {
    if (!request.target || (action.replace && !element.editable))
      return { ok: false, code: "unsupported_action" };
    if (!element.editable) {
      // Some fields, such as Slack's search box, take keys but not accessibility text.
      const posted = await whileActive(
        native,
        app.pid,
        keyWindowFor(native, app.pid, window),
        async () => {
          await focusElement(element);
          return postText(native, app.pid, action.text);
        },
      );
      return posted === "typed"
        ? { ok: true, via: "keyboard_event" }
        : { ok: false, code: "password_field" };
    }
    return typeText(native, app.pid, resolved, request.target, action);
  }
  // foreground: true asks for the real pointer, so it skips accessibility shortcuts.
  const foreground = "foreground" in action && action.foreground === true;
  const inWeb = clickNeedsPointer(action, element.role, true)
    ? await insideWebArea(element)
    : undefined;
  const pointerOnly = inWeb === true;
  if (
    action.kind === "click" &&
    action.button === "left" &&
    action.count === 1 &&
    !foreground &&
    !pointerOnly
  ) {
    const row = await rowToSelect(element, inWeb);
    if (row) {
      try {
        await row.select();
        return { ok: true, via: "accessibility" };
      } catch {
        // A row xa11y cannot select still gets the press or posted click below.
      }
    }
  }
  if (action.kind === "perform" && action.action === "open") {
    const opened = await openFromFileDialog(element);
    if (opened) return opened;
  }
  const background =
    foreground || pointerOnly ? undefined : backgroundAction(action, element.actions);
  if (background) {
    await element.performAction(background);
    return { ok: true, via: "accessibility" };
  }
  if (action.kind === "scroll" && !foreground) {
    // Scroll views usually own the page actions; walk up from the element.
    const name = scrollPageAction(action.dx, action.dy);
    let ancestor = await element.parent();
    for (let level = 0; ancestor && level < 8; level++) {
      if (ancestor.actions.includes(name)) {
        await ancestor.performAction(name);
        return { ok: true, via: "accessibility" };
      }
      ancestor = await ancestor.parent();
    }
  }
  if (action.kind === "press" || action.kind === "perform")
    return { ok: false, code: "unsupported_action" };
  // A posted click needs the item on screen; sidebars clip or scroll away most of theirs.
  // Element properties are a snapshot, so read the item again after scrolling it into view.
  let shown = resolved;
  if (
    request.target &&
    ((element.bounds?.height ?? 0) < 8 || request.target.states.includes("offscreen")) &&
    element.actions.includes("scroll_to_visible")
  ) {
    await element.performAction("scroll_to_visible");
    await NodeTimersPromises.setTimeout(150);
    const live =
      (await reread(app, request.target, resolved.path)) ?? (await resolve(app, request.target));
    if (!live) return { ok: false, code: "target_changed" };
    shown = live;
  }
  const point = pointerTarget(shown.element.bounds, shown.window?.bounds ?? null);
  if (!point) return { ok: false, code: "input_requires_foreground" };
  if (!action.foreground) {
    const at = { x: point[0], y: point[1] };
    const target = windowFor(native.windows(app.pid), shown.window?.bounds ?? null, at);
    if (!target) return { ok: false, code: "input_requires_foreground" };
    return postPointer(native, app.pid, target, at, action, !pointerOnly);
  }
  // Real pointer input moves the user's cursor and lands on whatever window is
  // on top, so it runs only when the app is frontmost and owns the target point.
  return runPointer(xa11y, native, request, [{ x: point[0], y: point[1] }], async (input) => {
    if (action.kind === "click")
      await input.click(point, { button: action.button, count: action.count });
    else if (action.kind === "scroll") await input.scroll(point, action.dx, action.dy);
  });
}

async function watchByName(focus: FocusGuard, name: string): Promise<void> {
  const [pid] = await pidsNamed(name);
  if (pid !== undefined) focus.watch(pid);
}

async function openApp(
  App: Xa11y["App"],
  request: Extract<WorkerRequest, { kind: "open" }>,
  focus: FocusGuard,
): Promise<WorkerResponse> {
  // A running app may come forward as soon as it gets the reopen event.
  if (!request.activate) await watchByName(focus, request.app);
  // -g asks LaunchServices not to bring the app forward. Some apps still
  // activate themselves when they finish launching; the focus guard sends
  // them back.
  const launched = await execFile(
    "/usr/bin/open",
    request.activate ? ["-a", request.app] : ["-g", "-a", request.app],
    { timeout: 10_000 },
  ).then(
    () => true,
    () => false,
  );
  if (!launched) return { ok: false, code: "app_not_running" };
  if (!request.activate) await watchByName(focus, request.app);
  for (let attempt = 0; attempt < 40; attempt++) {
    const app = await appByName(App, request.app);
    if (app && app.pid !== null) focus.watch(app.pid);
    // A launching app is listed before its first window exists.
    if (app && (attempt >= 16 || (await app.children()).length > 0)) {
      await focus.settle(OPEN_SETTLE_MS);
      return { ok: true, via: "launch_services" };
    }
    await NodeTimersPromises.setTimeout(250);
  }
  return { ok: false, code: "app_not_running" };
}

let nativeLibrary: Promise<MacNative> | undefined;

async function execute(
  request: WorkerRequest,
  stage: (value: FailureStage) => void,
  focusGuard: (native: MacNative) => FocusGuard,
): Promise<WorkerResponse> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This isolated CLI worker runs before an Effect runtime exists.
  if (process.platform !== "darwin") return { ok: false, code: "unavailable" };
  stage("load");
  const xa11y = requireNative("@crowecawcaw/xa11y") as Xa11y;
  const { App } = xa11y;
  const native = await (nativeLibrary ??= loadMacNative());
  if (request.kind === "permissions")
    return {
      ok: true,
      permissions: {
        accessibility: native.isAccessibilityTrusted(),
        screenRecording: native.canCaptureScreen(),
      },
    };
  const focus = focusGuard(native);
  const guarding = focusGuardFor(request);
  if (guarding === "disarm") focus.disarm();
  if (guarding === "arm") focus.arm();
  try {
    stage("app_lookup");
    if (request.kind === "open") return await openApp(App, request, focus);
    const app =
      request.kind === "snapshot"
        ? await appByName(App, request.app)
        : await App.byPid(request.pid, { timeout: 0 });
    if (!app) return { ok: false, code: "app_not_running" };
    if (app.name !== request.app || app.pid === null) return { ok: false, code: "target_changed" };
    const attached = app as App & { pid: number };
    focus.watch(attached.pid);
    if (request.kind === "action") {
      stage("action");
      try {
        return await act(xa11y, native, attached, request);
      } finally {
        lastInputAt = performance.now();
      }
    }
    stage("element_tree");
    return await takeSnapshot(native, attached, request, stage);
  } finally {
    focus.finish();
  }
}

/**
 * Why a helper command such as screencapture failed, with its stderr on one
 * line, paths replaced and truncated. Only these commands' own output is
 * relayed; native accessibility errors can carry app text.
 */
function commandFailure(cause: unknown) {
  if (
    !(cause instanceof Error) ||
    !("cmd" in cause) ||
    !("stderr" in cause) ||
    typeof cause.stderr !== "string"
  )
    return undefined;
  const output = cause.stderr
    .replace(/\S*\/\S*/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return {
    reason:
      "killed" in cause && cause.killed === true
        ? ("timeout" as const)
        : ("command_failed" as const),
    ...(output ? { output } : {}),
  };
}

export function nativeFailure(cause: unknown, stage?: FailureStage): WorkerResponse {
  // xa11y stores provider initialization errors as strings, then wraps them
  // in PlatformError. Match only its fixed permission prefix, never relay it.
  const wrappedPermission =
    cause instanceof Error &&
    cause.name === "PlatformError" &&
    cause.message.startsWith("Platform error (-1): Permission denied: ");
  return {
    ok: false,
    code:
      cause instanceof Error &&
      (wrappedPermission ||
        cause.name === "PermissionDeniedError" ||
        cause.name === "AccessibilityNotEnabledError" ||
        // xa11y wraps methods, but native property getters can still throw tags.
        /^XA11Y_(PERMISSION_DENIED|ACCESSIBILITY_NOT_ENABLED):/.test(cause.message))
        ? "permissions"
        : "failed",
    ...(stage
      ? {
          detail: {
            stage,
            reason:
              cause instanceof Error &&
              cause.message.includes("Enable Screen Recording in System Settings")
                ? ("screen_recording_permission" as const)
                : cause instanceof Error &&
                    cause.message.includes("Enable Accessibility in System Settings")
                  ? ("accessibility_permission" as const)
                  : cause instanceof TypeError
                    ? ("type_error" as const)
                    : cause instanceof Error && "code" in cause && cause.code === "InvalidArg"
                      ? ("invalid_argument" as const)
                      : cause instanceof Error && cause.name === "TimeoutError"
                        ? ("timeout" as const)
                        : cause instanceof Error &&
                            /^(XA11yError|PlatformError|SelectorNotMatchedError)$/.test(cause.name)
                          ? ("native_error" as const)
                          : ("unknown" as const),
            ...commandFailure(cause),
          },
        }
      : {}),
  };
}

/**
 * Loads the native libraries while a started worker waits for its first request, then reads
 * the Dock's application element once: xa11y's first read of any app costs 60-80 ms, and the
 * Dock always answers and holds no user data.
 */
function preload() {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This isolated CLI worker runs before an Effect runtime exists.
  if (process.platform !== "darwin") return;
  // A failed load fails the first request instead, as it would without the preload.
  (nativeLibrary ??= loadMacNative()).catch(() => undefined);
  Promise.all([
    Promise.resolve().then(() => requireNative("@crowecawcaw/xa11y") as Xa11y),
    execFile("/usr/bin/pgrep", ["-x", "-U", String(process.getuid?.() ?? ""), "Dock"]),
  ])
    .then(([xa11y, { stdout }]) => {
      const dock = Number.parseInt(stdout, 10);
      return Number.isInteger(dock) ? xa11y.App.byPid(dock, { timeout: 0 }) : undefined;
    })
    .catch(() => undefined);
}

export async function runComputerUseWorker(session = false): Promise<void> {
  if (session) preload();
  let previousWasAction = false;
  // One guard per session, so it keeps watching between the steps of a batch.
  let guard: FocusGuard | undefined;
  const focusGuard = (native: MacNative) => (guard ??= makeFocusGuard(native));
  const respond = async (raw: string) => {
    let response: WorkerResponse;
    let stage: FailureStage = "request";
    try {
      const request = decodeRequest(raw);
      // AX writes can return before the app handles its events. Yield before the
      // final observation instead of depending on another process starting up.
      if (previousWasAction && request.kind === "snapshot") await NodeTimersPromises.setTimeout(75);
      previousWasAction = request.kind === "action";
      response = await execute(
        request,
        (value) => {
          stage = value;
        },
        focusGuard,
      );
    } catch (cause) {
      response = nativeFailure(cause, stage);
    }
    if (guard?.takeSentBack()) response = { ...response, sentBack: true };
    process.stdout.write(JSON.stringify(response) + (session ? "\n" : ""));
  };
  process.stdin.setEncoding("utf8");
  try {
    let raw = "";
    let requests = 0;
    for await (const chunk of process.stdin) {
      raw += String(chunk);
      if (session) {
        let newline: number;
        while ((newline = raw.indexOf("\n")) !== -1) {
          if (Buffer.byteLength(raw.slice(0, newline)) > MAX_REQUEST_BYTES || ++requests > 64)
            return;
          await respond(raw.slice(0, newline));
          raw = raw.slice(newline + 1);
        }
      }
      if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) {
        await respond("");
        return;
      }
    }
    if (!session) await respond(raw);
  } finally {
    guard?.disarm();
  }
}
