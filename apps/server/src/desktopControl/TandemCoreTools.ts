/**
 * Tandem's core tools on the server: the Settings switch, bounded and checked helper replies,
 * retry-safe writes and one audit line per call. See docs/internals/23_tandem-core-tools.md.
 */
import type { DesktopControlError } from "@t3tools/contracts/desktopControl";
import {
  TandemActElementResult,
  TandemListTabsResult,
  TandemListWindowsResult,
  TandemManageTabResult,
  TandemManageWindowResult,
  TandemReadScreenOutput,
  TandemReadScreenResult,
  TandemToolError,
  TANDEM_ELEMENT_LIMIT,
  TANDEM_TAB_LIMIT,
  TANDEM_WAIT_MS,
  TANDEM_WINDOW_LIMIT,
  type TandemActElementInput,
  type TandemListTabsInput,
  type TandemListWindowsInput,
  type TandemManageTabInput,
  type TandemManageWindowInput,
  type TandemReadScreenInput,
} from "@t3tools/contracts/tandemCoreTools";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerSettingsService } from "../serverSettings.ts";
import * as DesktopControl from "./DesktopControl.ts";

type Failure = TandemToolError | DesktopControlError;
type Call<Input, Result> = (
  input: Input,
  caller: DesktopControl.Caller,
) => Effect.Effect<Result, Failure>;

export class TandemCoreTools extends Context.Service<
  TandemCoreTools,
  {
    readonly readScreen: Call<TandemReadScreenInput, TandemReadScreenOutput>;
    readonly actElement: Call<TandemActElementInput, TandemActElementResult>;
    readonly listWindows: Call<TandemListWindowsInput, TandemListWindowsResult>;
    readonly manageWindow: Call<TandemManageWindowInput, TandemManageWindowResult>;
    readonly listTabs: Call<TandemListTabsInput, TandemListTabsResult>;
    readonly manageTab: Call<TandemManageTabInput, TandemManageTabResult>;
  }
>()("t3/desktopControl/TandemCoreTools") {}

/** Retries are remembered for this many writes. */
const REMEMBERED_WRITES = 100;

// Decoded arguments keep the schema's field order, so equal calls encode alike.
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const HelperFailure = Schema.Struct({
  failure: Schema.Struct({ code: Schema.String, message: Schema.String }),
});
const isHelperFailure = Schema.is(HelperFailure);

const unreadable = new TandemToolError({
  code: "unreadable",
  reason:
    "The desktop helper's reply was not understood. Call tandem_read_screen to check the current state.",
});

const resultOf = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.Struct({ result: schema }));
  return (reply: unknown): Effect.Effect<S["Type"], TandemToolError> =>
    isHelperFailure(reply)
      ? Effect.fail(
          new TandemToolError({ code: reply.failure.code, reason: reply.failure.message }),
        )
      : decode(reply).pipe(
          Effect.map((decoded) => (decoded as { readonly result: S["Type"] }).result),
          Effect.mapError(() => unreadable),
        );
};

const readScreenReply = resultOf(TandemReadScreenResult);
const actReply = resultOf(TandemActElementResult);
const listWindowsReply = resultOf(TandemListWindowsResult);
const manageWindowReply = resultOf(TandemManageWindowResult);
const listTabsReply = resultOf(TandemListTabsResult);
const manageTabReply = resultOf(TandemManageTabResult);

const isScreenshot = Schema.is(
  Schema.Struct({
    result: Schema.Struct({ screenshot: TandemReadScreenOutput.fields.screenshot }),
  }),
);

