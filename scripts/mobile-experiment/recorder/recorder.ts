// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- measures outside the app's own Effect runtime.
// The JS half of the recorder (see ../README.md). `build.ts` copies this folder into a test checkout
// as apps/mobile/src/recorder, where start.ts loads this file. No app build has it.
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { File, Paths } from "expo-file-system";
import { AppState } from "react-native";

// Only modules ./startup loads anyway: another one here would delay the launch it measures.
import { environmentCatalog } from "../connection/catalog";
import { Connection } from "../native/nativeWebSocketClient";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentShell } from "../state/shell";
import { FOLDER, record, request, takeEvents } from "./early";
import { PART_PREFIX, summarizeFrame } from "./frames";
import { BUNDLE } from "./identity";
import type { RecorderRequest } from "./request";

/** Long enough after the last machine for what the launch still does to land in the recording. */
const SETTLE_MS = 1_000;
// Ids tell machines and threads apart across runs; names and addresses never reach the file.
const short = (id: string) => id.slice(0, 8);

record("bundle", { id: BUNDLE, variant: request?.variant ?? "" });

/** The phone may use someone's real account, so a run never sends these. */
const CHANGES_THREADS = new Set([
  "orchestration.dispatchCommand",
  "orchestration.launchThread",
  "orchestration.forceStopThread",
  "orchestration.stopWorkflow",
]);

// Sockets.
let frames: Array<{ s: number; t: number; parts: string[] }> = [];
let lastSocket = 0;
const sockets = new Map<Connection, { s: number; pending: string[] | null }>();
const origins: string[] = [];
/** A number per address. It matches a socket with its machine and keeps the address out of the file. */
const originOf = (url: string) => {
  const origin = url.replace(/^[a-z]+:\/\//u, "").split(/[/?]/u)[0]!;
  if (!origins.includes(origin)) origins.push(origin);
  return origins.indexOf(origin);
};
const socketOf = (connection: Connection) => {
  const known = sockets.get(connection);
  if (known !== undefined) return known;
  const socket = { s: ++lastSocket, pending: null };
  sockets.set(connection, socket);
  return socket;
};
const { handleOpen, handleMessage, handleClose, send } = Connection.prototype;
Connection.prototype.handleOpen = function (event) {
  record("ws:open", { s: socketOf(this).s, origin: originOf(this.url) });
  return handleOpen.call(this, event);
};
Connection.prototype.handleMessage = function (event) {
  const t = Date.now();
  if (typeof event.text === "string") {
    const socket = socketOf(this);
    const parts = socket.pending ?? [];
    parts.push(event.text);
    // A large message arrives in parts; it is usable once the last one is here.
    socket.pending = event.text.startsWith(PART_PREFIX) ? parts : null;
    if (socket.pending === null) frames.push({ s: socket.s, t, parts });
  }
  return handleMessage.call(this, event);
};
Connection.prototype.handleClose = function (event) {
  const socket = sockets.get(this);
  if (socket !== undefined) record("ws:close", { s: socket.s, code: event.code });
  sockets.delete(this);
  return handleClose.call(this, event);
};
Connection.prototype.send = function (data) {
  if (typeof data !== "string" || !data.includes('"_tag":"Request"')) return send.call(this, data);
  const { s } = socketOf(this);
  for (const [, id, tag] of data.matchAll(/"_tag":"Request","id":"?(\d+)"?,"tag":"([^"]+)"/gu)) {
    if (CHANGES_THREADS.has(tag!)) {
      // It gets no answer, so a message the app still has queued stays queued for later.
      record("blocked", { tag });
      return;
    }
    record("ws:request", {
      s,
      id,
      tag,
      digest: data.includes('"knownConfigDigest"') || undefined,
    });
  }
  return send.call(this, data);
};

// What the app shows.
const watch = <A>(atom: Atom.Atom<A>, onValue: (value: A) => void) =>
  appAtomRegistry.subscribe(atom, onValue, { immediate: true });
const distinct = <A>(key: (value: A) => string, run: (value: A) => void) => {
  let last: string | undefined;
  return (value: A) => {
    const next = key(value);
    if (next === last) return;
    last = next;
    run(value);
  };
};

