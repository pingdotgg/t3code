const BOOT_PRIMARY_SHELL_STORAGE_KEY = "t3code:boot-shell-v1";
const BOOT_CLIENT_SETTINGS_STORAGE_KEY = "t3code:boot-client-settings-v1";
const SNAP_SHOT_SETUP_RESUME_STORAGE_KEY = "t3code:snap-shot-setup-resume:v1";
const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const SIDEBAR_OPEN_STORAGE_KEY = "chat_thread_sidebar_open";
const SIDEBAR_WIDTH_STORAGE_KEY = "chat_thread_sidebar_width";
const THREAD_SIDEBAR_DEFAULT_WIDTH = 256;
const THREAD_SIDEBAR_MIN_WIDTH = 208;
const THREAD_MAIN_CONTENT_MIN_WIDTH = 640;

type BootSendShortcut = "enter" | "mod-enter-multiline" | "mod-enter";

interface BootProjectSummary {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string | null;
  readonly createdAt: string | null;
}

interface BootClientSettingsHints {
  readonly onboardingCompleted: boolean;
  readonly chatWidth: "comfortable" | "wide" | "full";
  readonly fontSizeInterface: number | null;
  readonly sendShortcut: BootSendShortcut;
}

export interface BootShortcutEventDescriptor {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly location: number;
}

export interface BootComposerSelectionHandoff {
  readonly text: string;
  readonly cursorStart: number;
  readonly cursorEnd: number;
  readonly hadFocus: boolean;
}

export interface BootComposerHandoff extends BootComposerSelectionHandoff {
  readonly pendingSubmit: boolean;
  readonly pendingShortcuts: ReadonlyArray<BootShortcutEventDescriptor>;
  readonly pendingFiles: ReadonlyArray<File>;
}

interface StagedBootFilePaste {
  readonly files: ReadonlyArray<File>;
  readonly plainText: string;
  readonly html: string;
}

interface MountedBootComposerState {
  readonly bootShell: HTMLElement;
  readonly card: HTMLElement;
  readonly editor: HTMLElement;
  readonly placeholder: HTMLElement;
  readonly sendShortcut: BootSendShortcut;
  cleanup: () => void;
  text: string;
  cursorStart: number;
  cursorEnd: number;
  hadFocus: boolean;
  userBlurred: boolean;
  isComposing: boolean;
  pendingSubmit: boolean;
  pendingShortcuts: BootShortcutEventDescriptor[];
  pendingFilePastes: StagedBootFilePaste[];
}

interface PendingHandoffRecord {
  draftKey: string | null;
  selection: BootComposerSelectionHandoff | null;
  pendingSubmit: boolean;
  pendingFiles: ReadonlyArray<File>;
}

let mountedBootComposer: MountedBootComposerState | null = null;
let pendingHandoff: PendingHandoffRecord | null = null;
let pendingBootShortcuts: BootShortcutEventDescriptor[] = [];
let pendingBootFilePastes: StagedBootFilePaste[] = [];
let pendingShortcutFallbackTimer: number | null = null;
let pendingFilePasteReplayFrame: number | null = null;
let bootComposerCommitter: (() => void) | null = null;

/** Registers a callback invoked right before initial React mount to flush boot composer state. */
export function setBootComposerCommitter(committer: (() => void) | null): void {
  bootComposerCommitter = committer;
}

