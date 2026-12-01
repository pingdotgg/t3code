// @effect-diagnostics globalFetchInEffect:off - Hub helper endpoints take the hub ticket in the URL, like the stream client.
// Ported from apps/web/src/components/device/deviceHubApi.ts and deviceFold.ts, wrapped in Effect.
import {
  type DeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/device/hub-access";
import type { DevicePlatform } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface DeviceAxElement {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  /** Normalized to the displayed screen: 0..1 on both axes. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DeviceEventLogEntry {
  readonly id: number;
  readonly timestamp: string;
  readonly kind: string;
  readonly summary: string;
}

export interface DeviceHubTarget {
  readonly access: DeviceHubAccess;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
}

const vendorBase = (target: DeviceHubTarget) =>
  `${target.access.httpBase}${target.platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu"}`;

const hubUrl = (target: DeviceHubTarget, path: string, params?: Record<string, string>) => {
  const search = params ? `?${new URLSearchParams(params).toString()}` : "";
  return withDeviceHubQuery(`${vendorBase(target)}${path}${search}`, target.access);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOr = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const fetchJson = (access: DeviceHubAccess, url: string, init: RequestInit = {}) =>
  Effect.tryPromise({
    try: (signal) =>
      fetch(url, {
        cache: "no-store",
        credentials: access.credentials ? "include" : "same-origin",
        ...init,
        signal,
      }),
    catch: (cause) => String(cause),
  }).pipe(
    Effect.flatMap((response) =>
      Effect.tryPromise({ try: (): Promise<unknown> => response.json(), catch: String }).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map((payload) => ({ ok: response.ok, status: response.status, payload })),
      ),
    ),
  );

const AX_ELEMENT_LIMIT = 500;

const flattenIosAxTree = (roots: ReadonlyArray<unknown>): ReadonlyArray<DeviceAxElement> => {
  const first = roots[0];
  const rootFrame = isRecord(first) && isRecord(first.frame) ? first.frame : null;
  const screenWidth = Math.max(1, numberOr(rootFrame?.width, 1));
  const screenHeight = Math.max(1, numberOr(rootFrame?.height, 1));
  const elements: DeviceAxElement[] = [];
  const visit = (node: unknown, path: string) => {
    if (elements.length >= AX_ELEMENT_LIMIT || !isRecord(node) || !isRecord(node.frame)) return;
    const frame = node.frame;
    const width = numberOr(frame.width, 0);
    const height = numberOr(frame.height, 0);
    const coversScreen =
      Math.abs(width - screenWidth) < 0.5 && Math.abs(height - screenHeight) < 0.5;
    if (!coversScreen && width > 0 && height > 0) {
      elements.push({
        id: typeof node.AXUniqueId === "string" ? node.AXUniqueId : path,
        label: typeof node.AXLabel === "string" ? node.AXLabel : "",
        role: typeof node.type === "string" ? node.type : "",
        x: numberOr(frame.x, 0) / screenWidth,
        y: numberOr(frame.y, 0) / screenHeight,
        width: width / screenWidth,
        height: height / screenHeight,
      });
    }
    const children = Array.isArray(node.children) ? node.children : [];
    children.forEach((child, index) => visit(child, `${path}.${index}`));
  };
  roots.forEach((root, index) => visit(root, String(index)));
  return elements;
};

const flattenAndroidAxTree = (payload: unknown): ReadonlyArray<DeviceAxElement> | null => {
  if (!isRecord(payload) || !Array.isArray(payload.nodes)) return null;
  const nodes = payload.nodes.filter(
    (node): node is Record<string, unknown> => isRecord(node) && isRecord(node.bounds),
  );
  const root = nodes[0]?.bounds as Record<string, unknown> | undefined;
  const screenWidth = Math.max(1, numberOr(root?.right, 1));
  const screenHeight = Math.max(1, numberOr(root?.bottom, 1));
  return nodes.slice(1).flatMap((node): DeviceAxElement[] => {
    const bounds = node.bounds as Record<string, unknown>;
    const left = numberOr(bounds.left, 0);
    const top = numberOr(bounds.top, 0);
    const width = (numberOr(bounds.right, left) - left) / screenWidth;
    const height = (numberOr(bounds.bottom, top) - top) / screenHeight;
    const text = typeof node.text === "string" ? node.text : "";
    const description = typeof node.contentDescription === "string" ? node.contentDescription : "";
    const label = text || description;
    if (width >= 0.95 && height >= 0.9) return [];
    if (!label && node.clickable !== true) return [];
    const className = typeof node.className === "string" ? node.className : "";
    return [
      {
        id: String(node.id ?? ""),
        label,
        role: className.split(".").at(-1) ?? "",
        x: left / screenWidth,
        y: top / screenHeight,
        width,
        height,
      },
    ];
  });
};

/** The on-screen accessibility elements; fails when the hub could not read them. */
export const fetchDeviceAxElements = (target: DeviceHubTarget) =>
  (target.platform === "ios"
    ? fetchJson(target.access, hubUrl(target, `/helper/${encodeURIComponent(target.deviceId)}/ax`))
    : fetchJson(target.access, hubUrl(target, "/api/accessibility", { device: target.deviceId }))
  ).pipe(
    Effect.flatMap(({ ok, status, payload }) => {
      if (!ok) return Effect.fail(String(status));
      const elements =
        target.platform === "ios"
          ? Array.isArray(payload)
            ? flattenIosAxTree(payload)
            : null
          : flattenAndroidAxTree(payload);
      return elements === null
        ? Effect.fail("Unexpected accessibility payload.")
        : Effect.succeed(elements);
    }),
  );

const eventSource = (target: DeviceHubTarget, url: string) =>
  Stream.callback<unknown, string>((queue) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const source = new EventSource(url, { withCredentials: target.access.credentials });
          source.addEventListener("message", (event) => {
            try {
              Queue.offerUnsafe(queue, JSON.parse(String(event.data)));
            } catch {}
          });
          return source;
        },
        catch: String,
      }),
      (source) => Effect.sync(() => source.close()),
    ),
  );