const machines = new Set<EnvironmentId>();
const live = new Set<string>();
const connected = new Set<string>();
let threadFresh = false;
let changing = (request?.forget.length ?? 0) > 0;

let watchConnection: ((environmentId: EnvironmentId) => void) | null = null;

const onCatalog = (catalog: Atom.Type<typeof environmentCatalog.catalogValueAtom>) => {
  if (!catalog.isReady) return;
  for (const [environmentId, entry] of catalog.entries) {
    if (!entry.enabled || machines.has(environmentId)) continue;
    machines.add(environmentId);
    const env = short(environmentId);
    record("machine", { env });
    watch(
      environmentShell.stateValueAtom(environmentId),
      distinct(
        (state) => `${state.status}:${state.generation}:${Option.isSome(state.snapshot)}`,
        (state) => {
          const threads = Option.getOrUndefined(state.snapshot)?.threads.length;
          record("shell", { env, status: state.status, threads });
          if (state.status === "live") live.add(env);
          checkDone();
        },
      ),
    );
    watchConnection?.(environmentId);
  }
};

let readMachines = () => {};
type Connected = Atom.Success<ReturnType<typeof environmentCatalog.stateAtom>>;
/** Connections and the open thread, once App has loaded their modules itself. */
function watchApp() {
  const { environmentThreads } = require("../state/threads") as typeof import("../state/threads");
  type Thread = Atom.Success<ReturnType<typeof environmentThreads.stateAtom>>;
  const { environmentSession } = require("../state/session") as typeof import("../state/session");
  const { serverEnvironment } = require("../state/server") as typeof import("../state/server");
  const { rootNavigationRef } =
    require("../lib/rootNavigation") as typeof import("../lib/rootNavigation");

  readMachines = () => {
    for (const environmentId of machines) {
      const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
      const version = config?.environment.serverVersion;
      if (version !== undefined) record("version", { env: short(environmentId), version });
      const prepared = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      if (Option.isSome(prepared)) {
        const origin = originOf(prepared.value.socketUrl);
        record("route", { env: short(environmentId), origin });
      }
    }
  };
  watchConnection = (environmentId) => {
    const env = short(environmentId);
    const onState = distinct(
      (state: Connected) => [state.phase, state.stage, state.generation].join(),
      (state) => {
        record("conn", {
          env,
          phase: state.phase,
          stage: state.stage,
          failure: state.lastFailure?.reason,
        });
        if (state.phase === "connected") connected.add(env);
        checkDone();
      },
    );
    watch(environmentCatalog.stateAtom(environmentId), (result) => {
      const state = Option.getOrUndefined(AsyncResult.value(result));
      if (state !== undefined) onState(state);
    });
  };
  for (const environmentId of machines) watchConnection(environmentId);

  let leaveThread: (() => void) | null = null;
  const onThread = distinct(
    (route: { readonly environmentId?: string; readonly threadId?: string } | undefined) =>
      `${route?.environmentId}/${route?.threadId}`,
    (route) => {
      leaveThread?.();
      leaveThread = null;
      if (!route?.environmentId || !route.threadId) return;
      const thread = short(route.threadId);
      const onState = distinct(
        (state: Thread) => `${state.status}:${state.unconfirmed}:${Option.isSome(state.data)}`,
        (state) => {
          const fresh = state.status === "live" && state.unconfirmed !== true;
          record("thread", { thread, shown: Option.isSome(state.data), fresh });
          if (fresh && thread === request?.thread) threadFresh = true;
          checkDone();
        },
      );
      leaveThread = watch(
        environmentThreads.stateAtom(
          route.environmentId as EnvironmentId,
          route.threadId as ThreadId,
        ),
        (result) => {
          const state = Option.getOrUndefined(AsyncResult.value(result));
          if (state !== undefined) onState(state);
        },
      );
    },
  );
  const onRoute = () => {
    const route = rootNavigationRef.isReady() ? rootNavigationRef.getCurrentRoute() : undefined;
    onThread((route as { params?: Parameters<typeof onThread>[0] } | undefined)?.params);
  };
  rootNavigationRef.addListener("state", onRoute);
  rootNavigationRef.addListener("ready", onRoute);
  onRoute();
}

