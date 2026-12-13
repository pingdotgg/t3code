import { asRecord, numberOr } from "../shared/values.ts";
import { refFromLocator, resolveSnapshotRef } from "./snapshotWalker.ts";

export class ContentActionError extends Error {
  readonly tag: string;
  readonly detail: unknown;

  constructor(tag: string, message: string, detail?: unknown) {
    super(message);
    this.name = "ContentActionError";
    this.tag = tag;
    this.detail = detail;
  }
}

const executionError = (message: string, detail?: unknown) =>
  new ContentActionError("PreviewAutomationExecutionError", message, detail);

const invalidSelector = (message: string, detail: Record<string, unknown>) =>
  new ContentActionError("PreviewAutomationInvalidSelectorError", message, detail);

const notEditable = (message: string, detail: Record<string, unknown>) =>
  new ContentActionError("PreviewAutomationTargetNotEditableError", message, detail);

interface TargetInput {
  readonly locator?: unknown;
  readonly selector?: unknown;
  readonly x?: unknown;
  readonly y?: unknown;
  readonly [key: string]: unknown;
}

const stringField = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const kindOf = (input: TargetInput): "locator" | "selector" =>
  stringField(input.locator) !== undefined ? "locator" : "selector";

const selectorLengthOf = (input: TargetInput): number =>
  (stringField(input.locator) ?? stringField(input.selector) ?? "").length;

const findByText = (needle: string): Element | null => {
  const wanted = needle.trim();
  if (wanted.length === 0) return null;
  let match: Element | null = null;
  for (const element of document.querySelectorAll("*")) {
    const text = element.textContent?.replace(/\s+/g, " ").trim() ?? "";
    if (text.includes(wanted)) match = element;
  }
  return match;
};

const query = (selector: string): Element | null => {
  try {
    return document.querySelector(selector);
  } catch {
    throw invalidSelector("The selector is not valid CSS.", {
      selectorKind: "selector",
      selectorLength: selector.length,
    });
  }
};

export const resolveTarget = (input: TargetInput): Element => {
  const locator = stringField(input.locator);
  const selector = stringField(input.selector);
  const kind = kindOf(input);
  const length = selectorLengthOf(input);
  if (locator !== undefined) {
    const refId = refFromLocator(locator);
    if (refId !== null) {
      const element = resolveSnapshotRef(refId);
      if (element === null) {
        throw invalidSelector("This element ref is stale. Take a fresh snapshot.", {
          staleRef: true,
          selectorKind: "locator",
          selectorLength: length,
        });
      }
      return element;
    }
    if (locator.startsWith("text=")) {
      const element = findByText(locator.slice(5));
      if (element !== null) return element;
      throw invalidSelector("No element matches this locator.", {
        selectorKind: kind,
        selectorLength: length,
      });
    }
    const element = query(locator.replace(/^css=/, ""));
    if (element !== null) return element;
    throw invalidSelector("No element matches this locator.", {
      selectorKind: kind,
      selectorLength: length,
    });
  }
  if (selector === undefined) {
    throw invalidSelector("This action needs a locator or selector.", {
      selectorKind: kind,
      selectorLength: length,
    });
  }
  const element = query(selector);
  if (element === null) {
    throw invalidSelector("No element matches this selector.", {
      selectorKind: "selector",
      selectorLength: selector.length,
    });
  }
  return element;
};

const isVisible = (element: Element): boolean => {
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")
    return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
};

const assertActionable = (element: Element, input: TargetInput): void => {
  if (!element.isConnected) {
    throw invalidSelector("This element is no longer in the page. Take a fresh snapshot.", {
      staleRef: true,
      selectorKind: kindOf(input),
      selectorLength: selectorLengthOf(input),
    });
  }
  if (!isVisible(element)) {
    throw executionError("The target is not visible.", { targetHidden: true });
  }
  if (
    (element as HTMLButtonElement).disabled === true ||
    element.getAttribute("aria-disabled") === "true"
  ) {
    throw executionError("The target is disabled.", { targetDisabled: true });
  }
};

const assertEditable = (element: Element, input: TargetInput): void => {
  assertActionable(element, input);
  const editable =
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    (element instanceof HTMLElement &&
      element.isContentEditable &&
      element.getAttribute("contenteditable") !== "false");
  if (!editable) {
    throw notEditable("The target is not an editable field.", {
      selectorKind: kindOf(input),
      selectorLength: selectorLengthOf(input),
    });
  }
};

const pointerInit = (
  element: Element | null,
  x: number,
  y: number,
  button: number,
  detail: number,
  buttons: number,
): MouseEventInit & PointerEventInit => ({
  bubbles: true,
  cancelable: true,
  composed: true,
  view: window,
  clientX: x,
  clientY: y,
  screenX: x,
  screenY: y,
  button,
  buttons,
  detail,
  ...(element === null ? {} : { target: element }),
});

