// oxlint-disable effecttsgo/node-builtin-import -- This desktop-only platform check reads procfs and resolves Wayland socket paths with Node.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  SNAP_SHOT_ACCESSIBILITY_MAX_NODES,
  SNAP_SHOT_ACCESSIBILITY_MAX_SERIALIZED_CHARS,
  isModifierPairShortcut,
  snapShotModifierPairLabel,
  snapShotShortcutModifierPair,
  type SnapShotAccessibilityNode,
  type SnapShotKeyChord,
  type SnapShotModifier,
  type SnapShotShortcut,
} from "@t3tools/contracts";

interface AccessibilityTreeNode {
  readonly name?: string;
  readonly value?: string;
  readonly children: ReadonlyArray<AccessibilityTreeNode>;
}

const MAX_ACCESSIBILITY_TREE_NODES = 10_000;
// Some apps (seen in Microsoft Outlook) expose cyclic accessibility trees. xa11y's native tree()
// recursion cannot be interrupted, and both walks recurse, so the depth must be capped.
export const MAX_ACCESSIBILITY_TREE_DEPTH = 512;

export const WINDOWS_MODIFIER_PAIR_VIRTUAL_KEYS: Record<
  SnapShotModifier,
  readonly [number, number]
> = {
  shift: [0xa0, 0xa1],
  control: [0xa2, 0xa3],
  alt: [0xa4, 0xa5],
  meta: [0x5b, 0x5c],
};

export function snapShotShortcutRegistrationFailureMessage(
  shortcut: SnapShotShortcut,
  platform: NodeJS.Platform,
): string {
  return isModifierPairShortcut(shortcut)
    ? `${snapShotModifierPairLabel(
        snapShotShortcutModifierPair(shortcut),
        platform === "darwin",
      )} is not available on this system.`
    : "This shortcut is already used by the system or another app.";
}

const COMMON_MOD_ACTIONS: Readonly<Record<string, string>> = {
  a: "Select All",
  c: "Copy",
  f: "Find",
  n: "New",
  o: "Open",
  p: "Print",
  q: "Quit",
  s: "Save",
  t: "New Tab",
  v: "Paste",
  w: "Close Window",
  x: "Cut",
  z: "Undo",
};

export function snapShotShortcutSystemConflict(shortcut: SnapShotKeyChord): string | null {
  const modifierCount = [
    shortcut.modKey,
    shortcut.metaKey,
    shortcut.ctrlKey,
    shortcut.altKey,
    shortcut.shiftKey,
  ].filter(Boolean).length;
  if (modifierCount !== 1) return null;
  if (shortcut.shiftKey) {
    return "Shift combinations are used for typing and text selection. Add another modifier.";
  }
  const key = shortcut.key.toLowerCase();
  if (shortcut.modKey) {
    const action = COMMON_MOD_ACTIONS[key];
    return action ? `This shortcut is ${action} in most apps.` : null;
  }
  if (shortcut.ctrlKey && ["c", "d", "z"].includes(key)) {
    return "This shortcut controls running commands in terminals.";
  }
  if (shortcut.altKey && key === "tab") return "The system uses Alt+Tab to switch apps.";
  if (shortcut.metaKey && ["l", " "].includes(key)) {
    return "The system already uses this shortcut.";
  }
  return null;
}

export function accessibleWindowText(root: AccessibilityTreeNode, maxChars: number): string {
  const seen = new Set<string>();
  const stack = [root];
  let text = "";
  let visited = 0;
  while (stack.length > 0 && text.length < maxChars && visited < MAX_ACCESSIBILITY_TREE_NODES) {
    const node = stack.pop()!;
    visited += 1;
    for (const value of [node.name, node.value]) {
      const candidate = value?.replaceAll("\0", "").trim();
      if (!candidate || seen.has(candidate)) continue;

      const separator = text ? "\n" : "";
      const remaining = maxChars - text.length - separator.length;
      if (remaining <= 0) return text;
      const candidateEnd =
        candidate.length <= remaining
          ? candidate.length
          : /[\uD800-\uDBFF]/.test(candidate[remaining - 1] ?? "")
            ? remaining - 1
            : remaining;
      if (candidateEnd === 0) return text;
      text += separator + candidate.slice(0, candidateEnd);
      if (candidateEnd < candidate.length) return text;
      seen.add(candidate);
    }
    stack.push(...node.children.toReversed());
  }
  return text;
}

