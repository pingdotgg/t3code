import { useAtomSet } from "@effect/atom-react";
import { gatewayRecovery, gatewayRecoveryText } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import type { EnvironmentPresentation } from "../state/environments";
import { addEnvironmentPrefillAtom } from "../state/linkedThreadView";
import { useAtomCommand } from "../state/use-atom-command";
import { resumeGatewaySignIn } from "./onboarding";

/**
 * What the person can do when an environment behind a company gateway stopped working, with
 * the words for it. Null when there is nothing for them to do. Nothing here runs by itself:
 * `run` can put the company's sign-in on screen, so only a press may call it.
 */
export function useGatewayRecovery(environment: EnvironmentPresentation | null) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const resume = useAtomCommand(resumeGatewaySignIn, { reportFailure: false });
  const [running, setRunning] = useState(false);
  const recovery =
    environment === null ? null : gatewayRecovery(environment.entry, environment.connection);
  if (environment === null || recovery === null) return null;
  const { environmentId, label } = environment;

  const setUpAgain = () => {
    setPrefill({
      environmentId,
      label,
      host: new URL(recovery.httpBaseUrl).host,
      gateway: recovery.action,
    });
    void navigate({ to: "/settings/connections" });
  };
  const run = async () => {
    if (recovery.through === "setup") {
      setUpAgain();
      return;
    }
    setRunning(true);
    let result = await resume({ environmentId });
    if (result._tag === "Success" && result.value === "another-account") {
      const confirmed = await requestConfirmDialog(
        gt`Use ${{ environment: label }} as a different account?
You signed in as someone else. What this device stored for the last account is cleared.`,
      );
      if (confirmed !== true) {
        setRunning(false);
        return;
      }
      result = await resume({ environmentId, acceptAnotherAccount: true });
    }
    setRunning(false);
    if (result._tag === "Success") {
      if (result.value === "signed-out") setUpAgain();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not sign in`,
        description:
          (error instanceof Error ? thrownErrorMessage(error, messages) : null) ?? gt`Try again.`,
      }),
    );
  };
  return { ...gatewayRecoveryText(recovery, messages), running, run };
}
