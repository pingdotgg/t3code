// oxlint-disable effecttsgo/global-timers -- Event coalescing runs within the viewer's Playwright callbacks.
import {
  PREVIEW_ACCESSIBILITY_MAX_BYTES,
  PREVIEW_ACCESSIBILITY_MAX_NODES,
  PreviewAccessibility,
  PreviewAccessibleRole,
  PreviewAccessibleNode,
  type PreviewAccessibilityUpdate,
} from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";
import type { CDPSession } from "playwright-core";
import { rawAsset } from "../rawAsset.ts";

const visibleText = rawAsset("preview/visibleText.raw.js");
const WORLD = "t3-preview-accessibility";
const SCROLL_BINDING = "t3PreviewScrolled";
const isNode = Schema.is(PreviewAccessibleNode);
const isRole = Schema.is(PreviewAccessibleRole);

interface Geometry {
  readonly box: readonly [number, number, number, number] | null;
  readonly lines: PreviewAccessibleNode["lines"];
  readonly nested?: boolean;
  readonly masked?: boolean;
  readonly password?: boolean;
  readonly hasMin?: boolean;
  readonly hasMax?: boolean;
  readonly floating?: boolean;
  /** Loose page text rather than a control, heading or image. */
  readonly plain?: boolean;
  /** Inside a link whose author named it explicitly. */
  readonly labelledLink?: boolean;
}

const readNode = async (
  session: CDPSession,
  objectId: string,
  { box, lines, nested, masked, password, hasMin, hasMax, floating, plain, labelledLink }: Geometry,
): Promise<PreviewAccessibleNode | null> => {
  if (masked) return null;
  if (plain) {
    // Its accessible node would add nothing, and building one for a long log takes seconds.
    const { node } = await session.send("DOM.describeNode", { objectId });
    return { id: node.backendNodeId, role: "text", lines, ...(floating && { floating }) };
  }
  // This also subscribes the session to the control's nonvisual changes (e.g. aria-label).
  const { nodes } = await session.send("Accessibility.getAXNodeAndAncestors", { objectId });
  const node = nodes[0];
  if (!node?.backendDOMNodeId) return null;
  const id = node.backendDOMNodeId;
  // The inner element owns the text geometry. Preserve both roles for a linked
  // headline, whichever way around the author nested the heading and link.
  const parent = nodes.slice(1).find((n) => !n.ignored && n.role?.value !== "generic");
  const control = node.role?.value === "heading" && parent?.role?.value === "link" ? parent : node;
  const roleName: unknown = control.role?.value;
  const role = roleName === "image" ? "img" : roleName;
  const rawName: unknown = (labelledLink ? control : node).name?.value;
  const name = typeof rawName === "string" ? rawName.trim().slice(0, 2048) : "";
  // Label text may be ignored by Chromium because it also names its associated input.
  if (node.ignored || !isRole(role)) {
    return lines.length ? { id, role: "text", lines, ...(floating && { floating }) } : null;
  }
  const property = (key: string, source = control): unknown =>
    source.properties?.find((p) => p.name === key)?.value.value;
  const state = (key: string) => {
    const v = property(key);
    return v === "mixed"
      ? "mixed"
      : v === true || v === "true"
        ? "true"
        : v === false || v === "false"
          ? "false"
          : undefined;
  };
  const checked = state("checked");
  const pressed = state("pressed");
  const levelOwner =
    role === "link" && parent?.role?.value === "heading" && parent.name?.value === node.name?.value
      ? parent
      : node;
  const level = property("level", levelOwner);
  const expanded = property("expanded");
  const selected = property("selected");
  const value: unknown = node.value?.value;
  const field =
    role === "textbox" ||
    role === "searchbox" ||
    role === "combobox" ||
    role === "spinbutton" ||
    role === "slider";
  const number = (raw: unknown) =>
    (role === "slider" || role === "spinbutton") && raw !== undefined && raw !== ""
      ? Number(raw)
      : NaN;
  const now = number(value);
  // Chromium fills omitted valuemin/valuemax with 0, so only read bounds present on the element.
  const min = hasMin ? number(property("valuemin")) : NaN;
  const max = hasMax ? number(property("valuemax")) : NaN;
  const validRange = !Number.isFinite(min) || !Number.isFinite(max) || max > min;
  // Password fields expose their accessible label and box so assistive tech can find them,
  // but never read or transmit their value.
  const label =
    !password && field && (typeof value === "string" || typeof value === "number") && String(value)
      ? String(value).slice(0, 2048)
      : name;
  // An unnamed control is still something to find and operate.
  const operable =
    field || role === "button" || role === "checkbox" || role === "radio" || role === "switch";
  const useBox =
    box &&
    (label || operable) &&
    (!nested || role === "button") &&
    (lines.length === 0 || (role === "button" && lines.length === 1));
  if (!useBox && !lines.length) return null;
  return {
    id,
    role,
    ...(floating && { floating }),
    ...(name ? { name } : {}),
    ...(typeof level === "number" && level >= 1 && level <= 6 ? { level } : {}),
    ...(checked !== undefined ? { checked } : {}),
    ...(pressed !== undefined ? { pressed } : {}),
    ...(typeof expanded === "boolean" ? { expanded } : {}),
    ...(typeof selected === "boolean" ? { selected } : {}),
    ...(property("disabled") === true ? { disabled: true } : {}),
    ...(property("focused") === true ? { focused: true } : {}),
    ...(Number.isFinite(now) ? { value: now } : {}),
    ...(validRange && Number.isFinite(min) ? { min } : {}),
    ...(validRange && Number.isFinite(max) ? { max } : {}),
    lines: useBox ? [[...box, label.replace(/[\r\n]+/g, " ")]] : lines,
  };
};

