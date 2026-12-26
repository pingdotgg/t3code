import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import { requestGuarded } from "../rpc/client.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

export function createShellEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    /** Asked on each launch, so the opened app may take the focus from this client's window. */
    readonly createActivationToken?: () => Promise<string | null>;
  } = {},
) {
  return {
    openInEditor: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell:open-in-editor",
      tag: WS_METHODS.shellOpenInEditor,
      execute: (input) =>
        // Without a token the app still opens.
        Effect.promise(async () => options.createActivationToken?.().catch(() => null)).pipe(
          Effect.flatMap((activationToken) =>
            requestGuarded(
              WS_METHODS.shellOpenInEditor,
              activationToken ? { ...input, activationToken } : input,
            ),
          ),
        ),
    }),
  };
}
