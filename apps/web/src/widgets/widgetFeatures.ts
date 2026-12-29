import { McpAppHostRefusal } from "@t3tools/client-runtime/mcp-apps";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidgetChange, ThreadWidgetData } from "@t3tools/contracts/threadWidget";
import {
  T3_HOST_API_PREFIX,
  T3_HOST_API_VERSION,
  type T3Command,
  type T3Data,
  type T3HostEvents,
  type T3Status,
  type T3ThreadInfo,
  type T3Tone,
  type T3View,
  widgetIconDataUrl,
} from "@t3tools/shared/mcpAppHostApi";
import * as Predicate from "effect/Predicate";

import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { randomUUID } from "../lib/utils";
import { useRightPanelStore } from "../rightPanelStore";
import { closePeek, openWidget, setWidgetLive, widgetKey } from "./widgetLiveStore";
import type { WidgetPin } from "./widgetPinsStore";

/** What each event carries to the page; `data` comes with the version the page orders it by. */
export type WidgetWireEvents = Omit<T3HostEvents, "data"> & {
  readonly data: { readonly data: T3Data; readonly version: number };
};

/** The running app a call came from, and what T3 can do for it there. */
export interface WidgetFeatureHost {
  readonly view: () => T3View;
  /** Whether the user has T3's window in front of them. */
  readonly watched: () => boolean;
  readonly thread: () => T3ThreadInfo | null;
  /** The user just clicked or typed in the app, not elsewhere in T3. */
  readonly clicked: () => boolean;
  readonly send: (text: string) => Promise<void>;
  readonly confirm: (question: string) => Promise<boolean>;
  readonly emit: <Name extends keyof WidgetWireEvents>(
    name: Name,
    value: WidgetWireEvents[Name],
  ) => void;
  /** Absent for an app that is only shown in the conversation. */
  readonly widget?: WidgetHost | undefined;
}
export interface WidgetHost {
  readonly threadRef: ScopedThreadRef;
  readonly pinId: string;
  readonly pin: () => WidgetPin | undefined;
  /** Resolves to the widget's new version, or undefined when it was not saved. */
  readonly change: (change: ThreadWidgetChange) => Promise<number | undefined>;
  readonly draft: (text: string) => boolean;
  readonly onReady: (emit: WidgetFeatureHost["emit"]) => void;
}

type Params = Readonly<Record<PropertyKey, unknown>>;
type Answer = void | boolean | { readonly value: unknown };
type Feature<Host> = (params: Params, host: Host) => Answer | Promise<Answer>;
type PinnedHost = WidgetFeatureHost & { readonly widget: WidgetHost };

const MAX_COMMANDS = 12;
const TONES: ReadonlyArray<T3Tone> = ["info", "success", "warning", "error"];

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : undefined;
const required = (value: unknown, max: number, name: string) => {
  const found = text(value, max);
  if (found === undefined) throw new McpAppHostRefusal({ message: `${name} needs text.` });
  return found;
};
const readTone = (value: unknown) => TONES.find((tone) => tone === value);
const between = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : undefined;

const keyOf = ({ widget }: PinnedHost) => widgetKey(widget.threadRef, widget.pinId);
const saves = new WeakMap<WidgetHost, { pending: number; version: number }>();
const change = async ({ widget }: PinnedHost, edit: ThreadWidgetChange) => {
  const save = saves.get(widget) ?? { pending: 0, version: 0 };
  saves.set(widget, save);
  save.pending += 1;
  const version = await widget.change(edit).finally(() => (save.pending -= 1));
  save.version = Math.max(save.version, version ?? 0);
  return version !== undefined;
};
/** The pin, unless a change made here has yet to reach it: comparing with that would drop the next. */
const settledPin = ({ widget }: PinnedHost) => {
  const pin = widget.pin();
  const save = saves.get(widget);
  return save && (save.pending > 0 || (pin?.version ?? 0) < save.version) ? undefined : pin;
};

/** Any app T3 shows can call these. */
const APP_FEATURES: Readonly<Record<string, Feature<WidgetFeatureHost>>> = {
  send: ({ text: message }, host) => host.send(required(message, 20_000, "send")),
  confirm: ({ question }, host) => host.confirm(required(question, 500, "confirm")),
  copy: async ({ text: copied }, host) =>
    host.clicked() && typeof copied === "string" && (await writeTextToClipboard(copied)) !== false,
};