let reads = 0;

interface IsolatedWorldCache {
  executionContextId: number | undefined;
}

async function resolveWorld(session: CDPSession, cache?: IsolatedWorldCache): Promise<number> {
  if (cache?.executionContextId !== undefined) return cache.executionContextId;
  const { frameTree } = await session.send("Page.getFrameTree");
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: WORLD,
  });
  // Without Runtime.enable, a binding reaches only the worlds that exist when it is added.
  await session.send("Runtime.addBinding", { name: SCROLL_BINDING, executionContextName: WORLD });
  if (cache) cache.executionContextId = executionContextId;
  return executionContextId;
}

// Keep remote DOM handles in this viewer's CDP session. No Playwright aria-ref or focus changes.
async function readPreviewAccessibility(
  session: CDPSession,
  current = () => true,
  world?: IsolatedWorldCache,
): Promise<PreviewAccessibility | null> {
  // Viewers of a desktop tab share its debugger, so releasing a group must free only this read's.
  const objectGroup = `t3-preview-visible-${++reads}`;
  const invoke = async () => {
    const executionContextId = await resolveWorld(session, world);
    return session.send("Runtime.callFunctionOn", {
      executionContextId,
      objectGroup,
      functionDeclaration: visibleText,
      arguments: [
        { value: PREVIEW_ACCESSIBILITY_MAX_NODES },
        { value: PreviewAccessibleRole.literals },
      ],
    });
  };
  try {
    let response;
    try {
      response = await invoke();
    } catch (error) {
      if (world?.executionContextId === undefined) throw error;
      world.executionContextId = undefined;
      response = await invoke();
    }
    const objectId = response.result.objectId;
    if (!objectId) return null;
    const [elements, layout] = await Promise.all([
      session.send("Runtime.getProperties", { objectId, ownProperties: true }),
      session.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function() { return this.layout; }",
        returnByValue: true,
      }),
    ]);
    const { width, height, items } = layout.result.value as {
      width: number;
      height: number;
      items: Geometry[];
    };
    const nodes: PreviewAccessibleNode[] = [];
    const page = { width, height, nodes };
    let bytes = Buffer.byteLength(JSON.stringify({ type: "accessibility", page }));
    const handles = new Map(
      elements.result.map(({ name, value }) => [Number(name), value?.objectId]),
    );
    for (let start = 0; start < items.length; start += 24) {
      if (!current()) return null;
      const batch = await Promise.all(
        items.slice(start, start + 24).map((geometry, i) => {
          const handle = handles.get(start + i);
          // A single element can disappear while the rest of the page stays readable.
          return handle ? readNode(session, handle, geometry).catch(() => null) : null;
        }),
      );
      for (const node of batch) {
        if (!node || !isNode(node)) continue;
        bytes += Buffer.byteLength(JSON.stringify(node)) + (nodes.length ? 1 : 0);
        if (bytes > PREVIEW_ACCESSIBILITY_MAX_BYTES) return page;
        nodes.push(node);
      }
    }
    return page;
  } finally {
    await session.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => undefined);
  }
}

