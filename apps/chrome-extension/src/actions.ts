import type { ChromeAction, ChromeActOutcome } from "@t3tools/contracts";

import { type AXNode, secondaryActions } from "./axTree.ts";
import { ChromeFailure, DialogOpen, SiteChanged } from "./tabs.ts";

/** One tab's DevTools session, so actions run the same against Chrome or a test double. */
export interface Driver {
  readonly send: <T = unknown>(method: string, params?: object) => Promise<T>;
  readonly pause: (ms: number) => Promise<void>;
  /** macOS routes editing shortcuts through menu commands that DevTools key events skip. */
  readonly mac: boolean;
}

export interface PastedImage {
  readonly data: string;
  readonly name: string;
  readonly mimeType: string;
}

export type ActionInput = Omit<ChromeAction, "imagePath"> & { readonly image?: PastedImage };

interface Key {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly text?: string;
}

const MODIFIERS: Record<string, Key & { readonly bit: number }> = {
  alt: { key: "Alt", code: "AltLeft", keyCode: 18, bit: 1 },
  ctrl: { key: "Control", code: "ControlLeft", keyCode: 17, bit: 2 },
  super: { key: "Meta", code: "MetaLeft", keyCode: 91, bit: 4 },
  shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, bit: 8 },
};
const MODIFIER_ALIASES: Record<string, string> = {
  option: "alt",
  control: "ctrl",
  meta: "super",
  cmd: "super",
  command: "super",
  win: "super",
};

const named = (key: string, code: string, keyCode: number, text?: string): Key =>
  text === undefined ? { key, code, keyCode } : { key, code, keyCode, text };

const NAMED_KEYS: Record<string, Key> = {
  return: named("Enter", "Enter", 13, "\r"),
  enter: named("Enter", "Enter", 13, "\r"),
  kp_enter: named("Enter", "NumpadEnter", 13, "\r"),
  tab: named("Tab", "Tab", 9),
  escape: named("Escape", "Escape", 27),
  esc: named("Escape", "Escape", 27),
  backspace: named("Backspace", "Backspace", 8),
  delete: named("Delete", "Delete", 46),
  del: named("Delete", "Delete", 46),
  insert: named("Insert", "Insert", 45),
  space: named(" ", "Space", 32, " "),
  up: named("ArrowUp", "ArrowUp", 38),
  down: named("ArrowDown", "ArrowDown", 40),
  left: named("ArrowLeft", "ArrowLeft", 37),
  right: named("ArrowRight", "ArrowRight", 39),
  home: named("Home", "Home", 36),
  end: named("End", "End", 35),
  page_up: named("PageUp", "PageUp", 33),
  prior: named("PageUp", "PageUp", 33),
  page_down: named("PageDown", "PageDown", 34),
  next: named("PageDown", "PageDown", 34),
  minus: named("-", "Minus", 189, "-"),
  equal: named("=", "Equal", 187, "="),
  comma: named(",", "Comma", 188, ","),
  period: named(".", "Period", 190, "."),
  slash: named("/", "Slash", 191, "/"),
  semicolon: named(";", "Semicolon", 186, ";"),
  apostrophe: named("'", "Quote", 222, "'"),
  grave: named("`", "Backquote", 192, "`"),
  backslash: named("\\", "Backslash", 220, "\\"),
  bracketleft: named("[", "BracketLeft", 219, "["),
  bracketright: named("]", "BracketRight", 221, "]"),
  kp_add: named("+", "NumpadAdd", 107, "+"),
  kp_subtract: named("-", "NumpadSubtract", 109, "-"),
  kp_multiply: named("*", "NumpadMultiply", 106, "*"),
  kp_divide: named("/", "NumpadDivide", 111, "/"),
  kp_decimal: named(".", "NumpadDecimal", 110, "."),
};
for (const arrow of ["Up", "Down", "Left", "Right"]) {
  NAMED_KEYS[`arrow${arrow.toLowerCase()}`] = NAMED_KEYS[arrow.toLowerCase()]!;
}
for (let digit = 0; digit <= 9; digit++) {
  NAMED_KEYS[`kp_${digit}`] = named(`${digit}`, `Numpad${digit}`, 96 + digit, `${digit}`);
}
for (let number = 1; number <= 12; number++) {
  NAMED_KEYS[`f${number}`] = named(`F${number}`, `F${number}`, 111 + number);
}