type AccessibilityElement = {
  readonly role?: string;
  readonly name?: string | null;
  readonly value?: string | null;
  readonly description?: string | null;
  readonly bounds?: WindowBounds | null;
  readonly actions?: ReadonlyArray<string>;
  readonly active?: boolean;
  readonly busy?: boolean;
  readonly checked?: "on" | "off" | "mixed" | null;
  readonly editable?: boolean;
  readonly enabled?: boolean;
  readonly expanded?: boolean | null;
  readonly focused?: boolean;
  readonly selected?: boolean;
  readonly visible?: boolean;
  readonly children?: () => Promise<ReadonlyArray<AccessibilityElement>>;
};

type MutableAccessibilityNode = Omit<SnapShotAccessibilityNode, "bounds" | "children"> & {
  bounds: SnapShotAccessibilityNode["bounds"];
  children: Array<MutableAccessibilityNode>;
};

type CapturedImageSize = { readonly width: number; readonly height: number };

function safeProperty<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function boundedSnapShotString(
  value: unknown,
  maxChars: number,
  onTruncated?: () => void,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const candidate = value.replaceAll("\0", "").trim();
  if (!candidate) return undefined;
  if (candidate.length <= maxChars) return candidate;
  onTruncated?.();
  const end = /[\uD800-\uDBFF]/.test(candidate[maxChars - 1] ?? "") ? maxChars - 1 : maxChars;
  return candidate.slice(0, end).trimEnd();
}

function capturedImageBounds(
  bounds: WindowBounds | null | undefined,
  sourceBounds: WindowBounds,
  imageSize: CapturedImageSize,
): SnapShotAccessibilityNode["bounds"] {
  if (
    bounds === null ||
    bounds === undefined ||
    sourceBounds.width <= 0 ||
    sourceBounds.height <= 0 ||
    imageSize.width <= 0 ||
    imageSize.height <= 0 ||
    ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
  ) {
    return null;
  }
  const scaleX = imageSize.width / sourceBounds.width;
  const scaleY = imageSize.height / sourceBounds.height;
  const left = Math.max(0, Math.round((bounds.x - sourceBounds.x) * scaleX));
  const top = Math.max(0, Math.round((bounds.y - sourceBounds.y) * scaleY));
  const right = Math.min(
    imageSize.width,
    Math.round((bounds.x + bounds.width - sourceBounds.x) * scaleX),
  );
  const bottom = Math.min(
    imageSize.height,
    Math.round((bounds.y + bounds.height - sourceBounds.y) * scaleY),
  );
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}

function clippedStrip(bounds: WindowBounds): string | undefined {
  if (bounds.height <= 1) return `h:${bounds.y},${bounds.height}`;
  if (bounds.width <= 1) return `v:${bounds.x},${bounds.width}`;
  return undefined;
}