// A frame can change the geometry without changing the AX tree (scrolling), and a
// label can change without painting a frame. Coalesce both, independently of JPEG acks.
export function watchPreviewAccessibility(
  session: CDPSession,
  publish: (page: PreviewAccessibilityUpdate) => void,
) {
  let active = false;
  let blocked = false;
  let generation = 0;
  let busy = false;
  let dirty = false;
  let last: string | undefined;
  let offset: { x: number; y: number } | undefined;
  let moving = false;
  let settling = false;
  let failed = false;
  let cost = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const world: IsolatedWorldCache = { executionContextId: undefined };
  function schedule() {
    if (!active || blocked) return;
    dirty = true;
    if (busy || timer !== null) return;
    timer = setTimeout(
      () => {
        timer = null;
        void read();
      },
      // Reads share the page's main thread, so they wait for a pause in scrolling and typing. An
      // animated page changes on every frame: rest in proportion to what a read costs it.
      settling ? 200 : last === undefined && !failed ? 0 : Math.max(120, cost * 4),
    );
  }
  async function read() {
    const before = generation;
    dirty = false;
    busy = true;
    settling = false;
    // Navigation can destroy a context mid-read. Never keep stale labels on the new page.
    const started = performance.now();
    const snapshot = await readPreviewAccessibility(
      session,
      () => before === generation,
      world,
    ).catch(() => {
      world.executionContextId = undefined;
      return null;
    });
    cost = Math.min(500, performance.now() - started);
    if (before === generation) {
      const key = JSON.stringify(snapshot);
      if (moving || key !== last) {
        publish(snapshot);
        last = key;
      }
      moving = false;
      // A live navigation may lose its isolated world after the final frame.
      if (!snapshot && !failed) dirty = true;
      failed = !snapshot;
    }
    busy = false;
    if (dirty) schedule();
  }
  function invalidate() {
    generation++;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    dirty = false;
    last = undefined;
  }
  // Only a new document. Sites rewrite the URL's hash while scrolling, and clearing the text for
  // that would lose a screen reader's place.
  function navigate({ frame }: { frame: { parentId?: string } }) {
    if (frame.parentId || !active) return;
    world.executionContextId = undefined;
    invalidate();
    offset = undefined;
    moving = settling = false;
    if (!blocked) {
      publish(null);
      schedule();
    }
  }
  function moved() {
    if (!active || blocked) return;
    invalidate();
    if (!moving) publish("moving");
    moving = settling = true;
    schedule();
  }
  // Reports nested scrollers, which the video's scroll offset leaves out.
  function called({ name }: { name: string }) {
    if (name === SCROLL_BINDING) moved();
  }
  return {
    frame() {
      if (!active) {
        active = true;
        session.on("Accessibility.nodesUpdated", schedule);
        session.on("Page.frameNavigated", navigate);
        session.on("Runtime.bindingCalled", called);
        void session.send("Page.enable").catch(() => undefined);
        if (!blocked) void session.send("Accessibility.enable").catch(() => undefined);
      }
      schedule();
    },
    scroll(x: number, y: number) {
      const changed = offset && (offset.x !== x || offset.y !== y);
      offset = { x, y };
      if (changed) moved();
    },
    /** The viewer is typing, pressing or scrolling: put off a read that would compete with it. */
    input() {
      if (!busy && timer === null) return;
      generation++;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      settling = true;
      schedule();
    },
    setBlocked(value: boolean) {
      if (blocked === value) return;
      blocked = value;
      invalidate();
      moving = false;
      if (active)
        void session
          .send(blocked ? "Accessibility.disable" : "Accessibility.enable")
          .catch(() => undefined);
      if (!blocked) schedule();
    },
    stop() {
      active = false;
      world.executionContextId = undefined;
      invalidate();
      session.off("Accessibility.nodesUpdated", schedule);
      session.off("Page.frameNavigated", navigate);
      session.off("Runtime.bindingCalled", called);
      // The per-viewer CDP session is detached by the viewer scope.
    },
  };
}