const PUNCTUATION_CODES: Record<string, [string, number]> = {
  "-": ["Minus", 189],
  "=": ["Equal", 187],
  ",": ["Comma", 188],
  ".": ["Period", 190],
  "/": ["Slash", 191],
  ";": ["Semicolon", 186],
  "'": ["Quote", 222],
  "`": ["Backquote", 192],
  "\\": ["Backslash", 220],
  "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221],
};

const ordinaryKey = (name: string, shift: boolean): Key => {
  const known = NAMED_KEYS[name.toLowerCase()];
  if (known) return known;
  if ([...name].length !== 1) throw new ChromeFailure("failed", `Unknown key: ${name}`);
  if (/^[a-z]$/i.test(name)) {
    const upper = name.toUpperCase();
    const text = shift ? upper : name.toLowerCase();
    return { key: text, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text };
  }
  if (/^[0-9]$/.test(name))
    return { key: name, code: `Digit${name}`, keyCode: 48 + Number(name), text: name };
  const [code, keyCode] = PUNCTUATION_CODES[name] ?? ["", 0];
  return { key: name, code, keyCode, text: name };
};

export interface KeyCombo {
  readonly modifiers: ReadonlyArray<Key & { readonly bit: number }>;
  readonly key: Key | undefined;
  readonly bits: number;
}

/** xdotool-style combos: "Return", "ctrl+a", "super+shift+z", "KP_0"; "+" alone or last is the key. */
export const parseCombo = (combo: string): KeyCombo => {
  const parts = combo.trim().split(/\+(?=.)/);
  const modifiers: Array<Key & { readonly bit: number }> = [];
  let main: string | undefined;
  for (const part of parts) {
    const lower = part.toLowerCase();
    const modifier = MODIFIERS[MODIFIER_ALIASES[lower] ?? lower];
    if (modifier !== undefined) {
      if (!modifiers.includes(modifier)) modifiers.push(modifier);
      continue;
    }
    if (main !== undefined) throw new ChromeFailure("failed", `Press one key at a time: ${combo}`);
    main = part;
  }
  const bits = modifiers.reduce((sum, modifier) => sum | modifier.bit, 0);
  return {
    modifiers,
    key: main === undefined ? undefined : ordinaryKey(main, (bits & MODIFIERS.shift!.bit) !== 0),
    bits,
  };
};

const NO_KEYS: KeyCombo = { modifiers: [], key: undefined, bits: 0 };

const EDITING_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  x: "cut",
  v: "paste",
  z: "undo",
};

const keyEvent = (driver: Driver, type: string, key: Key, bits: number, extra: object = {}) =>
  driver.send("Input.dispatchKeyEvent", {
    type,
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    modifiers: bits,
    ...extra,
  });

/** Presses the combo's modifiers and key, runs `during`, then releases them in reverse. */
const withKeys = async (
  driver: Driver,
  combo: KeyCombo,
  during: () => Promise<void>,
): Promise<void> => {
  let bits = 0;
  for (const modifier of combo.modifiers) {
    bits |= modifier.bit;
    await keyEvent(driver, "rawKeyDown", modifier, bits);
  }
  const key = combo.key;
  if (key !== undefined) {
    const text = combo.bits & ~MODIFIERS.shift!.bit ? undefined : key.text;
    const primary = driver.mac ? MODIFIERS.super!.bit : MODIFIERS.ctrl!.bit;
    const others = combo.bits & ~primary & ~MODIFIERS.shift!.bit;
    const letter = key.key.toLowerCase();
    const command =
      driver.mac && combo.bits & primary && others === 0
        ? letter === "z" && combo.bits & MODIFIERS.shift!.bit
          ? "redo"
          : EDITING_COMMANDS[letter]
        : undefined;
    await keyEvent(driver, text === undefined ? "rawKeyDown" : "keyDown", key, bits, {
      ...(text === undefined ? {} : { text, unmodifiedText: text }),
      ...(command === undefined ? {} : { commands: [command] }),
    });
  }
  await during();
  if (key !== undefined) await keyEvent(driver, "keyUp", key, bits);
  for (const modifier of [...combo.modifiers].reverse()) {
    bits &= ~modifier.bit;
    await keyEvent(driver, "keyUp", modifier, bits);
  }
};

