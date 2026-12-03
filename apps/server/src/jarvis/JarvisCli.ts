import * as NodePath from "@effect/platform-node/NodePath";
import type { JarvisCard, JarvisSettings, JarvisStatus, ThreadId } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  JarvisCardsEnvelope,
  JarvisDecideEnvelope,
  JarvisErrorEnvelope,
  JarvisInfo,
  JarvisInfoHeader,
} from "./jarvisCliEnvelopes.ts";

export type JarvisInfoResult =
  | {
      readonly availability: "disabled" | "not-installed" | "needs-update";
      readonly detail: string;
    }
  | {
      readonly availability: "watcher-down" | "ready";
      readonly detail: string | null;
      readonly info: JarvisInfo;
    };

export interface JarvisMcpServer {
  readonly type: "stdio";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: { readonly HOME: string; readonly PATH: string };
}

export class JarvisCliFailure extends Schema.TaggedError<JarvisCliFailure>()("JarvisCliFailure", {
  code: Schema.String,
  detail: Schema.String,
  card: JarvisErrorEnvelope.fields.card,
}) {}

export const JARVIS_DECIDE_TIMEOUT_SECONDS = 110;
const JARVIS_DECIDE_PROCESS_TIMEOUT = "125 seconds";

export class JarvisCli extends Context.Service<
  JarvisCli,
  {
    readonly info: Effect.Effect<JarvisInfoResult>;
    readonly status: Effect.Effect<JarvisStatus>;
    readonly mcpServerFor: (threadId: ThreadId) => Effect.Effect<Option.Option<JarvisMcpServer>>;
    readonly cards: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<JarvisCard>, JarvisCliFailure>;
    readonly decide: (input: {
      readonly cardId: string;
      readonly effectHash: string;
      readonly choice: "confirm" | "cancel";
    }) => Effect.Effect<
      { readonly result: "succeeded" | "cancelled"; readonly card: JarvisCard },
      JarvisCliFailure
    >;
  }
>()("t3/jarvis/JarvisCli") {}

const MCP_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const DISCOVERY_TIMEOUT = "15 seconds";
const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const decodeInfoHeader = Schema.decodeUnknownOption(JarvisInfoHeader);
const decodeInfo = Schema.decodeUnknownOption(JarvisInfo);
const decodeCards = Schema.decodeUnknownOption(JarvisCardsEnvelope);
const decodeDecision = Schema.decodeUnknownOption(JarvisDecideEnvelope);
const decodeError = Schema.decodeUnknownOption(JarvisErrorEnvelope);

const notInstalled = {
  availability: "not-installed",
  detail: "Jarvis isn't installed where this environment expects it.",
} as const;
const settingsUnavailable = {
  availability: "not-installed",
  detail: "Jarvis's settings couldn't be read.",
} as const;
const badOutput = new JarvisCliFailure({
  code: "bad-output",
  detail: "Jarvis didn't give me a usable answer.",
  card: null,
});
const timeout = new JarvisCliFailure({
  code: "timeout",
  detail: "Jarvis took too long to answer.",
  card: null,
});