/** The iOS foreground app, `null` on the home screen; Android reports none. */
export const deviceForeground = (target: DeviceHubTarget) =>
  target.platform !== "ios"
    ? Stream.empty
    : eventSource(target, hubUrl(target, "/appstate", { device: target.deviceId })).pipe(
        Stream.filterMap((data) => {
          if (!isRecord(data)) return Result.fail(undefined);
          if (data.bundleId === null || data.bundleId === "") return Result.succeed(null);
          return typeof data.bundleId === "string"
            ? Result.succeed(data.bundleId)
            : Result.fail(undefined);
        }),
      );

const toEventLogEntry = (raw: unknown): DeviceEventLogEntry | null => {
  if (!isRecord(raw) || typeof raw.id !== "number") return null;
  return {
    id: raw.id,
    timestamp: typeof raw.timestamp === "string" ? raw.timestamp : "",
    kind: typeof raw.kind === "string" ? raw.kind : "",
    summary:
      typeof raw.summary === "string" ? raw.summary : typeof raw.msg === "string" ? raw.msg : "",
  };
};

export const DEVICE_EVENT_LOG_LIMIT = 100;

/** A reset batch replaces the log; the log keeps the newest entries up to the limit. */
export function appendDeviceEventLog(
  current: ReadonlyArray<DeviceEventLogEntry>,
  incoming: ReadonlyArray<DeviceEventLogEntry>,
  reset: boolean,
): ReadonlyArray<DeviceEventLogEntry> {
  const merged = reset ? [...incoming] : [...current, ...incoming];
  return merged.length > DEVICE_EVENT_LOG_LIMIT ? merged.slice(-DEVICE_EVENT_LOG_LIMIT) : merged;
}

/** iOS helper events as batches; a `reset` batch replaces what came before. */
export const deviceEventLog = (target: DeviceHubTarget) =>
  target.platform !== "ios"
    ? Stream.empty
    : eventSource(
        target,
        hubUrl(target, "/api/event-log/events", { device: target.deviceId, limit: "100" }),
      ).pipe(
        Stream.filterMap((data) => {
          if (!isRecord(data)) return Result.fail(undefined);
          if (Array.isArray(data.events)) {
            return Result.succeed({
              entries: data.events.flatMap((raw) => toEventLogEntry(raw) ?? []),
              reset: true,
            });
          }
          const entry = toEventLogEntry(data.event);
          return entry
            ? Result.succeed({ entries: [entry], reset: false })
            : Result.fail(undefined);
        }),
      );

export type AndroidFoldPosture = "closed" | "opened";

export interface AndroidFoldState {
  readonly supported: boolean;
  readonly posture: "closed" | "half_opened" | "opened" | "flipped" | "tent" | null;
  readonly hingeAngle: number | null;
}

export const foldAngle = (fold: AndroidFoldState) =>
  fold.hingeAngle ?? (fold.posture === "closed" ? 0 : 180);

const parseFold = (payload: unknown): AndroidFoldState | null => {
  if (!isRecord(payload) || payload.ok !== true || !isRecord(payload.fold)) return null;
  const { supported, posture, hingeAngle } = payload.fold;
  if (
    typeof supported !== "boolean" ||
    (posture !== null &&
      posture !== "closed" &&
      posture !== "half_opened" &&
      posture !== "opened" &&
      posture !== "flipped" &&
      posture !== "tent") ||
    (hingeAngle !== null && (typeof hingeAngle !== "number" || !Number.isFinite(hingeAngle)))
  ) {
    return null;
  }
  return { supported, posture, hingeAngle };
};

/** Reads the fold, or sets it when `posture` is given; fails with a message to show. */
export const androidFold = (
  access: DeviceHubAccess,
  deviceId: string,
  resolve: MFunctionType,
  posture?: AndroidFoldPosture,
) =>
  fetchJson(
    access,
    withDeviceHubQuery(
      `${access.httpBase}/vendor/serve-emu/api/fold?${new URLSearchParams({ device: deviceId })}`,
      access,
    ),
    {
      method: posture ? "POST" : "GET",
      ...(posture
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ posture }) }
        : {}),
    },
  ).pipe(
    Effect.flatMap(({ ok, status, payload }) => {
      if (!ok) {
        const error = isRecord(payload) ? payload.error : null;
        return Effect.fail(
          typeof error === "string"
            ? error
            : resolve(msg("Fold command failed ({status}).", { status })),
        );
      }
      const fold = parseFold(payload);
      return fold === null
        ? Effect.fail(resolve(msg("Unexpected Android fold response.")))
        : Effect.succeed(fold);
    }),
  );