/** Runs and clears any registered boot composer commit callback before React renders `#root`. */
export function flushBootComposerCommit(): void {
  const committer = bootComposerCommitter;
  bootComposerCommitter = null;
  committer?.();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readLocalStorageItem(key: string): string | null {
  try {
    return window.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function readSessionStorageItem(key: string): string | null {
  try {
    return window.sessionStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function isEligibleBootHash(hash: string): boolean {
  return hash === "" || hash === "#" || hash === "#/";
}

function toSortableTimestamp(value: string | null): number {
  if (value === null) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function readMostRecentBootProject(): BootProjectSummary | null {
  const raw = readLocalStorageItem(BOOT_PRIMARY_SHELL_STORAGE_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || typeof parsed.environmentId !== "string") {
      return null;
    }
    if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) return null;

    const activeProjects: BootProjectSummary[] = [];
    for (const candidate of parsed.projects) {
      if (!isRecord(candidate)) continue;
      if (typeof candidate.id !== "string" || typeof candidate.title !== "string") continue;
      const archivedAt = typeof candidate.archivedAt === "string" ? candidate.archivedAt : null;
      if (archivedAt !== null) continue;
      activeProjects.push({
        id: candidate.id,
        title: candidate.title,
        updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : null,
        createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : null,
      });
    }
    if (activeProjects.length === 0) return null;

    activeProjects.sort((left, right) => {
      const leftTs = toSortableTimestamp(left.updatedAt ?? left.createdAt);
      const rightTs = toSortableTimestamp(right.updatedAt ?? right.createdAt);
      if (rightTs !== leftTs) return rightTs > leftTs ? 1 : -1;
      return left.title.localeCompare(right.title) || left.id.localeCompare(right.id);
    });
    return activeProjects[0] ?? null;
  } catch {
    return null;
  }
}

function readBootClientSettingsHints(): BootClientSettingsHints {
  const fallback: BootClientSettingsHints = {
    onboardingCompleted: false,
    chatWidth: "comfortable",
    fontSizeInterface: null,
    sendShortcut: "enter",
  };
  const raw =
    readSessionStorageItem(BOOT_CLIENT_SETTINGS_STORAGE_KEY) ??
    readLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY);
  if (raw === null) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return fallback;
    const onboardingCompleted =
      typeof parsed.onboardingCompletedAt === "string" && parsed.onboardingCompletedAt.length > 0;
    const chatWidth =
      parsed.chatWidth === "wide" || parsed.chatWidth === "full" ? parsed.chatWidth : "comfortable";
    const fontSizeInterface =
      typeof parsed.fontSizeInterface === "number" &&
      Number.isFinite(parsed.fontSizeInterface) &&
      parsed.fontSizeInterface >= 12 &&
      parsed.fontSizeInterface <= 24
        ? Math.round(parsed.fontSizeInterface)
        : null;
    const sendShortcut: BootSendShortcut =
      parsed.sendShortcut === "mod-enter" || parsed.sendShortcut === "mod-enter-multiline"
        ? parsed.sendShortcut
        : "enter";
    return { onboardingCompleted, chatWidth, fontSizeInterface, sendShortcut };
  } catch {
    return fallback;
  }
}

function readSidebarOpenPreference(): boolean {
  const raw = readLocalStorageItem(SIDEBAR_OPEN_STORAGE_KEY);
  if (raw === null) return true;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "boolean" ? parsed : true;
  } catch {
    return true;
  }
}

function readSidebarWidthPreference(): number {
  const viewportWidth = typeof window.innerWidth === "number" ? window.innerWidth : 1600;
  const maxWidth = Math.max(
    THREAD_SIDEBAR_MIN_WIDTH,
    Math.floor(viewportWidth) - THREAD_MAIN_CONTENT_MIN_WIDTH,
  );
  const raw = readLocalStorageItem(SIDEBAR_WIDTH_STORAGE_KEY);
  if (raw === null) {
    return Math.min(maxWidth, THREAD_SIDEBAR_DEFAULT_WIDTH);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "number" || !Number.isFinite(parsed)) {
      return Math.min(maxWidth, THREAD_SIDEBAR_DEFAULT_WIDTH);
    }
    return Math.min(maxWidth, Math.max(THREAD_SIDEBAR_MIN_WIDTH, parsed));
  } catch {
    return Math.min(maxWidth, THREAD_SIDEBAR_DEFAULT_WIDTH);
  }
}

function normalizeEditorChunk(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
}

function isBlockElement(node: Node): node is HTMLElement {
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const tag = (node as HTMLElement).tagName;
  return tag === "DIV" || tag === "P" || tag === "LI";
}

function isPlaceholderOnlyBlock(element: HTMLElement): boolean {
  return (
    element.childNodes.length === 1 &&
    element.firstChild?.nodeType === Node.ELEMENT_NODE &&
    (element.firstChild as HTMLElement).tagName === "BR"
  );
}