function accessibilityNode(
  element: AccessibilityElement,
  elementBounds: WindowBounds | null | undefined,
  sourceBounds: WindowBounds,
  imageSize: CapturedImageSize,
  isRoot: boolean,
  locationsReliable: boolean,
  onTruncated: () => void,
): MutableAccessibilityNode {
  const name = boundedSnapShotString(
    safeProperty(() => element.name),
    1_000,
    onTruncated,
  );
  const value = boundedSnapShotString(
    safeProperty(() => element.value),
    8_000,
    onTruncated,
  );
  const description = boundedSnapShotString(
    safeProperty(() => element.description),
    2_000,
    onTruncated,
  );
  const checked = safeProperty(() => element.checked);
  const expanded = safeProperty(() => element.expanded);
  const state = {
    ...(safeProperty(() => element.active) === true ? { active: true } : {}),
    ...(safeProperty(() => element.busy) === true ? { busy: true } : {}),
    ...(checked === "on" || checked === "off" || checked === "mixed" ? { checked } : {}),
    ...(safeProperty(() => element.editable) === true ? { editable: true } : {}),
    ...(safeProperty(() => element.enabled) === false ? { enabled: false } : {}),
    ...(typeof expanded === "boolean" ? { expanded } : {}),
    ...(safeProperty(() => element.focused) === true ? { focused: true } : {}),
    ...(safeProperty(() => element.selected) === true ? { selected: true } : {}),
    ...(safeProperty(() => element.visible) === false ? { visible: false } : {}),
  };
  const actions = Array.from(
    new Set(
      (safeProperty(() => element.actions) ?? [])
        .map((action) => boundedSnapShotString(action, 100, onTruncated))
        .filter((action): action is string => action !== undefined),
    ),
  );
  if (actions.length > 32) onTruncated();
  return {
    role:
      boundedSnapShotString(
        safeProperty(() => element.role),
        100,
        onTruncated,
      ) ?? "unknown",
    ...(name ? { name } : {}),
    ...(value && value !== name ? { value } : {}),
    ...(description && description !== name && description !== value ? { description } : {}),
    bounds: isRoot
      ? { x: 0, y: 0, width: imageSize.width, height: imageSize.height }
      : locationsReliable
        ? capturedImageBounds(elementBounds, sourceBounds, imageSize)
        : null,
    ...(Object.keys(state).length > 0 ? { state } : {}),
    ...(actions.length > 0 ? { actions: actions.slice(0, 32) } : {}),
    children: [],
  };
}

function isAnonymousGroup(node: SnapShotAccessibilityNode): boolean {
  return (
    node.role === "group" &&
    node.name === undefined &&
    node.value === undefined &&
    node.description === undefined &&
    node.state === undefined &&
    node.actions === undefined
  );
}

function compactAccessibilityNodes(
  node: SnapShotAccessibilityNode,
  isRoot: boolean,
  descendantLocationsReliable: boolean,
): Array<MutableAccessibilityNode> {
  const children = node.children.flatMap((child) =>
    compactAccessibilityNodes(child, false, descendantLocationsReliable),
  );
  const compacted: MutableAccessibilityNode = {
    ...node,
    ...(!isRoot && !descendantLocationsReliable ? { bounds: null } : {}),
    children,
  };
  if (!isRoot && isAnonymousGroup(compacted)) {
    if (children.length === 0) return [];
    if (children.length === 1) return children;
  }
  return [compacted];
}

export function compactAccessibilityTree(
  root: SnapShotAccessibilityNode,
  options: { readonly descendantLocationsReliable?: boolean } = {},
): {
  readonly root: SnapShotAccessibilityNode;
  readonly truncated: boolean;
} {
  const compactedRoot = compactAccessibilityNodes(
    root,
    true,
    options.descendantLocationsReliable !== false,
  )[0]!;
  let nodes = 0;
  let serializedChars = 256;
  let truncated = false;

  const visit = (
    node: SnapShotAccessibilityNode,
    required: boolean,
  ): MutableAccessibilityNode | undefined => {
    const copy: MutableAccessibilityNode = { ...node, children: [] };
    const nodeChars = JSON.stringify(copy).length + 1;
    if (
      !required &&
      (nodes >= SNAP_SHOT_ACCESSIBILITY_MAX_NODES ||
        serializedChars + nodeChars > SNAP_SHOT_ACCESSIBILITY_MAX_SERIALIZED_CHARS)
    ) {
      truncated = true;
      return undefined;
    }
    nodes += 1;
    serializedChars += nodeChars;
    for (const child of node.children) {
      const childCopy = visit(child, false);
      if (!childCopy) break;
      copy.children.push(childCopy);
    }
    return copy;
  };

  return { root: visit(compactedRoot, true)!, truncated };
}