const backendNodeId = (ref: string) => {
  const match = /^e(\d+)$/.exec(ref);
  if (!match?.[1]) throw new ChromeFailure("stale_ref");
  return Number(match[1]);
};

const pointOf = async (driver: Driver, ref: string) => {
  const nodeId = backendNodeId(ref);
  await driver.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: nodeId });
  const { quads } = await driver.send<{ quads: number[][] }>("DOM.getContentQuads", {
    backendNodeId: nodeId,
  });
  const quad = quads[0];
  if (!quad || quad.length < 8) throw new ChromeFailure("failed", "The element is not visible.");
  const xs = [quad[0], quad[2], quad[4], quad[6]] as number[];
  const ys = [quad[1], quad[3], quad[5], quad[7]] as number[];
  return { x: xs.reduce((sum, x) => sum + x, 0) / 4, y: ys.reduce((sum, y) => sum + y, 0) / 4 };
};

const resolveObject = async (driver: Driver, ref: string) => {
  const { object } = await driver.send<{ object: { objectId?: string } }>("DOM.resolveNode", {
    backendNodeId: backendNodeId(ref),
  });
  if (!object.objectId) throw new ChromeFailure("stale_ref");
  return object.objectId;
};

const callOn = async <T>(
  driver: Driver,
  objectId: string,
  functionDeclaration: string,
  args: ReadonlyArray<unknown> = [],
) => {
  const response = await driver.send<{
    result: { value?: T };
    exceptionDetails?: { exception?: { description?: string }; text?: string };
  }>("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  if (response.exceptionDetails) {
    const description = response.exceptionDetails.exception?.description ?? "";
    throw new ChromeFailure(
      "failed",
      description.split("\n")[0]?.replace(/^Error: /, "") ||
        response.exceptionDetails.text ||
        "Failed.",
    );
  }
  return response.result.value;
};

const focusRef = (driver: Driver, ref: string | undefined) =>
  ref === undefined
    ? Promise.resolve()
    : driver.send("DOM.focus", { backendNodeId: backendNodeId(ref) });

const focusedObject = async (driver: Driver, ref: string | undefined) => {
  await focusRef(driver, ref);
  const { result } = await driver.send<{ result: { objectId?: string } }>("Runtime.evaluate", {
    expression: "document.activeElement ?? document.body",
  });
  if (!result.objectId) throw new ChromeFailure("failed", "Nothing on the page has focus.");
  return result.objectId;
};

const mouse = (driver: Driver, type: string, point: { x: number; y: number }, extra: object = {}) =>
  driver.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra });

const target = async (driver: Driver, action: ActionInput) =>
  action.ref !== undefined
    ? pointOf(driver, action.ref)
    : action.x !== undefined && action.y !== undefined
      ? { x: action.x, y: action.y }
      : undefined;

const click = async (
  driver: Driver,
  point: { x: number; y: number },
  options: {
    button?: "left" | "right" | "middle" | undefined;
    count?: number | undefined;
    key?: string | undefined;
    duration?: number | undefined;
  } = {},
) => {
  const combo = options.key === undefined ? NO_KEYS : parseCombo(options.key);
  const button = options.button ?? "left";
  const holdMs = (options.duration ?? 0) * 1000;
  await withKeys(driver, combo, async () => {
    await mouse(driver, "mouseMoved", point, { modifiers: combo.bits });
    for (let clickCount = 1; clickCount <= (options.count ?? 1); clickCount++) {
      const extra = { button, clickCount, modifiers: combo.bits };
      await mouse(driver, "mousePressed", point, extra);
      if (holdMs > 0) await driver.pause(holdMs);
      await mouse(driver, "mouseReleased", point, extra);
    }
  });
};

const press = async (driver: Driver, combo: string, durationSeconds = 0) =>
  withKeys(driver, parseCombo(combo), async () => {
    if (durationSeconds > 0) await driver.pause(durationSeconds * 1000);
  });