function readContentEditableState(
  editor: HTMLElement,
  fallbackCursorStart: number,
  fallbackCursorEnd: number,
): { readonly text: string; readonly cursorStart: number; readonly cursorEnd: number } {
  const selection = window.getSelection();
  const hasSelectionInEditor =
    selection !== null &&
    selection.rangeCount > 0 &&
    editor.contains(selection.getRangeAt(0).commonAncestorContainer);
  const range = hasSelectionInEditor ? selection.getRangeAt(0) : null;

  let text = "";
  let startOffset: number | null = null;
  let endOffset: number | null = null;

  const markBoundary = (node: Node, offset: number) => {
    if (range === null) return;
    if (range.startContainer === node && range.startOffset === offset && startOffset === null) {
      startOffset = text.length;
    }
    if (range.endContainer === node && range.endOffset === offset && endOffset === null) {
      endOffset = text.length;
    }
  };

  const walk = (container: Node, isRoot: boolean) => {
    const children = container.childNodes;
    for (let index = 0; index < children.length; index += 1) {
      markBoundary(container, index);
      const child = children[index];
      if (!child) continue;

      if (child.nodeType === Node.TEXT_NODE) {
        const raw = child.nodeValue ?? "";
        if (range !== null) {
          if (range.startContainer === child && startOffset === null) {
            const prefix = normalizeEditorChunk(
              raw.slice(0, Math.max(0, Math.min(raw.length, range.startOffset))),
            );
            startOffset = text.length + prefix.length;
          }
          if (range.endContainer === child && endOffset === null) {
            const prefix = normalizeEditorChunk(
              raw.slice(0, Math.max(0, Math.min(raw.length, range.endOffset))),
            );
            endOffset = text.length + prefix.length;
          }
        }
        text += normalizeEditorChunk(raw);
        continue;
      }

      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const element = child as HTMLElement;

      if (element.tagName === "BR") {
        if (element.dataset.bootSentinel === "true") continue;
        // Chromium leaves a lone trailing <br> in an empty contenteditable after clearing text.
        if (isRoot && children.length === 1 && text.length === 0) continue;
        text += "\n";
        continue;
      }

      if (isBlockElement(element)) {
        const needsLeadingNewline =
          index > 0 && (text.length > 0 || isBlockElement(children[index - 1]!));
        if (needsLeadingNewline) {
          text += "\n";
        }
        if (isPlaceholderOnlyBlock(element)) {
          markBoundary(element, 0);
          markBoundary(element, 1);
          continue;
        }
        walk(element, false);
        continue;
      }

      walk(element, false);
    }
    markBoundary(container, children.length);
  };

  walk(editor, true);

  const clampedFallbackStart = Math.max(0, Math.min(text.length, fallbackCursorStart));
  const clampedFallbackEnd = Math.max(
    clampedFallbackStart,
    Math.min(text.length, fallbackCursorEnd),
  );
  const resolvedStart = startOffset ?? clampedFallbackStart;
  const resolvedEnd = endOffset ?? (startOffset !== null ? resolvedStart : clampedFallbackEnd);

  return {
    text,
    cursorStart: Math.min(resolvedStart, resolvedEnd),
    cursorEnd: Math.max(resolvedStart, resolvedEnd),
  };
}

function syncTrailingLineBreakSentinel(editor: HTMLElement, text: string): void {
  const existingSentinels = editor.querySelectorAll('br[data-boot-sentinel="true"]');
  if (!text.endsWith("\n")) {
    for (const node of existingSentinels) {
      node.remove();
    }
    return;
  }
  const last = editor.lastChild;
  if (
    last instanceof HTMLBRElement &&
    last.dataset.bootSentinel === "true" &&
    existingSentinels.length === 1
  ) {
    return;
  }
  for (const node of existingSentinels) {
    node.remove();
  }
  const sentinel = document.createElement("br");
  sentinel.dataset.bootSentinel = "true";
  editor.appendChild(sentinel);
}

function insertPlainTextAtSelection(editor: HTMLElement, rawText: string): void {
  const text = rawText.replace(/\r\n?/g, "\n");
  if (text.length === 0) return;
  const selection = window.getSelection();
  if (!selection) {
    editor.appendChild(document.createTextNode(text));
    return;
  }
  let range: Range;
  if (
    selection.rangeCount > 0 &&
    editor.contains(selection.getRangeAt(0).commonAncestorContainer)
  ) {
    range = selection.getRangeAt(0);
  } else {
    range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  range.deleteContents();
  const textNode = document.createTextNode(text);
  range.insertNode(textNode);
  const nextRange = document.createRange();
  nextRange.setStart(textNode, text.length);
  nextRange.collapse(true);
  selection.removeAllRanges();
  selection.addRange(nextRange);
}

function isMacLikePlatform(): boolean {
  try {
    return /mac|iphone|ipad|ipod/i.test(navigator.platform ?? "");
  } catch {
    return false;
  }
}

function isBootSubmitEnterKey(
  event: KeyboardEvent,
  sendShortcut: BootSendShortcut,
  currentText: string,
): "submit" | "newline" | "ignore" {
  if (event.key !== "Enter" || event.isComposing || event.altKey) return "ignore";
  const isMod = isMacLikePlatform()
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  const hasAnyModifier = event.shiftKey || event.metaKey || event.ctrlKey || event.altKey;

  if (sendShortcut === "enter") {
    if (!hasAnyModifier) return "submit";
    if (event.shiftKey && !event.metaKey && !event.ctrlKey) return "newline";
    return "ignore";
  }

  if (sendShortcut === "mod-enter") {
    if (isMod && !event.shiftKey) return "submit";
    if (!hasAnyModifier || (event.shiftKey && !event.metaKey && !event.ctrlKey)) return "newline";
    return "ignore";
  }

  // mod-enter-multiline
  if (isMod && !event.shiftKey) return "submit";
  if (!hasAnyModifier) {
    return currentText.includes("\n") ? "newline" : "submit";
  }
  if (event.shiftKey && !event.metaKey && !event.ctrlKey) return "newline";
  return "ignore";
}

function syncBootWindowControlsOverlayClass(): void {
  try {
    const overlay = (
      navigator as Navigator & { readonly windowControlsOverlay?: { readonly visible?: boolean } }
    ).windowControlsOverlay;
    if (overlay && typeof overlay.visible === "boolean") {
      document.documentElement.classList.toggle("wco", overlay.visible);
    }
  } catch {}
}

const MAX_BUFFERED_BOOT_SHORTCUTS = 4;
const BOOT_MODIFIER_ONLY_KEYS = new Set(["Meta", "Control", "Shift", "Alt", "AltGraph"]);
const BOOT_NON_EDITING_SHORTCUT_KEYS = new Set([
  "k",
  "p",
  "n",
  "b",
  "j",
  "u",
  "d",
  "o",
  "f",
  ",",
  "/",
  "[",
  "]",
]);
const BOOT_SHIFTED_SHORTCUT_KEYS = new Set(["t", "m", "e", "h", "a", "g", "l", "s"]);
const BOOT_ALT_SHORTCUT_KEYS = new Set(["a", "e"]);

function isBootModifierShortcut(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229 || event.repeat) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  if (BOOT_MODIFIER_ONLY_KEYS.has(event.key)) return false;
  const lowerKey = event.key.toLowerCase();
  if (BOOT_NON_EDITING_SHORTCUT_KEYS.has(lowerKey)) return true;
  if (/^[1-9]$/.test(lowerKey) || /^Digit[1-9]$/.test(event.code)) return true;
  if (event.shiftKey && BOOT_SHIFTED_SHORTCUT_KEYS.has(lowerKey)) return true;
  if (event.altKey && BOOT_ALT_SHORTCUT_KEYS.has(lowerKey)) return true;
  return false;
}