type AccessibleWindowElementTreeOptions = {
  readonly locationsReliable?: boolean;
  readonly onProgress?: (
    root: SnapShotAccessibilityNode,
    truncated: boolean,
    descendantLocationsReliable: boolean,
  ) => void;
  readonly shouldContinue?: () => boolean;
  readonly verifyDescendantLocations?: boolean;
};

export async function accessibleWindowElementTree(
  element: AccessibilityElement,
  sourceBounds: WindowBounds,
  imageSize: CapturedImageSize,
  options: AccessibleWindowElementTreeOptions = {},
): Promise<{ readonly root: SnapShotAccessibilityNode; readonly truncated: boolean } | undefined> {
  if (typeof element.children !== "function") return undefined;
  let nodes = 0;
  let truncated = false;
  let root: MutableAccessibilityNode | undefined;
  const shouldContinue = options.shouldContinue ?? (() => true);
  let descendantLocationVaries = false;
  let rootBounds = sourceBounds;
  // Chromium on macOS clips scrolled-out elements to a 1 px strip at the scroll container's
  // edge. A thin non-separator on an ancestor's edge, or sharing a strip with an unrelated
  // element (when the container is not in the tree), has no real location.
  const clippedStrips = new Map<string, Array<MutableAccessibilityNode>>();
  const ancestors: Array<MutableAccessibilityNode> = [];
  const ancestorFrames: Array<WindowBounds> = [];

  const descendantLocationsReliable = () =>
    options.locationsReliable !== false &&
    (options.verifyDescendantLocations !== true || descendantLocationVaries);

  const visit = async (
    current: AccessibilityElement,
    required: boolean,
    depth: number,
  ): Promise<MutableAccessibilityNode | undefined> => {
    if (!shouldContinue()) {
      truncated = true;
      return undefined;
    }
    if (nodes >= SNAP_SHOT_ACCESSIBILITY_MAX_NODES) {
      truncated = true;
      return undefined;
    }
    const elementBounds = safeProperty(() => current.bounds);
    if (required && elementBounds) rootBounds = elementBounds;
    if (
      !required &&
      elementBounds !== null &&
      elementBounds !== undefined &&
      (Math.abs(elementBounds.x - rootBounds.x) > 2 || Math.abs(elementBounds.y - rootBounds.y) > 2)
    ) {
      descendantLocationVaries = true;
    }
    const node = accessibilityNode(
      current,
      elementBounds,
      sourceBounds,
      imageSize,
      required,
      options.locationsReliable !== false,
      () => {
        truncated = true;
      },
    );
    nodes += 1;
    root ??= node;
    const strip =
      !required && node.bounds && elementBounds && node.role !== "separator"
        ? clippedStrip(elementBounds)
        : undefined;
    if (strip && elementBounds) {
      const near = (a: number, b: number) => Math.abs(a - b) <= 1;
      const onAncestorEdge = ancestorFrames.some((frame) =>
        strip.startsWith("h")
          ? near(elementBounds.y, frame.y) ||
            near(elementBounds.y + elementBounds.height, frame.y + frame.height)
          : near(elementBounds.x, frame.x) ||
            near(elementBounds.x + elementBounds.width, frame.x + frame.width),
      );
      const shared = clippedStrips.get(strip) ?? [];
      const unrelated = shared.filter((other) => !ancestors.includes(other));
      if (onAncestorEdge || unrelated.length > 0) node.bounds = null;
      for (const other of unrelated) other.bounds = null;
      shared.push(node);
      clippedStrips.set(strip, shared);
    }
    options.onProgress?.(root, true, descendantLocationsReliable());

    const readChildren = safeProperty(() => current.children);
    if (typeof readChildren !== "function") return node;
    let children: ReadonlyArray<AccessibilityElement>;
    try {
      children = await readChildren.call(current);
    } catch {
      truncated = true;
      return node;
    }
    if (!shouldContinue()) {
      truncated = true;
      return node;
    }
    if (depth >= MAX_ACCESSIBILITY_TREE_DEPTH && children.length > 0) {
      truncated = true;
      return node;
    }
    const frame = elementBounds ?? (required ? sourceBounds : undefined);
    ancestors.push(node);
    if (frame) ancestorFrames.push(frame);
    try {
      for (const child of children) {
        const childNode = await visit(child, false, depth + 1);
        if (!childNode) break;
        node.children.push(childNode);
        options.onProgress?.(root, true, descendantLocationsReliable());
      }
    } finally {
      ancestors.pop();
      if (frame) ancestorFrames.pop();
    }
    return node;
  };

  const completedRoot = await visit(element, true, 0);
  if (!completedRoot) return undefined;
  const locationsReliable = descendantLocationsReliable();
  const compacted = compactAccessibilityTree(completedRoot, {
    descendantLocationsReliable: locationsReliable,
  });
  const completedTruncated = truncated || compacted.truncated;
  options.onProgress?.(compacted.root, completedTruncated, locationsReliable);
  return { root: compacted.root, truncated: completedTruncated };
}