/** These need an icon in the header, so only a pinned app has them. */
const WIDGET_FEATURES: Readonly<Record<string, Feature<PinnedHost>>> = {
  notify: (params, host) => {
    const body = text(params.body, 300);
    return change(host, {
      type: "notify",
      notification: {
        id: text(params.id, 100) ?? randomUUID(),
        title: required(params.title, 120, "notify"),
        ...(body === undefined ? {} : { body }),
        ...(params.data === undefined || JSON.stringify(params.data).length > 4096
          ? {}
          : { data: params.data as ThreadWidgetData[string] }),
        tone: readTone(params.tone) ?? "info",
        at: new Date().toISOString(),
        read: host.watched() && (host.view() === "panel" || host.view() === "cover"),
      },
    });
  },
  clearNotifications: ({ id }, host) =>
    change(host, { type: "dismiss", ...(typeof id === "string" ? { id } : {}) }),
  setBadge: ({ count }, host) => {
    const badge = Math.round(between(count, 0, 9999) ?? 0) || null;
    const pin = settledPin(host);
    return (
      (pin !== undefined && (pin.badge ?? null) === badge) || change(host, { type: "set", badge })
    );
  },
  setStatus: ({ status }, host) => {
    if (!Predicate.isObject(status)) return setWidgetLive("status", keyOf(host), undefined);
    const label = text(status.text, 80);
    const tone = readTone(status.tone);
    const progress = between(status.progress, 0, 1);
    const next: T3Status = {
      ...(label === undefined ? {} : { text: label }),
      ...(tone === undefined ? {} : { tone }),
      ...(progress === undefined ? {} : { progress }),
    };
    setWidgetLive("status", keyOf(host), next);
  },
  setIdentity: (params, host) => {
    const name = text(params.title, 40);
    const icon = widgetIconDataUrl(params.icon);
    const pin = settledPin(host);
    const next = {
      ...(name === undefined || name === pin?.name ? {} : { name }),
      ...(icon === undefined || icon === pin?.icon ? {} : { icon }),
    };
    if (params.icon !== undefined && icon === undefined) return false;
    return Object.keys(next).length === 0 || change(host, { type: "set", ...next });
  },
  setCommands: ({ commands }, host) => {
    const next = (Array.isArray(commands) ? commands : []).flatMap((entry): T3Command[] => {
      const id = Predicate.isObject(entry) ? text(entry.id, 100) : undefined;
      const title = Predicate.isObject(entry) ? text(entry.title, 60) : undefined;
      return id === undefined || title === undefined
        ? []
        : [{ id, title, open: (entry as T3Command).open !== false }];
    });
    setWidgetLive("commands", keyOf(host), next.slice(0, MAX_COMMANDS));
  },
  setPeek: ({ height }, host) => {
    const peekHeight = Math.round(between(height, 80, 480) ?? 0) || null;
    const pin = settledPin(host);
    return (
      (pin !== undefined && (pin.peekHeight ?? null) === peekHeight) ||
      change(host, { type: "set", peekHeight })
    );
  },
  setContext: ({ context }, host) => {
    const label = Predicate.isObject(context) ? text(context.label, 80) : undefined;
    const details = Predicate.isObject(context) ? text(context.text, 4_000) : undefined;
    setWidgetLive(
      "context",
      keyOf(host),
      label === undefined || details === undefined ? undefined : { label, text: details },
    );
  },
  open: ({ view }, host) => {
    const pin = host.widget.pin();
    if (pin === undefined || !host.clicked()) return false;
    openWidget(
      host.widget.threadRef,
      pin,
      view === "cover" ? "cover" : view === "panel" ? "side" : undefined,
    );
    return true;
  },
  close: (_params, host) => {
    if (host.view() === "peek") closePeek();
    else if (host.view() !== "hidden") {
      useRightPanelStore.getState().close(host.widget.threadRef);
    }
  },
  draft: ({ text: draft }, host) =>
    host.view() !== "hidden" && host.widget.draft(required(draft, 20_000, "draft")),
  save: async ({ patch }, host) => ({
    value: Predicate.isObject(patch)
      ? ((await host.widget.change({ type: "data", patch: patch as ThreadWidgetData })) ?? null)
      : null,
  }),
};

/** The `t3/` requests one running app can make, `hello` first. */
export function makeWidgetExtensions(host: WidgetFeatureHost) {
  const { widget } = host;
  const handlers: Array<readonly [string, (params: Params) => Answer | Promise<Answer>]> = [
    ...Object.entries(APP_FEATURES).map(
      ([name, run]) => [name, (params: Params) => run(params, host)] as const,
    ),
    ...(widget === undefined
      ? []
      : Object.entries(WIDGET_FEATURES).map(
          ([name, run]) => [name, (params: Params) => run(params, { ...host, widget })] as const,
        )),
  ];
  const extensions = new Map<string, (params: Params) => Promise<unknown>>(
    handlers.map(([name, run]) => [
      `${T3_HOST_API_PREFIX}${name}`,
      async (params) => {
        const answer = await run(params);
        return typeof answer === "object" ? answer : { done: answer !== false };
      },
    ]),
  );
  extensions.set(`${T3_HOST_API_PREFIX}hello`, async () => {
    // Its answer must arrive before anything that was waiting for the app.
    if (widget) setTimeout(() => widget.onReady(host.emit));
    const pin = widget?.pin();
    return {
      version: T3_HOST_API_VERSION,
      features: handlers.map(([name]) => name),
      view: host.view(),
      thread: host.thread(),
      ...(pin === undefined ? {} : { data: { data: pin.data, version: pin.version } }),
    };
  });
  return extensions;
}
