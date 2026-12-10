import {
  buildHighlightedDocument,
  type HighlightedLines,
  type HighlightedRoot,
} from "../../lib/incrementalHighlighting";
import {
  applyProjectedBlockDiff,
  serializeWordsOptionsKey,
  type MarkdownProjectedBlock,
  type MarkdownWorkerLane,
  type MarkdownWorkerRequest,
  type MarkdownWorkerResponse,
  type SerializableWordsHastOptions,
  type WorkerSyntaxTheme,
} from "./markdownWorkerProtocol";

const WORKER_REQUEST_TIMEOUT_MS = 8_000;
const WORKER_RESTART_COOLDOWN_MS = 2_000;
const MAX_WORKER_RESTARTS = 3;

export interface WorkerProjectionResult {
  readonly key: string;
  readonly optionsKey: string;
  readonly splitBlocks: boolean;
  readonly text: string;
  readonly blocks: ReadonlyArray<MarkdownProjectedBlock>;
}

export type WorkerHighlightResult =
  | { readonly kind: "html"; readonly html: string }
  | { readonly kind: "root"; readonly root: HighlightedRoot };

export type WorkerOutcome<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "superseded" }
  | { readonly status: "unavailable" };

const SUPERSEDED: WorkerOutcome<never> = { status: "superseded" };
const UNAVAILABLE: WorkerOutcome<never> = { status: "unavailable" };

interface ProjectPayload {
  readonly text: string;
  readonly splitBlocks: boolean;
  readonly options: SerializableWordsHastOptions;
  readonly optionsKey: string;
}

interface HighlightPayload {
  readonly code: string;
  readonly language: string;
  readonly themeName: string;
  readonly customTheme?: WorkerSyntaxTheme | undefined;
  readonly incremental: boolean;
}

type LaneState<Payload, Result> =
  | {
      readonly phase: "in_flight";
      readonly attemptId: number;
      readonly payload: Payload;
      readonly resolve: (outcome: WorkerOutcome<Result>) => void;
    }
  | {
      readonly phase: "in_flight_with_queued";
      readonly attemptId: number;
      readonly payload: Payload;
      readonly resolve: (outcome: WorkerOutcome<Result>) => void;
      readonly queuedPayload: Payload;
      readonly queuedResolve: (outcome: WorkerOutcome<Result>) => void;
    };

interface ClientHighlightState {
  readonly rootStyle: string | undefined;
  readonly completedLines: HighlightedLines;
}

type TransientWorkerFailureReason = "failed" | "timed_out";
type WorkerUnavailableReason = "unsupported" | TransientWorkerFailureReason;

type WorkerClientState =
  | { readonly phase: "idle"; readonly nextAttemptId: number; readonly restartsUsed: number }
  | {
      readonly phase: "active";
      readonly nextAttemptId: number;
      readonly restartsUsed: number;
      readonly projectLanes: ReadonlyMap<string, LaneState<ProjectPayload, WorkerProjectionResult>>;
      readonly highlightLanes: ReadonlyMap<
        string,
        LaneState<HighlightPayload, WorkerHighlightResult>
      >;
      readonly projectionStates: ReadonlyMap<string, WorkerProjectionResult>;
      readonly highlightStates: ReadonlyMap<string, ClientHighlightState>;
    }
  | {
      readonly phase: "cooldown";
      readonly nextAttemptId: number;
      readonly restartsUsed: number;
      readonly reason: TransientWorkerFailureReason;
    }
  | { readonly phase: "unavailable"; readonly reason: WorkerUnavailableReason };

type ActiveWorkerClientState = Extract<WorkerClientState, { readonly phase: "active" }>;

type WorkerClientEvent =
  | {
      readonly type: "enqueue_project";
      readonly key: string;
      readonly payload: ProjectPayload;
      readonly resolve: (outcome: WorkerOutcome<WorkerProjectionResult>) => void;
    }
  | {
      readonly type: "enqueue_highlight";
      readonly key: string;
      readonly payload: HighlightPayload;
      readonly resolve: (outcome: WorkerOutcome<WorkerHighlightResult>) => void;
    }
  | {
      readonly type: "dispose";
      readonly lane: MarkdownWorkerLane;
      readonly key: string;
    }
  | { readonly type: "worker_message"; readonly response: MarkdownWorkerResponse }
  | {
      readonly type: "request_timeout";
      readonly lane: MarkdownWorkerLane;
      readonly key: string;
      readonly attemptId: number;
    }
  | { readonly type: "worker_failed"; readonly reason: WorkerUnavailableReason }
  | { readonly type: "cooldown_elapsed" };