const SELECT_FUNCTION = `function (values) {
  if (!(this instanceof HTMLSelectElement)) throw new Error("The ref is not a <select>.");
  const wanted = new Set(values);
  for (const option of this.options) {
    option.selected = wanted.has(option.value) || wanted.has(option.label) || wanted.has(option.text.trim());
  }
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return Array.from(this.selectedOptions, (option) => option.value);
}`;

// Text fields get their content selected so the replacement goes through real editing,
// which frameworks observe; other inputs take the value through the native setter.
const PREPARE_VALUE_FUNCTION = `function (value) {
  if (this instanceof HTMLSelectElement) return "select";
  const textual = ["text", "search", "email", "url", "tel", "password", "number", ""];
  if (this instanceof HTMLTextAreaElement || (this instanceof HTMLInputElement && textual.includes(this.type))) {
    this.focus();
    this.select();
    return "text";
  }
  if (this instanceof HTMLInputElement) {
    if (["checkbox", "radio", "file", "button", "submit", "reset", "image"].includes(this.type)) {
      throw new Error("setValue does not apply to a " + this.type + " input; click it or use upload.");
    }
    this.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(this, value);
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return "set";
  }
  if (this.isContentEditable) {
    this.focus();
    const range = document.createRange();
    range.selectNodeContents(this);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return "editable";
  }
  throw new Error("The ref is not an editable field.");
}`;

const SHIFT = MODIFIERS.shift!;

const setValue = async (driver: Driver, ref: string, value: string) => {
  const objectId = await resolveObject(driver, ref);
  const kind = await callOn<string>(driver, objectId, PREPARE_VALUE_FUNCTION, [value]);
  if (kind === "select") {
    return {
      selected: (await callOn<string[]>(driver, objectId, SELECT_FUNCTION, [[value]])) ?? [],
    };
  }
  if (kind === "set") return undefined;
  // Key events around the edit wake validation that listens for typing.
  await keyEvent(driver, "rawKeyDown", SHIFT, SHIFT.bit);
  await keyEvent(driver, "keyUp", SHIFT, 0);
  if (value === "") await press(driver, "BackSpace");
  else await driver.send("Input.insertText", { text: value });
  await keyEvent(driver, "rawKeyDown", SHIFT, SHIFT.bit);
  await keyEvent(driver, "keyUp", SHIFT, 0);
  if (kind === "text") {
    await callOn(
      driver,
      objectId,
      `function () { this.dispatchEvent(new Event("change", { bubbles: true })); }`,
    );
  }
  return undefined;
};

const SELECT_TEXT_FUNCTION = `function (text, prefix, suffix, cursor) {
  const needle = prefix + text + suffix;
  const locate = (haystack) => {
    const hits = [];
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) hits.push(at);
    if (hits.length === 0) throw new Error(JSON.stringify(text) + " is not in that element.");
    if (hits.length > 1) throw new Error(JSON.stringify(text) + " appears " + hits.length + " times; add prefix or suffix.");
    const start = hits[0] + prefix.length;
    const end = start + text.length;
    return cursor === "before" ? [start, start] : cursor === "after" ? [end, end] : [start, end];
  };
  if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
    const [start, end] = locate(this.value);
    this.focus();
    try {
      this.setSelectionRange(start, end);
    } catch {
      throw new Error("This field does not allow selecting text.");
    }
    return;
  }
  const nodes = [];
  let all = "";
  const walker = document.createTreeWalker(this, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push([node, all.length]);
    all += node.data;
  }
  const [start, end] = locate(all);
  const at = (offset) => {
    for (const [node, base] of nodes) if (offset <= base + node.data.length) return [node, offset - base];
    const last = nodes[nodes.length - 1][0];
    return [last, last.data.length];
  };
  if (this.isContentEditable) this.focus();
  const range = document.createRange();
  range.setStart(...at(start));
  range.setEnd(...at(end));
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}`;

