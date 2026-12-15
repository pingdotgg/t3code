import { useAtomValue } from "@effect/atom-react";
import {
  type AtomCommand,
  createEnvironmentRpcCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type FactoryAnswerNeedInput,
  type FactoryForemanSendInput,
  type FactorySaveSpecInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { useFactoryReading } from "./state";

/** The only writes the Factory page makes. Each hook returns the same shape. */
export type ActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "unavailable" | "failed" };

export interface FactoryAction<Input> {
  /** False without a connection, and for a session that may only read. */
  readonly available: boolean;
  readonly pending: boolean;
  readonly run: (input: Input) => Promise<ActionResult>;
}

interface Target<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

// The same request sent twice, as by a double click, is one request.
const concurrency = {
  mode: "singleFlight" as const,
  key: (target: Target<unknown>) => JSON.stringify(target),
};
const foremanSend = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:factory:foreman-send",
  tag: WS_METHODS.factoryForemanSend,
  concurrency,
});
const checkNow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:factory:check-now",
  tag: WS_METHODS.factoryCheckNow,
  concurrency,
});
const answerNeed = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:factory:answer-need",
  tag: WS_METHODS.factoryAnswerNeed,
  concurrency,
});
const saveSpec = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:factory:save-spec",
  tag: WS_METHODS.factorySaveSpec,
  concurrency,
});

function useFactoryAction<Input, A, E>(
  command: AtomCommand<Target<Input>, A, E> & {
    readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
  },
): FactoryAction<Input> {
  const primaryId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  // The Mac whose status `useFactoryReading` shows.
  const environmentId = primaryId ?? connectedIds[0] ?? null;
  const available = useAtomValue(command.permissionAtom(environmentId));
  const send = useAtomCommand(command, { reportFailure: false });
  const [pending, setPending] = useState(false);
  return {
    available,
    pending,
    run: async (input) => {
      if (environmentId === null || !available) return { ok: false, reason: "unavailable" };
      setPending(true);
      const result = await send({ environmentId, input });
      setPending(false);
      return AsyncResult.isSuccess(result) ? { ok: true } : { ok: false, reason: "failed" };
    },
  };
}

/** Message a project's Foreman; `steer` joins the running turn, `agentKey` names another chat. */
export const useForemanSendAction = (): FactoryAction<FactoryForemanSendInput> =>
  useFactoryAction(foremanSend);

/** Run the capacity probe now, up to a minute or so, then read the status again. */
export function useCheckNowAction(): FactoryAction<Record<string, never>> {
  const { refresh } = useFactoryReading();
  const action = useFactoryAction(checkNow);
  return {
    ...action,
    run: async () => {
      const result = await action.run({});
      if (result.ok) refresh();
      return result;
    },
  };
}

/** Answer a Needs you item that is a choice (a pick or a decision) with one of its `choices`. */
export const useAnswerNeedAction = (): FactoryAction<FactoryAnswerNeedInput> =>
  useFactoryAction(answerNeed);

/** Save a spec for a project, in the house format. */
export const useSaveSpecAction = (): FactoryAction<FactorySaveSpecInput> =>
  useFactoryAction(saveSpec);