type WorkerClientEffect =
  | { readonly type: "ensure_worker" }
  | { readonly type: "post_message"; readonly message: MarkdownWorkerRequest }
  | {
      readonly type: "arm_timeout";
      readonly lane: MarkdownWorkerLane;
      readonly key: string;
      readonly attemptId: number;
    }
  | { readonly type: "clear_timeout"; readonly lane: MarkdownWorkerLane; readonly key: string }
  | { readonly type: "clear_all_timeouts" }
  | { readonly type: "arm_cooldown" }
  | { readonly type: "clear_cooldown" }
  | { readonly type: "terminate_worker" }
  | { readonly type: "settle"; readonly run: () => void };

function buildProjectRequest(
  key: string,
  payload: ProjectPayload,
  attemptId: number,
): MarkdownWorkerRequest {
  return {
    type: "project",
    id: attemptId,
    key,
    text: payload.text,
    splitBlocks: payload.splitBlocks,
    options: payload.options,
    optionsKey: payload.optionsKey,
  };
}

function buildHighlightRequest(
  key: string,
  payload: HighlightPayload,
  attemptId: number,
): MarkdownWorkerRequest {
  return {
    type: "highlight",
    id: attemptId,
    key,
    code: payload.code,
    language: payload.language,
    themeName: payload.themeName,
    customTheme: payload.customTheme,
    incremental: payload.incremental,
  };
}

function nextStateAfterFailure(
  nextAttemptId: number,
  restartsUsed: number,
  reason: WorkerUnavailableReason,
): { readonly state: WorkerClientState; readonly cooldownEffect: WorkerClientEffect } {
  if (reason !== "unsupported" && restartsUsed < MAX_WORKER_RESTARTS) {
    return {
      state: {
        phase: "cooldown",
        nextAttemptId,
        restartsUsed: restartsUsed + 1,
        reason,
      },
      cooldownEffect: { type: "arm_cooldown" },
    };
  }
  return {
    state: { phase: "unavailable", reason },
    cooldownEffect: { type: "clear_cooldown" },
  };
}

function failActiveClient(
  state: ActiveWorkerClientState,
  reason: WorkerUnavailableReason,
): { readonly state: WorkerClientState; readonly effects: ReadonlyArray<WorkerClientEffect> } {
  const { state: nextState, cooldownEffect } = nextStateAfterFailure(
    state.nextAttemptId,
    state.restartsUsed,
    reason,
  );
  const effects: WorkerClientEffect[] = [
    { type: "clear_all_timeouts" },
    { type: "terminate_worker" },
    cooldownEffect,
  ];
  for (const lane of state.projectLanes.values()) {
    effects.push({ type: "settle", run: () => lane.resolve(UNAVAILABLE) });
    if (lane.phase === "in_flight_with_queued") {
      effects.push({ type: "settle", run: () => lane.queuedResolve(UNAVAILABLE) });
    }
  }
  for (const lane of state.highlightLanes.values()) {
    effects.push({ type: "settle", run: () => lane.resolve(UNAVAILABLE) });
    if (lane.phase === "in_flight_with_queued") {
      effects.push({ type: "settle", run: () => lane.queuedResolve(UNAVAILABLE) });
    }
  }
  return { state: nextState, effects };
}

function activateClient(
  state: Extract<WorkerClientState, { readonly phase: "idle" }>,
): ActiveWorkerClientState {
  return {
    phase: "active",
    nextAttemptId: state.nextAttemptId,
    restartsUsed: state.restartsUsed,
    projectLanes: new Map(),
    highlightLanes: new Map(),
    projectionStates: new Map(),
    highlightStates: new Map(),
  };
}