// A wheel event waits for a frame, which a tab behind the user's never draws.
const SCROLL_FUNCTION = `function (pagesX, pagesY, x, y) {
  const vertical = pagesY !== 0;
  const scrolls = (element) => {
    const style = getComputedStyle(element);
    const overflow = vertical ? style.overflowY : style.overflowX;
    const room = vertical ? element.scrollHeight > element.clientHeight : element.scrollWidth > element.clientWidth;
    return room && /(auto|scroll|overlay)/.test(overflow);
  };
  const page = document.scrollingElement ?? document.documentElement;
  let element = this instanceof Element ? this : x === null ? null : document.elementFromPoint(x, y);
  while (element && element !== document.body && element !== page && !scrolls(element)) element = element.parentElement;
  const box = element && element !== document.body && element !== page ? element : null;
  const width = box ? box.clientWidth : innerWidth;
  const height = box ? box.clientHeight : innerHeight;
  (box ?? window).scrollBy({ left: pagesX * width * 0.9, top: pagesY * height * 0.9, behavior: "instant" });
}`;

const scroll = async (driver: Driver, action: ActionInput) => {
  const amount = action.amount ?? 1;
  const pagesX = action.direction === "left" ? -amount : action.direction === "right" ? amount : 0;
  const pagesY = action.direction === "up" ? -amount : action.direction === "down" ? amount : 0;
  if (action.ref !== undefined) {
    await callOn(driver, await resolveObject(driver, action.ref), SCROLL_FUNCTION, [
      pagesX,
      pagesY,
      null,
      null,
    ]);
    return;
  }
  const { result } = await driver.send<{ result: { objectId?: string } }>("Runtime.evaluate", {
    expression: "document",
  });
  if (!result.objectId) throw new ChromeFailure("failed", "The page has no document.");
  await callOn(driver, result.objectId, SCROLL_FUNCTION, [
    pagesX,
    pagesY,
    action.x ?? null,
    action.y ?? null,
  ]);
};

const secondary = async (driver: Driver, ref: string, name: string) => {
  const nodeId = backendNodeId(ref);
  const { nodes } = await driver.send<{ nodes: AXNode[] }>("Accessibility.getPartialAXTree", {
    backendNodeId: nodeId,
    fetchRelatives: false,
  });
  const node = nodes.find((entry) => entry.backendDOMNodeId === nodeId && entry.ignored !== true);
  const offered = node === undefined ? [] : secondaryActions(node);
  if (!offered.includes(name)) {
    throw new ChromeFailure(
      "failed",
      offered.length === 0
        ? `${ref} offers no secondary actions.`
        : `${ref} offers ${offered.join(", ")}.`,
    );
  }
  const role = String(node?.role?.value ?? "");
  switch (name) {
    case "expand":
    case "collapse":
      if (role === "treeitem") {
        await focusRef(driver, ref);
        return press(driver, name === "expand" ? "Right" : "Left");
      }
      return click(driver, await pointOf(driver, ref));
    case "increment":
    case "decrement":
      await focusRef(driver, ref);
      return press(driver, name === "increment" ? "Up" : "Down");
    default:
      return click(driver, await pointOf(driver, ref));
  }
};

// A paste event the page reads like a real one, without the system clipboard or a focus change.
const PASTE_FUNCTION = `function (text, html, image) {
  const data = new DataTransfer();
  if (text !== null) data.setData("text/plain", text);
  if (html !== null) data.setData("text/html", html);
  if (image !== null) {
    const bytes = Uint8Array.from(atob(image.data), (character) => character.charCodeAt(0));
    data.items.add(new File([bytes], image.name, { type: image.mimeType }));
  }
  const event = new ClipboardEvent("paste", {
    clipboardData: data, bubbles: true, cancelable: true, composed: true,
  });
  return this.dispatchEvent(event) ? "ignored" : "page";
}`;

const paste = async (driver: Driver, action: ActionInput) => {
  const objectId = await focusedObject(driver, action.ref);
  const handled = await callOn<string>(driver, objectId, PASTE_FUNCTION, [
    action.text ?? null,
    action.html ?? null,
    action.image ?? null,
  ]);
  if (handled === "page") return { via: "page" };
  // A page that does not handle paste gets what a browser's own paste inserts.
  if (action.text !== undefined) {
    await driver.send("Input.insertText", { text: action.text });
    return { via: "inserted" };
  }
  if (action.html !== undefined) {
    const inserted = await callOn<boolean>(
      driver,
      objectId,
      `function (html) { return this.isContentEditable && document.execCommand("insertHTML", false, html); }`,
      [action.html],
    );
    if (inserted === true) return { via: "inserted" };
  }
  return { via: "ignored" };
};