const dispatchPointer = (
  element: Element,
  type: string,
  init: MouseEventInit & PointerEventInit,
): void => {
  const event =
    typeof PointerEvent === "function" ? new PointerEvent(type, init) : new MouseEvent(type, init);
  element.dispatchEvent(event);
};

const pointOf = (element: Element): { x: number; y: number } => {
  const rect = element.getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
};

const pointTarget = (input: TargetInput): { element: Element; x: number; y: number } => {
  const x = numberOr(input.x, Number.NaN);
  const y = numberOr(input.y, Number.NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw executionError("Both x and y are required for a coordinate target.");
  }
  const element = document.elementFromPoint(x, y);
  if (element === null) throw executionError("No element is at these coordinates.");
  return { element, x, y };
};

const buttonIndex = (button: unknown): number =>
  button === "right" ? 2 : button === "middle" ? 1 : 0;

const clickSequence = (
  element: Element,
  x: number,
  y: number,
  button: number,
  clickCount: number,
): void => {
  for (let index = 0; index < clickCount; index += 1) {
    const detail = index + 1;
    dispatchPointer(element, "pointerdown", pointerInit(element, x, y, button, detail, 1));
    dispatchPointer(element, "mousedown", pointerInit(element, x, y, button, detail, 1));
    dispatchPointer(element, "pointerup", pointerInit(element, x, y, button, detail, 0));
    dispatchPointer(element, "mouseup", pointerInit(element, x, y, button, detail, 0));
    dispatchPointer(element, "click", pointerInit(element, x, y, button, detail, 0));
    if (detail === 2) {
      dispatchPointer(element, "dblclick", pointerInit(element, x, y, button, detail, 0));
    }
  }
};

const scrollIntoView = (element: Element): void => {
  try {
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  } catch {
    // jsdom and some embedded documents do not implement scrolling.
  }
};

const resolvePointTarget = (input: TargetInput): { element: Element; x: number; y: number } => {
  if (input.x !== undefined || input.y !== undefined) return pointTarget(input);
  const element = resolveTarget(input);
  return { element, ...pointOf(element) };
};

export const clickElement = (input: TargetInput): null => {
  const target = resolvePointTarget(input);
  assertActionable(target.element, input);
  if (input.x === undefined) scrollIntoView(target.element);
  const button = buttonIndex(input["button"]);
  // A real click leaves the target focused; do the same so a follow-up `press` reaches it.
  if (button === 0 && target.element instanceof HTMLElement) {
    try {
      target.element.focus();
    } catch {
      // Some focusable-checked hosts reject focus on non-focusable elements.
    }
  }
  const point = input.x === undefined ? pointOf(target.element) : { x: target.x, y: target.y };
  clickSequence(target.element, point.x, point.y, button, clickCount(input));
  return null;
};

const clickCount = (input: TargetInput): number => {
  const value = numberOr(input["clickCount"], 1);
  return Math.min(3, Math.max(1, Math.round(value)));
};

const inputValueSetter = (element: HTMLInputElement | HTMLTextAreaElement) => {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  return Object.getOwnPropertyDescriptor(prototype, "value")?.set;
};

const dispatchInputEvents = (element: Element, text: string): void => {
  element.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      cancelable: false,
      composed: true,
      inputType: "insertText",
      data: text,
    }),
  );
  element.dispatchEvent(new Event("change", { bubbles: true }));
};

export const typeIntoElement = (input: TargetInput): null => {
  const element = resolveTarget(input);
  assertEditable(element, input);
  const text = typeof input["text"] === "string" ? (input["text"] as string) : "";
  const clear = input["clear"] === true;
  scrollIntoView(element);
  (element as HTMLElement).focus();
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const setter = inputValueSetter(element);
    const next = clear ? text : `${element.value}${text}`;
    if (setter !== undefined) setter.call(element, next);
    else element.value = next;
  } else if (element instanceof HTMLElement) {
    element.textContent = clear ? text : `${element.textContent ?? ""}${text}`;
  }
  dispatchInputEvents(element, text);
  return null;
};

const modifiersOf = (input: unknown): string[] =>
  Array.isArray(input) ? input.filter((value): value is string => typeof value === "string") : [];

const isTextKey = (key: string): boolean => [...key].length === 1;

const insertText = (text: string): void => {
  const target = document.activeElement;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const setter = inputValueSetter(target);
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    const next = `${target.value.slice(0, start)}${text}${target.value.slice(end)}`;
    if (setter !== undefined) setter.call(target, next);
    else target.value = next;
    target.selectionStart = start + text.length;
    target.selectionEnd = start + text.length;
    dispatchInputEvents(target, text);
  } else if (target instanceof HTMLElement && target.isContentEditable) {
    target.textContent = `${target.textContent ?? ""}${text}`;
    dispatchInputEvents(target, text);
  }
};