function readStdout(output: ProcessRunner.ProcessRunOutput) {
  return output.stdoutTruncated || output.stdoutInvalidUtf8
    ? Option.none()
    : decodeJson(output.stdout);
}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const mcpEnv = { HOME: environment.HOME ?? home, PATH: environment.PATH ?? "" };
  const copy = environment.JARVIS_COPY;
  const env = copy === undefined ? mcpEnv : { ...mcpEnv, JARVIS_COPY: copy };

  const run = (
    settings: JarvisSettings,
    verb: string,
    flags: ReadonlyArray<string>,
    processTimeout: typeof DISCOVERY_TIMEOUT | typeof JARVIS_DECIDE_PROCESS_TIMEOUT,
  ) =>
    runner.run({
      command: expandHomePath(settings.bunPath, home),
      args: [
        path.join(expandHomePath(settings.repoPath, home), "src/confirm/cli.ts"),
        verb,
        ...flags,
      ],
      env,
      inheritEnv: false,
      timeout: processTimeout,
    });

  const discover = Effect.fn("JarvisCli.discover")(function* (
    settings: JarvisSettings,
  ): Effect.fn.Return<JarvisInfoResult> {
    if (!settings.enabled) {
      return {
        availability: "disabled",
        detail: "Jarvis is turned off in this environment's settings.",
      };
    }
    const output = yield* run(settings, "info", [], DISCOVERY_TIMEOUT).pipe(Effect.option);
    if (Option.isNone(output) || output.value.code !== 0 || output.value.timedOut)
      return notInstalled;
    const json = readStdout(output.value);
    if (Option.isNone(json)) return notInstalled;

    const header = decodeInfoHeader(json.value);
    if (Option.isNone(header)) return notInstalled;
    if (header.value.v !== 1 || header.value.contract !== 1) {
      return {
        availability: "needs-update",
        detail: "Jarvis needs updating before RuCode can use it.",
      };
    }
    const decoded = decodeInfo(json.value);
    if (Option.isNone(decoded)) return notInstalled;
    const info = decoded.value;
    if (!info.store.exists) {
      return {
        availability: "not-installed",
        detail: "Jarvis hasn't run here yet, so it has no store.",
      };
    }
    return info.watcher.reachable
      ? { availability: "ready", detail: null, info }
      : { availability: "watcher-down", detail: "Jarvis's watcher isn't running.", info };
  });

  const cache = yield* Cache.make({ lookup: discover, capacity: 1, timeToLive: "30 seconds" });
  yield* settingsService.streamChanges.pipe(
    Stream.runForEach((current) =>
      Cache.keys(cache).pipe(
        Effect.flatMap((keys) =>
          Effect.forEach(
            keys,
            (key) =>
              Equal.equals(key, current.jarvis) ? Effect.void : Cache.invalidate(cache, key),
            { discard: true },
          ),
        ),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  const getSettings = settingsService.getSettings.pipe(Effect.map((settings) => settings.jarvis));
  const info = getSettings.pipe(
    Effect.flatMap((settings) => Cache.get(cache, settings)),
    Effect.orElseSucceed(() => settingsUnavailable),
  );
  const status = info.pipe(Effect.map(({ availability, detail }) => ({ availability, detail })));

  const mcpServerFor = Effect.fn("JarvisCli.mcpServerFor")(function* (threadId: ThreadId) {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    if (!MCP_ID.test(threadId) || !MCP_ID.test(environmentId))
      return Option.none<JarvisMcpServer>();
    const discovery = yield* info;
    if (!("info" in discovery)) return Option.none<JarvisMcpServer>();

    return Option.some<JarvisMcpServer>({
      type: "stdio",
      command: discovery.info.mcp.command,
      args: [
        ...discovery.info.mcp.args,
        "--rucode-thread",
        threadId,
        "--rucode-environment",
        environmentId,
      ],
      env: mcpEnv,
    });
  });

  const execute = Effect.fn("JarvisCli.execute")(function* (
    verb: "cards" | "decide",
    flags: ReadonlyArray<string>,
  ) {
    const settings = yield* getSettings.pipe(
      Effect.mapError(
        () =>
          new JarvisCliFailure({
            code: settingsUnavailable.availability,
            detail: settingsUnavailable.detail,
            card: null,
          }),
      ),
    );
    const discovery = yield* Cache.get(cache, settings);
    if (!("info" in discovery)) {
      return yield* new JarvisCliFailure({
        code: discovery.availability,
        detail: discovery.detail,
        card: null,
      });
    }

    const output = yield* run(
      settings,
      verb,
      flags,
      verb === "decide" ? JARVIS_DECIDE_PROCESS_TIMEOUT : DISCOVERY_TIMEOUT,
    ).pipe(
      Effect.mapError((error) => {
        switch (error._tag) {
          case "ProcessTimeoutError":
            return timeout;
          case "ProcessSpawnError":
            return new JarvisCliFailure({
              code: "spawn-failed",
              detail: "Jarvis couldn't start.",
              card: null,
            });
          default:
            return badOutput;
        }
      }),
    );
    if (output.timedOut) return yield* timeout;
    const json = readStdout(output);
    if (Option.isNone(json)) return yield* badOutput;
    if (output.code === 0) return json.value;
    if (output.code === 1 || output.code === 2) {
      const failure = decodeError(json.value);
      if (Option.isSome(failure)) {
        const { code, detail, card } = failure.value;
        return yield* new JarvisCliFailure({ code, detail, card });
      }
    }
    return yield* badOutput;
  });

  const cards = Effect.fn("JarvisCli.cards")(function* (threadId: ThreadId) {
    const decoded = decodeCards(yield* execute("cards", ["--thread", threadId]));
    if (
      Option.isNone(decoded) ||
      decoded.value.thread !== threadId ||
      decoded.value.cards.some((card) => card.threadId !== threadId)
    ) {
      return yield* badOutput;
    }
    return decoded.value.cards;
  });

  const decide = Effect.fn("JarvisCli.decide")(function* ({
    cardId,
    effectHash,
    choice,
  }: Parameters<JarvisCli["Service"]["decide"]>[0]) {
    const json = yield* execute("decide", [
      "--card",
      cardId,
      "--hash",
      effectHash,
      "--choice",
      choice,
      "--timeout-seconds",
      String(JARVIS_DECIDE_TIMEOUT_SECONDS),
    ]);
    const decoded = decodeDecision(json);
    const expectedResult = choice === "confirm" ? "succeeded" : "cancelled";
    if (
      Option.isNone(decoded) ||
      decoded.value.result !== expectedResult ||
      decoded.value.card.id !== cardId ||
      decoded.value.card.effectHash !== effectHash
    ) {
      return yield* badOutput;
    }
    const { result, card } = decoded.value;
    return { result, card };
  });

  return JarvisCli.of({ info, status, mcpServerFor, cards, decide });
});

export const layer = Layer.effect(JarvisCli, make).pipe(Layer.provide(NodePath.layer));