function transitionWorkerClient(
  state: WorkerClientState,
  event: WorkerClientEvent,
): { readonly state: WorkerClientState; readonly effects: ReadonlyArray<WorkerClientEffect> } {
  switch (event.type) {
    case "cooldown_elapsed": {
      if (state.phase !== "cooldown") return { state, effects: [] };
      return {
        state: {
          phase: "idle",
          nextAttemptId: state.nextAttemptId,
          restartsUsed: state.restartsUsed,
        },
        effects: [],
      };
    }

    case "worker_failed": {
      if (state.phase === "unavailable") return { state, effects: [] };
      if (state.phase === "cooldown") {
        if (event.reason !== "unsupported") return { state, effects: [] };
        return {
          state: { phase: "unavailable", reason: "unsupported" },
          effects: [{ type: "clear_cooldown" }],
        };
      }
      if (state.phase === "idle") {
        const { state: nextState, cooldownEffect } = nextStateAfterFailure(
          state.nextAttemptId,
          state.restartsUsed,
          event.reason,
        );
        return {
          state: nextState,
          effects: [{ type: "clear_all_timeouts" }, { type: "terminate_worker" }, cooldownEffect],
        };
      }
      return failActiveClient(state, event.reason);
    }

    case "request_timeout": {
      if (state.phase !== "active") return { state, effects: [] };
      const lane =
        event.lane === "project"
          ? state.projectLanes.get(event.key)
          : state.highlightLanes.get(event.key);
      if (!lane || lane.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      return failActiveClient(state, "timed_out");
    }

    case "enqueue_project": {
      if (state.phase === "unavailable" || state.phase === "cooldown") {
        return { state, effects: [{ type: "settle", run: () => event.resolve(UNAVAILABLE) }] };
      }
      const effects: WorkerClientEffect[] = [];
      let active = state.phase === "idle" ? activateClient(state) : state;
      if (state.phase === "idle") {
        effects.push({ type: "ensure_worker" });
      }
      const nextProjectLanes = new Map(active.projectLanes);
      const existing = nextProjectLanes.get(event.key);
      if (existing) {
        if (existing.phase === "in_flight_with_queued") {
          effects.push({ type: "settle", run: () => existing.queuedResolve(SUPERSEDED) });
        }
        nextProjectLanes.set(event.key, {
          phase: "in_flight_with_queued",
          attemptId: existing.attemptId,
          payload: existing.payload,
          resolve: existing.resolve,
          queuedPayload: event.payload,
          queuedResolve: event.resolve,
        });
        return { state: { ...active, projectLanes: nextProjectLanes }, effects };
      }
      const attemptId = active.nextAttemptId + 1;
      nextProjectLanes.set(event.key, {
        phase: "in_flight",
        attemptId,
        payload: event.payload,
        resolve: event.resolve,
      });
      effects.push(
        { type: "post_message", message: buildProjectRequest(event.key, event.payload, attemptId) },
        { type: "arm_timeout", lane: "project", key: event.key, attemptId },
      );
      active = { ...active, nextAttemptId: attemptId, projectLanes: nextProjectLanes };
      return { state: active, effects };
    }

    case "enqueue_highlight": {
      if (state.phase === "unavailable" || state.phase === "cooldown") {
        return { state, effects: [{ type: "settle", run: () => event.resolve(UNAVAILABLE) }] };
      }
      const effects: WorkerClientEffect[] = [];
      let active = state.phase === "idle" ? activateClient(state) : state;
      if (state.phase === "idle") {
        effects.push({ type: "ensure_worker" });
      }
      const nextHighlightLanes = new Map(active.highlightLanes);
      const existing = nextHighlightLanes.get(event.key);
      if (existing) {
        if (existing.phase === "in_flight_with_queued") {
          effects.push({ type: "settle", run: () => existing.queuedResolve(SUPERSEDED) });
        }
        nextHighlightLanes.set(event.key, {
          phase: "in_flight_with_queued",
          attemptId: existing.attemptId,
          payload: existing.payload,
          resolve: existing.resolve,
          queuedPayload: event.payload,
          queuedResolve: event.resolve,
        });
        return { state: { ...active, highlightLanes: nextHighlightLanes }, effects };
      }
      const attemptId = active.nextAttemptId + 1;
      nextHighlightLanes.set(event.key, {
        phase: "in_flight",
        attemptId,
        payload: event.payload,
        resolve: event.resolve,
      });
      effects.push(
        {
          type: "post_message",
          message: buildHighlightRequest(event.key, event.payload, attemptId),
        },
        { type: "arm_timeout", lane: "highlight", key: event.key, attemptId },
      );
      active = { ...active, nextAttemptId: attemptId, highlightLanes: nextHighlightLanes };
      return { state: active, effects };
    }

    case "dispose": {
      if (state.phase !== "active") return { state, effects: [] };
      const effects: WorkerClientEffect[] = [];
      if (event.lane === "project") {
        const nextProjectLanes = new Map(state.projectLanes);
        const lane = nextProjectLanes.get(event.key);
        if (lane) {
          effects.push({ type: "clear_timeout", lane: "project", key: event.key });
          effects.push({ type: "settle", run: () => lane.resolve(SUPERSEDED) });
          if (lane.phase === "in_flight_with_queued") {
            effects.push({ type: "settle", run: () => lane.queuedResolve(SUPERSEDED) });
          }
          nextProjectLanes.delete(event.key);
        }
        const nextProjectionStates = new Map(state.projectionStates);
        nextProjectionStates.delete(event.key);
        effects.push({
          type: "post_message",
          message: { type: "dispose", target: "project", key: event.key },
        });
        return {
          state: {
            ...state,
            projectLanes: nextProjectLanes,
            projectionStates: nextProjectionStates,
          },
          effects,
        };
      }

      const nextHighlightLanes = new Map(state.highlightLanes);
      const lane = nextHighlightLanes.get(event.key);
      if (lane) {
        effects.push({ type: "clear_timeout", lane: "highlight", key: event.key });
        effects.push({ type: "settle", run: () => lane.resolve(SUPERSEDED) });
        if (lane.phase === "in_flight_with_queued") {
          effects.push({ type: "settle", run: () => lane.queuedResolve(SUPERSEDED) });
        }
        nextHighlightLanes.delete(event.key);
      }
      const nextHighlightStates = new Map(state.highlightStates);
      nextHighlightStates.delete(event.key);
      effects.push({
        type: "post_message",
        message: { type: "dispose", target: "highlight", key: event.key },
      });
      return {
        state: {
          ...state,
          highlightLanes: nextHighlightLanes,
          highlightStates: nextHighlightStates,
        },
        effects,
      };
    }

    case "worker_message": {
      if (state.phase !== "active") return { state, effects: [] };
      const response = event.response;
      if (
        response.type === "project" ||
        (response.type === "error" && response.target === "project")
      ) {
        const lane = state.projectLanes.get(response.key);
        if (!lane || lane.attemptId !== response.id) return { state, effects: [] };

        const effects: WorkerClientEffect[] = [
          { type: "clear_timeout", lane: "project", key: response.key },
        ];
        const nextProjectLanes = new Map(state.projectLanes);
        const nextProjectionStates = new Map(state.projectionStates);
        let nextAttemptId = state.nextAttemptId;

        if (response.type === "project") {
          const previous = nextProjectionStates.get(response.key);
          const sameOptions =
            previous?.optionsKey === response.optionsKey &&
            previous.splitBlocks === lane.payload.splitBlocks;
          const blocks = applyProjectedBlockDiff(
            sameOptions ? previous.blocks : undefined,
            sameOptions ? response.from : 0,
            response.blocks,
          );
          const nextProjection: WorkerProjectionResult = {
            key: response.key,
            optionsKey: response.optionsKey,
            splitBlocks: lane.payload.splitBlocks,
            text: lane.payload.text,
            blocks,
          };
          nextProjectionStates.set(response.key, nextProjection);
          effects.push({
            type: "settle",
            run: () => lane.resolve({ status: "ok", value: nextProjection }),
          });
        } else {
          nextProjectionStates.delete(response.key);
          effects.push({ type: "settle", run: () => lane.resolve(UNAVAILABLE) });
        }

        if (lane.phase === "in_flight_with_queued") {
          nextAttemptId += 1;
          nextProjectLanes.set(response.key, {
            phase: "in_flight",
            attemptId: nextAttemptId,
            payload: lane.queuedPayload,
            resolve: lane.queuedResolve,
          });
          effects.push(
            {
              type: "post_message",
              message: buildProjectRequest(response.key, lane.queuedPayload, nextAttemptId),
            },
            { type: "arm_timeout", lane: "project", key: response.key, attemptId: nextAttemptId },
          );
        } else {
          nextProjectLanes.delete(response.key);
        }

        return {
          state: {
            ...state,
            nextAttemptId,
            projectLanes: nextProjectLanes,
            projectionStates: nextProjectionStates,
          },
          effects,
        };
      }

      const lane = state.highlightLanes.get(response.key);
      if (!lane || lane.attemptId !== response.id) return { state, effects: [] };

      const effects: WorkerClientEffect[] = [
        { type: "clear_timeout", lane: "highlight", key: response.key },
      ];
      const nextHighlightLanes = new Map(state.highlightLanes);
      const nextHighlightStates = new Map(state.highlightStates);
      let nextAttemptId = state.nextAttemptId;

      if (response.type === "highlight-html") {
        nextHighlightStates.delete(response.key);
        effects.push({
          type: "settle",
          run: () => lane.resolve({ status: "ok", value: { kind: "html", html: response.html } }),
        });
      } else if (response.type === "highlight-incremental") {
        const previous = response.reset ? undefined : nextHighlightStates.get(response.key);
        if (!response.reset && previous === undefined) {
          nextHighlightStates.delete(response.key);
          effects.push(
            {
              type: "post_message",
              message: { type: "dispose", target: "highlight", key: response.key },
            },
            { type: "settle", run: () => lane.resolve(UNAVAILABLE) },
          );
        } else {
          // Keep prior completed line objects untouched so memoized HighlightedLine rows skip reconciliation.
          const completedLines: HighlightedLines = previous
            ? [...previous.completedLines, ...response.stableLines]
            : [...response.stableLines];
          nextHighlightStates.set(response.key, {
            rootStyle: response.rootStyle,
            completedLines,
          });
          const root = buildHighlightedDocument(response.rootStyle, [
            ...completedLines,
            ...response.unstableLines,
          ]);
          effects.push({
            type: "settle",
            run: () => lane.resolve({ status: "ok", value: { kind: "root", root } }),
          });
        }
      } else {
        nextHighlightStates.delete(response.key);
        effects.push({ type: "settle", run: () => lane.resolve(UNAVAILABLE) });
      }

      if (lane.phase === "in_flight_with_queued") {
        nextAttemptId += 1;
        nextHighlightLanes.set(response.key, {
          phase: "in_flight",
          attemptId: nextAttemptId,
          payload: lane.queuedPayload,
          resolve: lane.queuedResolve,
        });
        effects.push(
          {
            type: "post_message",
            message: buildHighlightRequest(response.key, lane.queuedPayload, nextAttemptId),
          },
          { type: "arm_timeout", lane: "highlight", key: response.key, attemptId: nextAttemptId },
        );
      } else {
        nextHighlightLanes.delete(response.key);
      }

      return {
        state: {
          ...state,
          nextAttemptId,
          highlightLanes: nextHighlightLanes,
          highlightStates: nextHighlightStates,
        },
        effects,
      };
    }
  }
}

let clientState: WorkerClientState =
  typeof Worker === "function"
    ? { phase: "idle", nextAttemptId: 0, restartsUsed: 0 }
    : { phase: "unavailable", reason: "unsupported" };
let workerHandle: Worker | null = null;
const requestTimers = new Map<string, ReturnType<typeof globalThis.setTimeout>>();
let cooldownTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

function clearCooldownTimer() {
  if (cooldownTimer !== null) {
    globalThis.clearTimeout(cooldownTimer);
    cooldownTimer = null;
  }
}

function timerKey(lane: MarkdownWorkerLane, key: string): string {
  return `${lane}\u0000${key}`;
}

function clearTimer(lane: MarkdownWorkerLane, key: string) {
  const fullKey = timerKey(lane, key);
  const timer = requestTimers.get(fullKey);
  if (timer !== undefined) {
    globalThis.clearTimeout(timer);
    requestTimers.delete(fullKey);
  }
}

function clearAllTimers() {
  for (const timer of requestTimers.values()) {
    globalThis.clearTimeout(timer);
  }
  requestTimers.clear();
}

function terminateWorkerHandle() {
  if (workerHandle === null) return;
  workerHandle.onmessage = null;
  workerHandle.onerror = null;
  workerHandle.onmessageerror = null;
  workerHandle.terminate();
  workerHandle = null;
}

function dispatch(event: WorkerClientEvent): void {
  const next = transitionWorkerClient(clientState, event);
  clientState = next.state;

  for (const effect of next.effects) {
    switch (effect.type) {
      case "ensure_worker": {
        if (workerHandle !== null) break;
        if (typeof Worker !== "function") {
          dispatch({ type: "worker_failed", reason: "unsupported" });
          return;
        }
        try {
          const created = new Worker(new URL("./markdown.worker.ts", import.meta.url), {
            type: "module",
          });
          created.onmessage = (messageEvent: MessageEvent<MarkdownWorkerResponse>) => {
            dispatch({ type: "worker_message", response: messageEvent.data });
          };
          created.onerror = () => dispatch({ type: "worker_failed", reason: "failed" });
          created.onmessageerror = () => dispatch({ type: "worker_failed", reason: "failed" });
          workerHandle = created;
        } catch {
          dispatch({ type: "worker_failed", reason: "unsupported" });
          return;
        }
        break;
      }
      case "post_message": {
        if (clientState.phase !== "active" || workerHandle === null) break;
        try {
          workerHandle.postMessage(effect.message, []);
        } catch {
          dispatch({ type: "worker_failed", reason: "failed" });
          return;
        }
        break;
      }
      case "arm_timeout": {
        if (clientState.phase !== "active") break;
        clearTimer(effect.lane, effect.key);
        const key = timerKey(effect.lane, effect.key);
        requestTimers.set(
          key,
          globalThis.setTimeout(() => {
            requestTimers.delete(key);
            dispatch({
              type: "request_timeout",
              lane: effect.lane,
              key: effect.key,
              attemptId: effect.attemptId,
            });
          }, WORKER_REQUEST_TIMEOUT_MS),
        );
        break;
      }
      case "clear_timeout":
        clearTimer(effect.lane, effect.key);
        break;
      case "clear_all_timeouts":
        clearAllTimers();
        break;
      case "arm_cooldown":
        clearCooldownTimer();
        cooldownTimer = globalThis.setTimeout(() => {
          cooldownTimer = null;
          dispatch({ type: "cooldown_elapsed" });
        }, WORKER_RESTART_COOLDOWN_MS);
        break;
      case "clear_cooldown":
        clearCooldownTimer();
        break;
      case "terminate_worker":
        terminateWorkerHandle();
        break;
      case "settle":
        effect.run();
        break;
    }
  }
}

export function isMarkdownWorkerAvailable(): boolean {
  return (
    (clientState.phase === "idle" || clientState.phase === "active") && typeof Worker === "function"
  );
}

/**
 * Offloads markdown block-splitting and HAST parsing to the markdown worker with latest-wins
 * deduplication per `key`.
 */
export function projectMarkdownInWorker(input: {
  readonly key: string;
  readonly text: string;
  readonly splitBlocks: boolean;
  readonly options: SerializableWordsHastOptions;
}): Promise<WorkerOutcome<WorkerProjectionResult>> {
  if (!isMarkdownWorkerAvailable()) return Promise.resolve(UNAVAILABLE);
  const optionsKey = serializeWordsOptionsKey(input.options);
  const payload: ProjectPayload = {
    text: input.text,
    splitBlocks: input.splitBlocks,
    options: input.options,
    optionsKey,
  };
  return new Promise<WorkerOutcome<WorkerProjectionResult>>((resolve) => {
    dispatch({ type: "enqueue_project", key: input.key, payload, resolve });
  });
}

export function disposeMarkdownProjectionInWorker(key: string): void {
  dispatch({ type: "dispose", lane: "project", key });
}

/**
 * Offloads code syntax highlighting (incremental streaming or one-shot HTML) to the markdown
 * worker with latest-wins deduplication per `key`.
 */
export function highlightCodeInWorker(input: {
  readonly key: string;
  readonly code: string;
  readonly language: string;
  readonly themeName: string;
  readonly customTheme?: WorkerSyntaxTheme | undefined;
  readonly incremental: boolean;
}): Promise<WorkerOutcome<WorkerHighlightResult>> {
  if (!isMarkdownWorkerAvailable()) return Promise.resolve(UNAVAILABLE);
  const payload: HighlightPayload = {
    code: input.code,
    language: input.language,
    themeName: input.themeName,
    customTheme: input.customTheme,
    incremental: input.incremental,
  };
  return new Promise<WorkerOutcome<WorkerHighlightResult>>((resolve) => {
    dispatch({ type: "enqueue_highlight", key: input.key, payload, resolve });
  });
}

export function disposeHighlightInWorker(key: string): void {
  dispatch({ type: "dispose", lane: "highlight", key });
}
