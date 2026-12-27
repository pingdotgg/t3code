import { createAccountAtoms } from "@t3tools/client-runtime/state/cabricodeAccount";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CabriCodeActiveOrgState } from "@t3tools/contracts/cabricodeCloud";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveCloudPublicConfig } from "./publicConfig";

export const cloudHttpAtomRuntime = Atom.runtime(
  Layer.effect(
    HttpClient.HttpClient,
    runtime.contextEffect.pipe(
      Effect.map((context) => Context.get(context, HttpClient.HttpClient)),
    ),
  ),
);

export const cloudRelayUrl = () => resolveCloudPublicConfig().relayUrl ?? "";

/** Works in the desktop app too, whose renderer has no Better Auth client. */
export const cabricodeAccount = createAccountAtoms(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: cloudRelayUrl,
});

/** The organization this session acts in. A failed refresh keeps the last answer. */
export function activeOrganization(
  state: Atom.Type<typeof cabricodeAccount.activeOrgAtom>,
): CabriCodeActiveOrgState["organizations"][number] | null {
  const loaded = Option.getOrNull(AsyncResult.value(state));
  return loaded?.organizations.find(({ id }) => id === loaded.activeOrganizationId) ?? null;
}

/** Runs an account command and throws what the cloud refused it with, for `useAuthSubmit`. */
export async function runAccountCommand<W, A, E>(
  command: AtomCommand<W, A, E>,
  input: W,
): Promise<A> {
  const result = await runAtomCommand(appAtomRegistry, command, input, {
    reportFailure: false,
    reportDefect: false,
  });
  if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  return result.value;
}
