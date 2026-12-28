import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg } from "gt-i18n";

import { readCodexSetupMode } from "./providerInstanceSettings.ts";
import { isProviderSignInActive } from "./providerSignIn.ts";
import { atomCommandFailureMessage, runAtomCommand, type AtomCommand } from "./state/runtime.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";

export interface CodexCliSignInTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
}

export function codexCliSignInTarget(
  environmentId: EnvironmentId,
  item: OrchestrationV2TurnItem | undefined,
): CodexCliSignInTarget | null {
  if (item?.type !== "system_notice" && item?.type !== "error") return null;
  const target = item.type === "error" ? item.failure.codexCliSignIn : item.codexCliSignIn;
  return target ? { environmentId, ...target, threadId: item.threadId } : null;
}

export function createCodexCliSignIn(
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "settingsValueAtom" | "providerAuthState" | "startProviderAuth" | "cancelProviderAuth"
  >,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.family((instanceId: ProviderInstanceId) => {
      const input = { instanceId, switchTo: "codexCli" } as const;
      const failure = Atom.make<string | null>(null);
      return Atom.make((get) => {
        const instance = get(server.settingsValueAtom(environmentId))?.providerInstances[
          instanceId
        ];
        const enabled = instance?.driver === "codex" && resolveProviderInstanceEnabled(instance);
        if (enabled && readCodexSetupMode(instance.config) === "existing")
          return { notice: msg("Signed in to Codex CLI") };
        if (!enabled || !get(server.startProviderAuth.permissionAtom(environmentId, input)))
          return { notice: msg("This connection can't play audio.") };

        const result = get(server.providerAuthState({ environmentId, input }));
        const auth = AsyncResult.getOrElse(result, () => null);
        const active = isProviderSignInActive(auth);
        const interaction = auth?.interaction;
        const url =
          interaction?.type === "browser" || interaction?.type === "deviceCode"
            ? interaction.url
            : null;
        const flowId = active && auth?.phase !== "verifying" ? auth?.flowId : null;
        const { registry } = get;
        const run = async <W>(command: AtomCommand<W, unknown, unknown>, value: W, m: M) => {
          registry.set(failure, null);
          const response = await runAtomCommand(registry, command, value, { reportFailure: false });
          if (response._tag === "Failure")
            registry.set(failure, atomCommandFailureMessage(response, m));
        };
        return {
          notice: null,
          message: !active
            ? msg("Switch all chats on this connection to Codex CLI and retry this clip.")
            : interaction?.type === "deviceCode"
              ? msg`Enter code ${{ code: interaction.userCode }} on the sign-in page.`
              : url
                ? msg("Waiting for you to finish in your browser…")
                : auth?.phase === "waiting"
                  ? msg("Sign-in is in progress in another client.")
                  : msg("Connecting…"),
          error: get(failure) ?? (auth?.phase === "failed" ? auth.message : null),
          start: active
            ? null
            : (retryThreadId: ThreadId, callbackMode: "client" | "server", m: M) =>
                run(
                  server.startProviderAuth,
                  { environmentId, input: { ...input, retryThreadId, callbackMode } },
                  m,
                ),
          cancel: flowId
            ? (m: M) =>
                run(server.cancelProviderAuth, { environmentId, input: { ...input, flowId } }, m)
            : null,
          url,
          openFailed: (m: M) => registry.set(failure, m(msg("Could not open the sign-in page."))),
        };
      });
    }),
  );
}
