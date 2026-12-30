import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { tandemHearingModel } from "@t3tools/client-runtime/tandem-voice";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useState } from "react";

import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import {
  cancelTandemHearingModel,
  downloadTandemHearingModel,
  speechModelsAtom,
} from "../../state/tandemHearing";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

/** The speech model the live session needs to hear on this Windows machine by itself. */
export function TandemHearingModel({
  environmentId,
  machine,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const modelsAtom = speechModelsAtom(environmentId);
  const models = AsyncResult.getOrElse(useAtomValue(modelsAtom), () => null)?.models ?? [];
  const refresh = useAtomRefresh(modelsAtom);
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const download = useAtomCommand(downloadTandemHearingModel, { reportFailure: false });
  const cancel = useAtomCommand(cancelTandemHearingModel, { reportFailure: false });
  const [requested, setRequested] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const model = tandemHearingModel(models, problem, m);
  const polling = requested || model?.action === "cancel";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the environment's download progress while it runs.
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(refresh, 1_000);
    return () => window.clearInterval(timer);
  }, [polling, refresh]);
  if (model === null || prepared === null) return null;
  const { id, status, action } = model;
  return (
    <SettingsRow
      title={gt`Speech model on ${{ machine }}`}
      description={<span role={problem === null ? undefined : "alert"}>{status}</span>}
      control={
        action !== null && canManage ? (
          <Button
            size="xs"
            variant="outline"
            disabled={requested && action === "download"}
            onClick={async () => {
              setProblem(null);
              if (action === "download") setRequested(true);
              const run = action === "download" ? download : cancel;
              const result = await run({ prepared, modelId: id });
              if (action === "download") setRequested(false);
              if (result._tag === "Failure") {
                const failure = squashAtomCommandFailure(result);
                setProblem(
                  failure instanceof Error
                    ? (thrownErrorMessage(failure, m) ?? failure.message)
                    : String(failure),
                );
              }
              refresh();
            }}
          >
            {action === "download" ? gt({ context: "verb" })`Download` : gt`Cancel`}
          </Button>
        ) : null
      }
    />
  );
}