function toBootShortcutDescriptor(event: KeyboardEvent): BootShortcutEventDescriptor {
  return {
    key: event.key,
    code: event.code,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    location: event.location,
  };
}

function clearPendingBootReplayTimers(): void {
  if (pendingShortcutFallbackTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(pendingShortcutFallbackTimer);
    pendingShortcutFallbackTimer = null;
  }
  if (
    pendingFilePasteReplayFrame !== null &&
    typeof window !== "undefined" &&
    typeof window.cancelAnimationFrame === "function"
  ) {
    window.cancelAnimationFrame(pendingFilePasteReplayFrame);
    pendingFilePasteReplayFrame = null;
  }
}

/**
 * Mounts an interactive Draft Hero shell synchronously inside `#boot-shell` on Electron returning
 * launches so first paint lands with an editable, autofocused `.composer-tiptap` before `main.tsx`
 * loads. Returns `true` when mounted.
 */
export function mountBootDraftComposer(options?: {
  readonly onImmediateHydrate?: () => void;
  readonly onTypingActivity?: () => void;
  readonly onCompositionChange?: (composing: boolean) => void;
}): boolean {
  if (mountedBootComposer !== null) return true;
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (typeof window.desktopBridge !== "object" || window.desktopBridge === null) return false;
  if (window.desktopBridge.getLocalEnvironmentEnabled?.() === false) return false;
  if (!isEligibleBootHash(window.location.hash)) return false;
  const clientHints = readBootClientSettingsHints();
  if (!clientHints.onboardingCompleted) return false;

  const snapShotResume = readLocalStorageItem(SNAP_SHOT_SETUP_RESUME_STORAGE_KEY);
  if (snapShotResume === "enabled" || snapShotResume === "disabled") return false;

  const project = readMostRecentBootProject();
  if (project === null) return false;

  const bootShell = document.getElementById("boot-shell");
  if (!(bootShell instanceof HTMLElement)) return false;

  syncBootWindowControlsOverlayClass();
  if (clientHints.chatWidth === "wide" || clientHints.chatWidth === "full") {
    document.documentElement.dataset.chatWidth = clientHints.chatWidth;
  }
  if (clientHints.fontSizeInterface !== null) {
    document.documentElement.style.fontSize = `${clientHints.fontSizeInterface}px`;
  }

  const sidebarOpen = readSidebarOpenPreference();
  const sidebarWidth = readSidebarWidthPreference();

  const sidebar = document.createElement("aside");
  sidebar.className = "boot-draft-sidebar";
  sidebar.setAttribute("aria-hidden", "true");

  const main = document.createElement("main");
  main.className = "boot-draft-main";

  const topbar = document.createElement("div");
  topbar.className = "boot-draft-topbar";
  topbar.setAttribute("aria-hidden", "true");

  const canvas = document.createElement("div");
  canvas.className = "boot-draft-canvas";

  const overlay = document.createElement("div");
  overlay.className = "boot-draft-overlay";
  overlay.dataset.chatComposerOverlay = "true";

  const lane = document.createElement("div");
  lane.className = "boot-draft-lane";

  const stack = document.createElement("div");
  stack.className = "boot-draft-stack";
  stack.dataset.chatComposerStack = "true";

  const headlineWrap = document.createElement("div");
  headlineWrap.className = "boot-draft-headline-wrap";

  const headline = document.createElement("h1");
  headline.className = "boot-draft-headline";
  const prefixSpan = document.createElement("span");
  prefixSpan.textContent = "What should we build in ";
  const projectSpan = document.createElement("span");
  projectSpan.className = "boot-draft-project";
  projectSpan.textContent = project.title;
  const suffixSpan = document.createElement("span");
  suffixSpan.textContent = "?";
  headline.append(prefixSpan, projectSpan, suffixSpan);
  headlineWrap.append(headline);

  const card = document.createElement("div");
  card.className = "boot-draft-card";

  const body = document.createElement("div");
  body.className = "boot-draft-body";

  const editorGrid = document.createElement("div");
  editorGrid.className = "boot-draft-editor-grid";

  const editor = document.createElement("div");
  editor.className = "composer-tiptap boot-draft-editor";
  editor.dataset.testid = "composer-editor";
  editor.setAttribute("role", "textbox");
  editor.setAttribute("aria-multiline", "true");
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Pre-i18n boot draft composer before locale bundles load.
  editor.setAttribute("aria-label", "Message");
  editor.setAttribute("contenteditable", "true");
  editor.setAttribute("spellcheck", "true");

  const placeholder = document.createElement("div");
  placeholder.className = "boot-draft-placeholder";
  placeholder.setAttribute("aria-hidden", "true");
  placeholder.textContent = "Ask anything. @ files, $ skills, / commands";

  editorGrid.append(editor, placeholder);
  body.append(editorGrid);

  const footer = document.createElement("div");
  footer.className = "boot-draft-footer";
  footer.setAttribute("aria-hidden", "true");

  card.append(body, footer);
  stack.append(headlineWrap, card);
  lane.append(stack);
  overlay.append(lane);
  canvas.append(overlay);
  main.append(topbar, canvas);

  bootShell.dataset.bootDraftHero = "true";
  bootShell.dataset.bootSidebarOpen = sidebarOpen ? "true" : "false";
  bootShell.style.setProperty("--boot-sidebar-width", `${sidebarWidth}px`);
  bootShell.replaceChildren(sidebar, main);

  const state: MountedBootComposerState = {
    bootShell,
    card,
    editor,
    placeholder,
    sendShortcut: clientHints.sendShortcut,
    cleanup: () => {},
    text: "",
    cursorStart: 0,
    cursorEnd: 0,
    hadFocus: true,
    userBlurred: false,
    isComposing: false,
    pendingSubmit: false,
    pendingShortcuts: [],
    pendingFilePastes: [],
  };

  const syncFromDom = (clearPendingSubmit: boolean) => {
    const snapshot = readContentEditableState(editor, state.cursorStart, state.cursorEnd);
    state.text = snapshot.text;
    state.cursorStart = snapshot.cursorStart;
    state.cursorEnd = snapshot.cursorEnd;
    placeholder.hidden = snapshot.text.length > 0;
    syncTrailingLineBreakSentinel(editor, snapshot.text);
    if (clearPendingSubmit && state.pendingSubmit) {
      state.pendingSubmit = false;
      delete card.dataset.bootPendingSubmit;
    }
  };

  const setComposing = (composing: boolean) => {
    if (state.isComposing === composing) return;
    state.isComposing = composing;
    options?.onCompositionChange?.(composing);
  };

  const bufferShortcut = (event: KeyboardEvent) => {
    event.preventDefault();
    if (state.pendingShortcuts.length < MAX_BUFFERED_BOOT_SHORTCUTS) {
      state.pendingShortcuts.push(toBootShortcutDescriptor(event));
    }
    options?.onImmediateHydrate?.();
  };

  const handleInput = () => {
    syncFromDom(true);
    options?.onTypingActivity?.();
  };

  const handleCompositionStart = () => {
    setComposing(true);
  };

  const handleCompositionEnd = () => {
    syncFromDom(true);
    setComposing(false);
    options?.onTypingActivity?.();
  };

  const handlePaste = (event: ClipboardEvent) => {
    const clipboardData = event.clipboardData;
    const files = clipboardData ? Array.from(clipboardData.files) : [];
    if (files.length > 0) {
      event.preventDefault();
      state.pendingFilePastes.push({
        files,
        plainText: clipboardData?.getData("text/plain") ?? "",
        html: clipboardData?.getData("text/html") ?? "",
      });
      options?.onImmediateHydrate?.();
      return;
    }
    const pasted = clipboardData?.getData("text/plain");
    if (typeof pasted !== "string") return;
    event.preventDefault();
    insertPlainTextAtSelection(editor, pasted);
    syncFromDom(true);
    options?.onTypingActivity?.();
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && state.pendingSubmit && !event.isComposing) {
      state.pendingSubmit = false;
      delete card.dataset.bootPendingSubmit;
      return;
    }
    if (isBootModifierShortcut(event)) {
      bufferShortcut(event);
      return;
    }
    const action = isBootSubmitEnterKey(event, state.sendShortcut, state.text);
    if (action === "ignore") return;
    event.preventDefault();
    if (action === "newline") {
      insertPlainTextAtSelection(editor, "\n");
      syncFromDom(true);
      options?.onTypingActivity?.();
      return;
    }
    syncFromDom(false);
    if (state.text.trim().length > 0) {
      state.pendingSubmit = true;
      card.dataset.bootPendingSubmit = "true";
      options?.onImmediateHydrate?.();
    }
  };

  const handleWindowKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (isBootModifierShortcut(event)) {
      bufferShortcut(event);
    }
  };

  const handleFocus = () => {
    state.hadFocus = true;
    state.userBlurred = false;
  };

  const handleBlur = () => {
    setComposing(false);
    syncFromDom(false);
    if (document.hasFocus()) {
      state.hadFocus = false;
      state.userBlurred = true;
    }
  };

  const handleSelectionChange = () => {
    if (document.activeElement === editor) {
      const snapshot = readContentEditableState(editor, state.cursorStart, state.cursorEnd);
      state.text = snapshot.text;
      state.cursorStart = snapshot.cursorStart;
      state.cursorEnd = snapshot.cursorEnd;
    }
  };

  const handleCardPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Node && !editor.contains(event.target)) {
      event.preventDefault();
      editor.focus({ preventScroll: true });
    }
  };

  const handleShellPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Node && !card.contains(event.target)) {
      options?.onImmediateHydrate?.();
    }
  };

  const handleWindowFocus = () => {
    if (
      !state.userBlurred &&
      (document.activeElement === document.body ||
        document.activeElement === document.documentElement)
    ) {
      editor.focus({ preventScroll: true });
    }
  };

  editor.addEventListener("input", handleInput);
  editor.addEventListener("compositionstart", handleCompositionStart);
  editor.addEventListener("compositionend", handleCompositionEnd);
  editor.addEventListener("paste", handlePaste);
  editor.addEventListener("keydown", handleKeyDown);
  editor.addEventListener("focus", handleFocus);
  editor.addEventListener("blur", handleBlur);
  card.addEventListener("pointerdown", handleCardPointerDown);
  bootShell.addEventListener("pointerdown", handleShellPointerDown);
  document.addEventListener("selectionchange", handleSelectionChange);
  window.addEventListener("focus", handleWindowFocus);
  window.addEventListener("keydown", handleWindowKeyDown);

  state.cleanup = () => {
    editor.removeEventListener("input", handleInput);
    editor.removeEventListener("compositionstart", handleCompositionStart);
    editor.removeEventListener("compositionend", handleCompositionEnd);
    editor.removeEventListener("paste", handlePaste);
    editor.removeEventListener("keydown", handleKeyDown);
    editor.removeEventListener("focus", handleFocus);
    editor.removeEventListener("blur", handleBlur);
    card.removeEventListener("pointerdown", handleCardPointerDown);
    bootShell.removeEventListener("pointerdown", handleShellPointerDown);
    document.removeEventListener("selectionchange", handleSelectionChange);
    window.removeEventListener("focus", handleWindowFocus);
    window.removeEventListener("keydown", handleWindowKeyDown);
  };

  mountedBootComposer = state;
  editor.focus({ preventScroll: true });
  return true;
}

