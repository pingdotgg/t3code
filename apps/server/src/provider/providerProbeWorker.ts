// @effect-diagnostics nodeBuiltinImport:off -- this is the isolated probe CLI boundary.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as CodexErrors from "effect-codex-app-server/errors";
import { providerProbeCauseCodec, ProbeTimeout, type ProviderProbeInput } from "./ProviderProbe.ts";
import {
  ClaudeCapabilitiesProbeSdkError,
  probeClaudeCapabilitiesInProcess,
} from "./ClaudeProvider.ts";
import { resolveClaudeSettingsInProcess } from "./ClaudeSettings.ts";
import { probeCodexAppServerProviderInProcess } from "./CodexProvider.ts";
import { ClaudeAgentSdkQueryRunnerError } from "../orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.ts";

const respond = Effect.fn("ProviderProbe.respond")(function* <A, E, R>(
  probe: Effect.Effect<A, E, R>,
  error: Schema.Codec<E, unknown>,
) {
  const result = yield* Effect.exit(probe);
  const response = Exit.isSuccess(result)
    ? { ok: true, value: result.value }
    : {
        ok: false,
        cause: yield* Schema.encodeEffect(providerProbeCauseCodec(error))(result.cause),
      };
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve) =>
        process.stdout.write(`${JSON.stringify(response)}\n`, () => resolve()),
      ),
  );
});

export async function runProviderProbeWorker() {
  const chunks = await process.stdin.setEncoding("utf8").toArray();
  const { request, electronRunAsNode } = JSON.parse(chunks.join("")) as ProviderProbeInput;
  // Electron needs the flag to enter Node mode, but probes inherit the server's environment.
  if (electronRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
  else process.env.ELECTRON_RUN_AS_NODE = electronRunAsNode;
  const program = Effect.gen(function* () {
    switch (request.kind) {
      case "claude-capabilities":
        return yield* respond(
          probeClaudeCapabilitiesInProcess(
            request.settings,
            request.environment,
            request.cwd,
            request.includeStatus,
            yield* Scope.Scope,
          ),
          Schema.Union([ClaudeCapabilitiesProbeSdkError, ProbeTimeout]),
        );
      case "claude-settings":
        return yield* respond(
          resolveClaudeSettingsInProcess(request.options),
          ClaudeAgentSdkQueryRunnerError,
        );
      case "codex-status":
        return yield* respond(
          probeCodexAppServerProviderInProcess(request.input, true),
          CodexErrors.CodexAppServerError,
        );
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatSimple)])),
    ),
  );
  const fiber = Effect.runFork(program);
  const interrupt = () => Effect.runFork(Fiber.interrupt(fiber));
  process.once("SIGTERM", interrupt);
  process.once("SIGINT", interrupt);
  const result = await Effect.runPromise(Fiber.await(fiber));
  // SDKs may retain handles after abort. All probe finalizers have finished here.
  process.exit(Exit.isSuccess(result) ? 0 : 1);
}