type WindowBounds = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export function findAccessibleWindow<
  T extends {
    readonly name: string | null;
    readonly bounds: WindowBounds | null;
    readonly active?: boolean;
  },
>(
  windows: readonly T[],
  captured: {
    readonly title: string;
    readonly sourceTitle?: string;
    readonly bounds: WindowBounds;
    readonly clientBounds?: WindowBounds | undefined;
    readonly platform?: NodeJS.Platform;
    readonly bundleId?: string | undefined;
  },
  matchMode: "screen-bounds" | "wayland" = "screen-bounds",
  options: { readonly allowUntitledUniqueBounds?: boolean } = {},
): T | undefined {
  const normalizeTitle = (value: string) => {
    const title = value.trim();
    // Terminal apps can animate a leading CLI spinner between capture and AT-SPI lookup.
    return matchMode === "wayland" ? title.replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?:\s+|$)/u, "") : title;
  };
  const titles = new Set(
    [captured.title, captured.sourceTitle ?? ""].map(normalizeTitle).filter(Boolean),
  );
  // Wayland accessibility providers can expose window size without a screen position.
  const boundsKeys =
    matchMode === "wayland"
      ? (["width", "height"] as const)
      : (["x", "y", "width", "height"] as const);
  const candidateBounds =
    matchMode === "wayland" && captured.clientBounds
      ? [captured.bounds, captured.clientBounds]
      : [captured.bounds];
  const matchesBounds = (window: T) => {
    const bounds = window.bounds;
    return (
      bounds !== null &&
      candidateBounds.some((candidate) =>
        boundsKeys.every((key) => Math.abs(bounds[key] - candidate[key]) <= 2),
      )
    );
  };
  if (titles.size > 0) {
    const matches = windows.filter(
      (window) => titles.has(normalizeTitle(window.name ?? "")) && matchesBounds(window),
    );
    if (matches.length === 1) return matches[0];
    const activeMatches = matches.filter((window) => safeProperty(() => window.active) === true);
    if (activeMatches.length === 1) return activeMatches[0];
    if (matches.length > 1) return undefined;
    const browserMatch = findBrowserTitleMatch(windows, titles, captured, matchMode, matchesBounds);
    if (browserMatch) return browserMatch;
  }
  // GTK4 frames may be unnamed; accept only a PID-scoped unique bounds match, never size alone.
  if (!options.allowUntitledUniqueBounds) return undefined;
  const boundsMatches = windows.filter(
    (window) => normalizeTitle(window.name ?? "") === "" && matchesBounds(window),
  );
  return boundsMatches.length === 1 ? boundsMatches[0] : undefined;
}

