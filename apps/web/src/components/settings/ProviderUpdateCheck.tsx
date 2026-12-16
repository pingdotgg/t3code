/* oxlint-disable t3code/no-untranslated-copy -- the fork's words, in English until it translates them (FORK.md) */
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { canCheckForUpdates, providerUpdateCheckNote } from "./providerUpdateCheck.logic";

/**
 * Looks the agent's newest version up on the machine it runs on, when the user asks, whatever the
 * update-checks setting; a newer version then shows the card's own Update.
 */
export function ProviderUpdateCheck(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider | undefined;
  readonly hidden: boolean;
}) {
  const { environmentId, provider } = props;
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const check = useAtomCommand(serverEnvironment.checkProviderUpdate, { reportFailure: false });
  const [outcome, setOutcome] = useState<"checking" | "done" | "failed" | null>(null);
  // The check's own reply, which can arrive before the config stream brings the same snapshot.
  const [checked, setChecked] = useState<ServerProvider | undefined>(undefined);
  if (props.hidden || !canManage || provider === undefined || !canCheckForUpdates(provider)) {
    return null;
  }
  const onCheck = async () => {
    setOutcome("checking");
    const result = await check({
      environmentId,
      input: { provider: provider.driver, instanceId: provider.instanceId },
    });
    if (isAtomCommandInterrupted(result)) return setOutcome(null);
    if (result._tag === "Failure") return setOutcome("failed");
    setChecked(result.value.providers.find((each) => each.instanceId === provider.instanceId));
    setOutcome("done");
  };
  const note =
    outcome === "done" || outcome === "failed"
      ? providerUpdateCheckNote(checked ?? provider, outcome)
      : null;
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <Button
        type="button"
        size="xs"
        variant="outline"
        className="w-fit"
        disabled={outcome === "checking"}
        onClick={() => void onCheck()}
      >
        {outcome === "checking" ? <Spinner /> : <RefreshCwIcon />}
        {outcome === "checking" ? "Checking" : "Check for updates"}
      </Button>
      {note ? (
        <p
          aria-live="polite"
          className="text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]"
        >
          {note}
        </p>
      ) : null}
    </div>
  );
}
