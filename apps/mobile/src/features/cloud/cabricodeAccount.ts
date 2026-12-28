import { errorDisplayMessage, errorI18nMessage } from "@t3tools/client-runtime/errors";
import { createAccountAtoms } from "@t3tools/client-runtime/state/cabricodeAccount";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Runtime from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveCloudPublicConfig } from "./publicConfig";

export const cabricodeAccount = createAccountAtoms(Atom.runtime(Runtime.layer), {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
});

/** Runs an account command and throws what the cloud refused it with. */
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

export function useFailureMessage() {
  const m = useMessages();
  return (error: unknown) =>
    (errorI18nMessage(error) === undefined ? null : errorDisplayMessage(error, m)) ??
    sharedThreadErrorMessage(error, m);
}

/** Runs one request at a time and keeps what went wrong for the form to show. */
export function useRequest() {
  const failureMessage = useFailureMessage();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const running = useRef(false);
  const run = async (request: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setProblem(null);
    try {
      await request();
    } catch (error) {
      setProblem(failureMessage(error));
    }
    // Not in a finally clause: React Compiler skips a hook that has one.
    running.current = false;
    setPending(false);
  };
  return { pending, problem, run };
}