const end = Tracer.NativeSpan.prototype.end;
Tracer.NativeSpan.prototype.end = function (endTime, exit) {
  if (this.status._tag === "Started") {
    const ms = Number(endTime - this.startTime) / 1e6;
    if (ms >= 2)
      record("span", { name: this.name, ms, ok: exit._tag === "Success" }, Number(endTime) / 1e6);
  }
  return end.call(this, endTime, exit);
};

// The recording. It ends by itself, so the runner never leaves the app to get one.
const lines: string[] = [];
let windows = 0;
let ending = false;
let limit: ReturnType<typeof setTimeout> | undefined;

function write(name: string, text: string) {
  new File(Paths.document, FOLDER, request!.run, name).write(text);
}

/** Classifying and writing occupy the JS thread, so they wait until the measurement is over. */
function finish(timedOut: boolean) {
  readMachines();
  const classified = frames;
  frames = [];
  for (const { s, t, parts } of classified) record("ws:frame", { s, ...summarizeFrame(parts) }, t);
  record("done", { window: windows, timedOut });
  for (const event of takeEvents()) lines.push(JSON.stringify(event));
  write("js.jsonl", lines.join("\n"));
  // The runner waits for this file. It comes last, so js.jsonl is whole once it exists.
  write(`done-${windows}`, timedOut ? "timeout" : "ok");
  windows += 1;
}

function checkDone() {
  if (ending || request === null || changing || watchConnection === null) return;
  if (request.thread !== null && !threadFresh) return;
  const current = [...live].filter((env) => connected.has(env)).length;
  if (current < Math.max(1, request.machines || machines.size)) return;
  ending = true;
  clearTimeout(limit);
  setTimeout(() => finish(false), SETTLE_MS);
}

function startWindow() {
  if (request === null) return;
  ending = false;
  limit = setTimeout(() => {
    ending = true;
    finish(true);
  }, request.holdSeconds * 1_000);
}

let left = false;
AppState.addEventListener("change", (state) => {
  record("appState", { state });
  if (state === "background") left = true;
  if (state !== "active" || !left || request?.dropOnReturn !== true) return;
  left = false;
  live.clear();
  connected.clear();
  threadFresh = false;
  const open = [...sockets.keys()];
  record("dropped", { count: open.length });
  startWindow();
  for (const socket of open) {
    socket.close(1001);
    socket.handleClose({ id: 0, code: 1006, reason: "", wasClean: false });
  }
});

/** Changes the saved machines. Only runs with test machines ask for it, and only for their own. */
async function changeMachines({ forget, pair }: RecorderRequest) {
  const { runAtomCommand } =
    require("@t3tools/client-runtime/state/runtime") as typeof import("@t3tools/client-runtime/state/runtime");
  // Before the saved machines are read, every one of them looks forgotten already.
  await new Promise<void>((resolve) => {
    watch(environmentCatalog.catalogValueAtom, ({ isReady }) => {
      if (isReady) resolve();
    });
  });
  for (const id of forget) {
    if (![...machines].some((machine) => machine === id)) continue;
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, id as EnvironmentId, {
      label: "mobile:experiment",
    });
    record("forgot", { env: short(id) });
  }
  if (pair.length === 0) {
    ending = true;
    clearTimeout(limit);
    finish(false);
    return;
  }
  const { pairEnvironment } =
    require("../state/use-remote-environment-registry") as typeof import("../state/use-remote-environment-registry");
  for (const link of pair) {
    const outcome = await pairEnvironment(link);
    record("paired", { ok: outcome.ok, error: outcome.error });
  }
  changing = false;
  checkDone();
}

startWindow();
// After ./startup has mounted the same atoms itself, in the order it does without the recorder.
queueMicrotask(() => watch(environmentCatalog.catalogValueAtom, onCatalog));
// App's modules load in one task right after startup, so this timer runs once they are in.
setTimeout(() => {
  watchApp();
  if (request !== null && request.forget.length > 0) void changeMachines(request);
  else checkDone();
}, 250);