export const make = Effect.fn("TandemCoreTools.make")(function* () {
  const desktop = yield* DesktopControl.DesktopControl;
  const settings = yield* ServerSettingsService;
  // One write at a time, so a retry that races its first try waits for its result.
  const writing = yield* Semaphore.make(1);
  const done = new Map<string, { readonly arguments: string; readonly result: object }>();

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.tandemExtendedToolsEnabled),
    Effect.orElseSucceed(() => false),
    Effect.filterOrFail(
      (on) => on,
      () =>
        new TandemToolError({
          code: "disabled",
          reason:
            "Tandem's extended tools are off. Use desktop_observe and desktop_act, or ask the user to turn on Extended tools in Settings > Tandem.",
        }),
    ),
  );

  /** One line per call: never arguments, titles, URLs or text. */
  const audited = Effect.fn("TandemCoreTools.audited")(function* <A>(
    tool: string,
    effect: Effect.Effect<A, Failure>,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    return yield* enabled.pipe(
      Effect.andThen(effect),
      Effect.onExit((exit) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.logInfo("Tandem tool call").pipe(
            Effect.annotateLogs({
              "mcp.tool": tool,
              "mcp.outcome": Exit.isSuccess(exit) ? "ok" : "error",
              "mcp.durationMs": now - startedAt,
            }),
          ),
        ),
      ),
    );
  });

  const write = <A extends object>(
    tool: string,
    input: { readonly idempotencyKey?: string | undefined },
    caller: DesktopControl.Caller,
    effect: Effect.Effect<A, Failure>,
  ): Effect.Effect<A, Failure> =>
    audited(
      tool,
      writing.withPermits(1)(
        Effect.gen(function* () {
          const { idempotencyKey, ...rest } = input;
          if (idempotencyKey === undefined) return yield* effect;
          const key = encodeJson([caller.threadId ?? null, tool, idempotencyKey]);
          const asked = encodeJson(rest);
          const earlier = done.get(key);
          if (earlier !== undefined) {
            if (earlier.arguments !== asked) {
              return yield* new TandemToolError({
                code: "idempotency-conflict",
                reason: `idempotencyKey "${idempotencyKey}" was used with other arguments. Use a new key for a new action.`,
              });
            }
            return { ...(earlier.result as A), replayed: true };
          }
          const result = yield* effect;
          done.set(key, { arguments: asked, result });
          if (done.size > REMEMBERED_WRITES) done.delete(done.keys().next().value!);
          return result;
        }),
      ),
    );

  const readScreen = Effect.fn("TandemCoreTools.readScreen")(function* (
    input: TandemReadScreenInput,
    caller: DesktopControl.Caller,
  ) {
    return yield* audited(
      "tandem_read_screen",
      Effect.gen(function* () {
        const limit = input.limit ?? TANDEM_ELEMENT_LIMIT.default;
        const reply = yield* desktop.extended("read_screen", { limit }, caller, {
          screenshot: input.includeScreenshot === true,
        });
        const { screenshot: _metadata, ...read } = yield* readScreenReply(reply);
        const elements = read.elements.slice(0, limit);
        return {
          ...read,
          elements,
          truncated: read.truncated || elements.length < read.elements.length,
          ...(isScreenshot(reply) && reply.result.screenshot !== undefined
            ? { screenshot: reply.result.screenshot }
            : {}),
        };
      }),
    );
  });

  const actElement = Effect.fn("TandemCoreTools.actElement")(function* (
    input: TandemActElementInput,
    caller: DesktopControl.Caller,
  ) {
    const { idempotencyKey: _key, waitFor, ...params } = input;
    return yield* write(
      "tandem_act_element",
      input,
      caller,
      desktop
        .extended(
          "act_element",
          {
            ...params,
            waitFor: waitFor && {
              ...waitFor,
              timeoutMs: waitFor.timeoutMs ?? TANDEM_WAIT_MS.default,
            },
          },
          caller,
        )
        .pipe(Effect.flatMap(actReply)),
    );
  });

  const listWindows = Effect.fn("TandemCoreTools.listWindows")(function* (
    input: TandemListWindowsInput,
    caller: DesktopControl.Caller,
  ) {
    return yield* audited(
      "tandem_list_windows",
      Effect.gen(function* () {
        const limit = input.limit ?? TANDEM_WINDOW_LIMIT.default;
        const list = yield* desktop
          .extended("list_windows", { ...input, limit }, caller)
          .pipe(Effect.flatMap(listWindowsReply));
        const windows = list.windows.slice(0, limit);
        return { ...list, windows, truncated: list.total > windows.length };
      }),
    );
  });

  const manageWindow = Effect.fn("TandemCoreTools.manageWindow")(function* (
    input: TandemManageWindowInput,
    caller: DesktopControl.Caller,
  ) {
    const { idempotencyKey: _key, ...params } = input;
    return yield* write(
      "tandem_manage_window",
      input,
      caller,
      desktop.extended("manage_window", params, caller).pipe(Effect.flatMap(manageWindowReply)),
    );
  });

  const listTabs = Effect.fn("TandemCoreTools.listTabs")(function* (
    input: TandemListTabsInput,
    caller: DesktopControl.Caller,
  ) {
    return yield* audited(
      "tandem_list_tabs",
      Effect.gen(function* () {
        const limit = input.limit ?? TANDEM_TAB_LIMIT.default;
        const list = yield* desktop
          .extended("list_tabs", { ...input, limit }, caller)
          .pipe(Effect.flatMap(listTabsReply));
        const tabs = list.tabs.slice(0, limit);
        return { ...list, tabs, truncated: list.total > tabs.length };
      }),
    );
  });

  const manageTab = Effect.fn("TandemCoreTools.manageTab")(function* (
    input: TandemManageTabInput,
    caller: DesktopControl.Caller,
  ) {
    const { idempotencyKey: _key, ...params } = input;
    return yield* write(
      "tandem_manage_tab",
      input,
      caller,
      desktop.extended("manage_tab", params, caller).pipe(Effect.flatMap(manageTabReply)),
    );
  });

  return TandemCoreTools.of({
    readScreen,
    actElement,
    listWindows,
    manageWindow,
    listTabs,
    manageTab,
  });
});

export const layer = Layer.effect(TandemCoreTools, make());