export function teardownBootDraftComposer(): void {
  clearPendingBootReplayTimers();
  pendingBootShortcuts = [];
  pendingBootFilePastes = [];
  if (mountedBootComposer === null) return;
  const active = mountedBootComposer;
  mountedBootComposer = null;
  active.cleanup();
  delete active.bootShell.dataset.bootDraftHero;
  delete active.bootShell.dataset.bootSidebarOpen;
  active.bootShell.style.removeProperty("--boot-sidebar-width");
}

/**
 * Captures the live boot composer text, selection, focus, buffered shortcuts, pasted files, and
 * pending submit right before React replaces `#root`, and stages it for TipTap / ChatComposer.
 */
export function captureBootComposerHandoff(
  draftKey: string | null = null,
): BootComposerHandoff | null {
  if (mountedBootComposer === null) return null;
  const active = mountedBootComposer;
  mountedBootComposer = null;

  const snapshot = active.editor.isConnected
    ? readContentEditableState(active.editor, active.cursorStart, active.cursorEnd)
    : {
        text: active.text,
        cursorStart: active.cursorStart,
        cursorEnd: active.cursorEnd,
      };
  const hadFocus = active.editor.isConnected
    ? document.activeElement === active.editor || (!active.userBlurred && active.hadFocus)
    : active.hadFocus;
  const capturedShortcuts = active.pendingShortcuts.splice(0);
  const capturedFilePastes = active.pendingFilePastes.splice(0);
  const capturedFiles = capturedFilePastes.flatMap((entry) => entry.files);
  const handoff: BootComposerHandoff = {
    text: snapshot.text,
    cursorStart: snapshot.cursorStart,
    cursorEnd: snapshot.cursorEnd,
    hadFocus,
    pendingSubmit: active.pendingSubmit && snapshot.text.trim().length > 0,
    pendingShortcuts: capturedShortcuts,
    pendingFiles: capturedFiles,
  };

  active.cleanup();
  pendingBootShortcuts = [...capturedShortcuts];
  pendingBootFilePastes = [...capturedFilePastes];

  const hasInteractiveState =
    handoff.text.length > 0 ||
    !handoff.hadFocus ||
    handoff.pendingSubmit ||
    handoff.pendingFiles.length > 0;
  if (hasInteractiveState) {
    pendingHandoff = {
      draftKey,
      selection: {
        text: handoff.text,
        cursorStart: handoff.cursorStart,
        cursorEnd: handoff.cursorEnd,
        hadFocus: handoff.hadFocus,
      },
      pendingSubmit: handoff.pendingSubmit,
      pendingFiles: capturedFiles,
    };
  } else {
    pendingHandoff = null;
  }

  return handoff;
}