export const pressKey = (input: TargetInput): null => {
  const key = typeof input["key"] === "string" ? (input["key"] as string) : "";
  if (key.length === 0) throw executionError("press requires a key.");
  const labels = modifiersOf(input["modifiers"]);
  const target = document.activeElement ?? document.body;
  if (target === null) throw executionError("No element can receive the key.");
  const init: KeyboardEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    altKey: labels.includes("Alt"),
    ctrlKey: labels.includes("Control"),
    metaKey: labels.includes("Meta"),
    shiftKey: labels.includes("Shift"),
  };
  target.dispatchEvent(new KeyboardEvent("keydown", init));
  if (key === "Enter" || key === " ") target.dispatchEvent(new KeyboardEvent("keypress", init));
  if (isTextKey(key) && !key.startsWith("Arrow") && !key.startsWith("F")) {
    if (!labels.includes("Control") && !labels.includes("Alt") && !labels.includes("Meta")) {
      insertText(key);
    }
  }
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  return null;
};

export const hoverElement = (input: TargetInput): null => {
  const target = resolvePointTarget(input);
  if (input.x === undefined) scrollIntoView(target.element);
  const point = input.x === undefined ? pointOf(target.element) : { x: target.x, y: target.y };
  for (const type of ["pointerover", "mouseover", "pointermove", "mousemove"]) {
    dispatchPointer(target.element, type, pointerInit(target.element, point.x, point.y, 0, 0, 0));
  }
  for (const type of ["pointerenter", "mouseenter"]) {
    const event =
      typeof PointerEvent === "function" && type.startsWith("pointer")
        ? new PointerEvent(type, pointerInit(target.element, point.x, point.y, 0, 0, 0))
        : new MouseEvent(type, pointerInit(target.element, point.x, point.y, 0, 0, 0));
    target.element.dispatchEvent(event);
  }
  return null;
};

export const selectOptions = (input: TargetInput): { selected: string[] } => {
  const element = resolveTarget(input);
  assertActionable(element, input);
  if (!(element instanceof HTMLSelectElement)) {
    throw executionError("The target is not a <select> element.");
  }
  const values = Array.isArray(input["values"])
    ? (input["values"] as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  const wanted = new Set(values);
  for (const option of element.options) {
    option.selected = wanted.has(option.value) || wanted.has(option.text.trim());
  }
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return {
    selected: [...element.selectedOptions].map((option) => option.value),
  };
};

export const scrollPage = (input: TargetInput): null => {
  const deltaX = numberOr(input["deltaX"], 0);
  const deltaY = numberOr(input["deltaY"], 0);
  const hasTarget =
    stringField(input.locator) !== undefined || stringField(input.selector) !== undefined;
  if (hasTarget) {
    const element = resolveTarget(input);
    element.scrollBy({ left: deltaX, top: deltaY, behavior: "auto" });
  } else {
    window.scrollBy({ left: deltaX, top: deltaY, behavior: "auto" });
  }
  return null;
};

const matchesWait = (input: Record<string, unknown>): boolean => {
  const locator = stringField(input.locator);
  const selector = stringField(input.selector);
  if (locator !== undefined || selector !== undefined) {
    try {
      const element = resolveTarget(input as TargetInput);
      if (!element.isConnected || !isVisible(element)) return false;
    } catch {
      return false;
    }
  }
  const text = stringField(input.text);
  if (text !== undefined) {
    const body = document.body?.innerText ?? document.body?.textContent ?? "";
    if (!body.includes(text)) return false;
  }
  const urlIncludes = stringField(input.urlIncludes);
  if (urlIncludes !== undefined && !location.href.includes(urlIncludes)) return false;
  return true;
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const waitForCondition = async (input: Record<string, unknown>): Promise<null> => {
  const timeoutMs = Math.max(1, numberOr(input.timeoutMs, 15_000));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (matchesWait(input)) return null;
    if (Date.now() >= deadline) {
      throw executionError("The wait condition was not met before the timeout.", {
        timeoutMs,
      });
    }
    await delay(100);
  }
};

export const runContentAction = async (action: string, rawInput: unknown): Promise<unknown> => {
  const input = asRecord(rawInput) ?? {};
  switch (action) {
    case "click":
      return clickElement(input);
    case "type":
      return typeIntoElement(input);
    case "press":
      return pressKey(input);
    case "hover":
      return hoverElement(input);
    case "select":
      return selectOptions(input);
    case "scroll":
      return scrollPage(input);
    case "waitFor":
      return waitForCondition(input);
    default:
      throw new ContentActionError(
        "PreviewAutomationUnsupportedClientError",
        `The page executor does not support ${action}.`,
      );
  }
};