// Chrome's macOS AX title can append the browser and profile to the captured page title.
function findBrowserTitleMatch<T extends { readonly name?: string | null }>(
  windows: readonly T[],
  titles: ReadonlySet<string>,
  captured: { readonly platform?: NodeJS.Platform; readonly bundleId?: string | undefined },
  matchMode: "screen-bounds" | "wayland",
  matchesBounds: (window: T) => boolean,
): T | undefined {
  if (captured.platform !== "darwin" || matchMode !== "screen-bounds") return undefined;
  const browserName = /^com\.google\.Chrome(?:\.(?:beta|dev|canary))?$/.test(
    captured.bundleId ?? "",
  )
    ? "Google Chrome"
    : captured.bundleId === "org.chromium.Chromium"
      ? "Chromium"
      : undefined;
  if (!browserName) return undefined;
  const browserMatches = windows.filter((window) => {
    if (!matchesBounds(window)) return false;
    const name = window.name?.trim() ?? "";
    return [...titles].some((title) => {
      const prefix = `${title} - ${browserName}`;
      return (
        name === prefix ||
        (name.startsWith(prefix) && /^ [–—-] \S.*$/u.test(name.slice(prefix.length)))
      );
    });
  });
  return browserMatches.length === 1 ? browserMatches[0] : undefined;
}

// Keyed by the lowercase tokens parseKeybindingShortcut stores; Electron has no `ArrowUp` token.
const ELECTRON_KEY_NAMES: Readonly<Record<string, string>> = {
  " ": "Space",
  "+": "Plus",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  arrowup: "Up",
  escape: "Esc",
};

export function sameSnapShotShortcut(left: SnapShotShortcut, right: SnapShotShortcut): boolean {
  if (isModifierPairShortcut(left) || isModifierPairShortcut(right)) {
    return (
      isModifierPairShortcut(left) &&
      isModifierPairShortcut(right) &&
      snapShotShortcutModifierPair(left) === snapShotShortcutModifierPair(right)
    );
  }
  return toElectronAccelerator(left) === toElectronAccelerator(right);
}

export function toElectronAccelerator(shortcut: SnapShotKeyChord): string {
  const parts: string[] = [];
  if (shortcut.modKey) parts.push("CommandOrControl");
  if (shortcut.metaKey) parts.push("Super");
  if (shortcut.ctrlKey) parts.push("Control");
  if (shortcut.altKey) parts.push("Alt");
  if (shortcut.shiftKey) parts.push("Shift");
  parts.push(ELECTRON_KEY_NAMES[shortcut.key] ?? shortcut.key.toUpperCase());
  return parts.join("+");
}

export function isWaylandSession(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): boolean {
  if (platform !== "linux") return false;
  if (
    environment.XDG_SESSION_TYPE?.toLowerCase() === "wayland" ||
    Boolean(environment.WAYLAND_DISPLAY)
  ) {
    return true;
  }
  if (environment.XDG_SESSION_TYPE?.toLowerCase() === "x11") return false;
  const runtimeDirectory = environment.XDG_RUNTIME_DIR;
  if (!runtimeDirectory) return false;
  try {
    const liveSockets = new Set(
      NodeFS.readFileSync("/proc/net/unix", "utf8")
        .split("\n")
        .flatMap((line) => line.match(/\s(\/.*)$/)?.[1] ?? []),
    );
    return NodeFS.readdirSync(runtimeDirectory, { withFileTypes: true }).some(
      (entry) =>
        /^wayland-\d+$/.test(entry.name) &&
        entry.isSocket() &&
        liveSockets.has(NodePath.join(runtimeDirectory, entry.name)),
    );
  } catch {
    return false;
  }
}