/** Replays any global modifier shortcuts pressed during the pre-hydration boot hero. */
export function replayPendingBootShortcuts(): boolean {
  if (pendingShortcutFallbackTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(pendingShortcutFallbackTimer);
    pendingShortcutFallbackTimer = null;
  }
  if (pendingBootShortcuts.length === 0 || typeof window === "undefined") {
    return false;
  }
  const shortcuts = pendingBootShortcuts.splice(0);
  for (const descriptor of shortcuts) {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        ...descriptor,
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    );
  }
  return true;
}

/** Ensures buffered boot shortcuts still replay even on non-shell routes without CommandPaletteShell. */
export function schedulePendingBootShortcutReplayFallback(): void {
  if (pendingBootShortcuts.length === 0 || typeof window === "undefined") return;
  if (pendingShortcutFallbackTimer !== null) {
    window.clearTimeout(pendingShortcutFallbackTimer);
  }
  pendingShortcutFallbackTimer = window.setTimeout(() => {
    pendingShortcutFallbackTimer = null;
    replayPendingBootShortcuts();
  }, 150);
}

/** Delivers any files pasted into the boot hero into the hydrated TipTap composer once it mounts. */
export function schedulePendingBootFilePasteReplay(): void {
  if (pendingBootFilePastes.length === 0 || typeof window === "undefined") return;
  if (pendingFilePasteReplayFrame !== null && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(pendingFilePasteReplayFrame);
    pendingFilePasteReplayFrame = null;
  }

  let attemptsRemaining = 30;
  const tryReplay = () => {
    pendingFilePasteReplayFrame = null;
    if (pendingBootFilePastes.length === 0) return;
    const hydratedEditor = document.querySelector<HTMLElement>(
      "#root .composer-tiptap:not(.boot-draft-editor)",
    );
    if (hydratedEditor === null) {
      attemptsRemaining -= 1;
      if (attemptsRemaining > 0 && typeof window.requestAnimationFrame === "function") {
        pendingFilePasteReplayFrame = window.requestAnimationFrame(tryReplay);
      }
      return;
    }
    const pastes = pendingBootFilePastes.splice(0);
    if (pendingHandoff !== null) {
      pendingHandoff.pendingFiles = [];
      if (pendingHandoff.selection === null && !pendingHandoff.pendingSubmit) {
        pendingHandoff = null;
      }
    }
    for (const paste of pastes) {
      try {
        const dataTransfer = new DataTransfer();
        for (const file of paste.files) {
          dataTransfer.items.add(file);
        }
        if (paste.plainText.length > 0) {
          dataTransfer.setData("text/plain", paste.plainText);
        }
        if (paste.html.length > 0) {
          dataTransfer.setData("text/html", paste.html);
        }
        hydratedEditor.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: dataTransfer,
            bubbles: true,
            cancelable: true,
          }),
        );
      } catch {
        // Ignore runtimes without synthetic DataTransfer / ClipboardEvent construction.
      }
    }
  };

  if (typeof window.requestAnimationFrame === "function") {
    pendingFilePasteReplayFrame = window.requestAnimationFrame(tryReplay);
  } else {
    tryReplay();
  }
}