const upload = async (driver: Driver, ref: string, files: ReadonlyArray<string>) => {
  const kind = await callOn<string>(
    driver,
    await resolveObject(driver, ref),
    `function () {
      if (!(this instanceof HTMLInputElement) || this.type !== "file") return "other";
      return this.multiple ? "multiple" : "single";
    }`,
  );
  if (kind === "single" && files.length > 1) {
    throw new ChromeFailure("failed", "This file input takes one file.");
  }
  if (kind !== "other") {
    // Chrome reads the files itself, as when the user picks them, and fires input and change.
    await driver.send("DOM.setFileInputFiles", { files, backendNodeId: backendNodeId(ref) });
    return { via: "file_input" };
  }
  // A drop zone without an input gets the files the way a real drop from Finder delivers them.
  const point = await pointOf(driver, ref);
  const data = { items: [], files, dragOperationsMask: 1 };
  for (const type of ["dragEnter", "dragOver", "drop"]) {
    await driver.send("Input.dispatchDragEvent", { type, x: point.x, y: point.y, data });
  }
  return { via: "drop" };
};

type Outcome = Omit<ChromeActOutcome, "action"> | undefined;

const perform = async (driver: Driver, action: ActionInput): Promise<Outcome> => {
  switch (action.action) {
    case "click": {
      const point = await target(driver, action);
      if (!point) throw new ChromeFailure("failed", "click needs ref or x/y.");
      await click(driver, point, {
        button: action.button,
        count: action.clickCount,
        key: action.key,
        duration: action.duration,
      });
      return undefined;
    }
    case "hover": {
      const point = await target(driver, action);
      if (!point) throw new ChromeFailure("failed", "hover needs ref or x/y.");
      await mouse(driver, "mouseMoved", point);
      return undefined;
    }
    case "type":
      await focusRef(driver, action.ref);
      await driver.send("Input.insertText", { text: action.text ?? "" });
      return undefined;
    case "setValue":
      return setValue(driver, action.ref ?? "", action.text ?? "");
    case "select":
      return {
        selected:
          (await callOn<string[]>(
            driver,
            await resolveObject(driver, action.ref ?? ""),
            SELECT_FUNCTION,
            [action.values ?? []],
          )) ?? [],
      };
    case "press":
      await focusRef(driver, action.ref);
      await press(driver, action.key ?? "", action.duration);
      return undefined;
    case "scroll":
      await scroll(driver, action);
      return undefined;
    case "selectText":
      await callOn(driver, await resolveObject(driver, action.ref ?? ""), SELECT_TEXT_FUNCTION, [
        action.text ?? "",
        action.prefix ?? "",
        action.suffix ?? "",
        action.cursor ?? null,
      ]);
      return undefined;
    case "secondary":
      await secondary(driver, action.ref ?? "", action.name ?? "");
      return undefined;
    case "upload":
      return upload(driver, action.ref ?? "", action.files ?? []);
    case "paste":
      return paste(driver, action);
    case "dialog":
      await driver.send("Page.handleJavaScriptDialog", {
        accept: action.accept === true,
        ...(action.text === undefined ? {} : { promptText: action.text }),
      });
      return undefined;
  }
};

/** Runs actions in order; a failure names its action, and the ones before it have run. */
export const runActions = async (
  driver: Driver,
  actions: ReadonlyArray<ActionInput>,
): Promise<ReadonlyArray<ChromeActOutcome>> => {
  const outcomes: ChromeActOutcome[] = [];
  for (const [index, action] of actions.entries()) {
    try {
      const outcome = await perform(driver, action);
      if (outcome !== undefined) outcomes.push({ action: index, ...outcome });
    } catch (error) {
      if (error instanceof DialogOpen || error instanceof SiteChanged) {
        // A dialog waits for an answer, and a new site for the user's approval; the batch stops.
        error.outcomes = outcomes;
        throw error;
      }
      if (actions.length === 1) throw error;
      const failure =
        error instanceof ChromeFailure
          ? error
          : new ChromeFailure("failed", error instanceof Error ? error.message : String(error));
      const which = `Action ${index + 1} of ${actions.length} (${action.action})`;
      throw new ChromeFailure(
        failure.reason,
        failure.message === failure.reason ? which : `${which}: ${failure.message}`,
      );
    }
  }
  return outcomes;
};