export function bindBootComposerHandoffDraftKey(draftKey: string): BootComposerHandoff | null {
  if (pendingHandoff === null) return null;
  if (pendingHandoff.draftKey === null) {
    pendingHandoff.draftKey = draftKey;
  }
  if (pendingHandoff.draftKey !== draftKey || pendingHandoff.selection === null) return null;
  return {
    ...pendingHandoff.selection,
    pendingSubmit: pendingHandoff.pendingSubmit,
    pendingShortcuts: pendingBootShortcuts,
    pendingFiles: pendingHandoff.pendingFiles,
  };
}

export function peekBootComposerSelectionHandoff(
  draftKey: string,
): BootComposerSelectionHandoff | null {
  if (pendingHandoff === null || pendingHandoff.selection === null) return null;
  if (pendingHandoff.draftKey !== null && pendingHandoff.draftKey !== draftKey) return null;
  return pendingHandoff.selection;
}

export function consumeBootComposerSelectionHandoff(
  draftKey: string,
): BootComposerSelectionHandoff | null {
  if (pendingHandoff === null || pendingHandoff.selection === null) return null;
  if (pendingHandoff.draftKey !== null && pendingHandoff.draftKey !== draftKey) return null;
  const selection = pendingHandoff.selection;
  pendingHandoff.selection = null;
  if (!pendingHandoff.pendingSubmit && pendingHandoff.pendingFiles.length === 0) {
    pendingHandoff = null;
  }
  return selection;
}

export function hasPendingBootComposerSubmit(draftKey: string): boolean {
  if (pendingHandoff === null || !pendingHandoff.pendingSubmit) return false;
  return pendingHandoff.draftKey === null || pendingHandoff.draftKey === draftKey;
}

export function consumePendingBootComposerSubmit(draftKey: string): boolean {
  if (!hasPendingBootComposerSubmit(draftKey) || pendingHandoff === null) return false;
  pendingHandoff.pendingSubmit = false;
  if (pendingHandoff.selection === null && pendingHandoff.pendingFiles.length === 0) {
    pendingHandoff = null;
  }
  return true;
}

export function clearPendingBootComposerSubmit(draftKey?: string): void {
  if (pendingHandoff === null) return;
  if (
    draftKey !== undefined &&
    pendingHandoff.draftKey !== null &&
    pendingHandoff.draftKey !== draftKey
  ) {
    return;
  }
  pendingHandoff.pendingSubmit = false;
  if (pendingHandoff.selection === null && pendingHandoff.pendingFiles.length === 0) {
    pendingHandoff = null;
  }
}

const INITIAL_BOOT_REVEAL_MARKER_KEY = "t3code:initial-reveal-pending-v1";
const BOOT_REVEAL_FAILSAFE_MS = 100;

function consumeInitialBootRevealMarker(): boolean {
  try {
    if (window.sessionStorage.getItem(INITIAL_BOOT_REVEAL_MARKER_KEY) !== "1") {
      return false;
    }
    window.sessionStorage.removeItem(INITIAL_BOOT_REVEAL_MARKER_KEY);
    return true;
  } catch {
    return false;
  }
}

export function scheduleInitialBootReveal(): void {
  if (typeof window.desktopBridge?.revealWindow !== "function") return;
  if (!consumeInitialBootRevealMarker()) return;
  let revealed = false;
  let frameA: number | null = null;
  let frameB: number | null = null;
  let failsafeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const revealOnce = () => {
    if (revealed) return;
    revealed = true;
    if (frameA !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frameA);
      frameA = null;
    }
    if (frameB !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frameB);
      frameB = null;
    }
    if (failsafeTimer !== null) {
      globalThis.clearTimeout(failsafeTimer);
      failsafeTimer = null;
    }
    void window.desktopBridge?.revealWindow().catch(() => undefined);
  };
  // Race 2x rAF with a 100ms timer so hidden Wayland compositors that pause rAF still reveal.
  failsafeTimer = globalThis.setTimeout(revealOnce, BOOT_REVEAL_FAILSAFE_MS);
  if (typeof window.requestAnimationFrame === "function") {
    frameA = window.requestAnimationFrame(() => {
      frameA = null;
      frameB = window.requestAnimationFrame(() => {
        frameB = null;
        revealOnce();
      });
    });
  } else {
    revealOnce();
  }
}
