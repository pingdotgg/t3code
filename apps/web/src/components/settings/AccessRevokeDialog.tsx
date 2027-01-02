import {
  accessFailureMessage,
  type AccessEnvironment,
  type AccessPlace,
  type DeviceRevocation,
  deviceRevocationFailure,
  otherClientsRevocationFailure,
  revokeDevice,
  revokeOnEnvironments,
} from "@t3tools/client-runtime/access-matrix";
import { revokedOtherClientsMessage } from "@t3tools/client-runtime/environment-access";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { type M, msg, T, useGT } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { authEnvironment } from "../../state/auth";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { textDirection } from "../../textDirection";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

/** One step of a revoke: a question, or what went wrong with a way to try the rest again. */
export interface RevokeStep {
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
  readonly failed: boolean;
  /**
   * Turns on approval for new devices, which the dialog offers to do first: without it a revoked
   * T3 Connect device signs straight back in. Resolves false when the setting wasn't saved.
   */
  readonly requireApproval?: () => Promise<boolean>;
  /** The next step, or null once nothing is left to do. */
  readonly run: () => Promise<RevokeStep | null>;
}

const revokeChecks = {
  isConnected: (environmentId: EnvironmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.connection
      .phase === "connected",
  canWrite: (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthAccessWriteScope),
};

/**
 * Offers to require approval before a T3 Connect device is revoked, on the one environment it
 * concerns. Older servers have no such setting, and a managed policy can lock it off.
 */
export function offerApproval(
  environments: ReadonlyArray<AccessEnvironment>,
  signsBackIn: boolean,
  m: M,
): Pick<RevokeStep, "requireApproval"> {
  const [environment] = environments;
  if (
    !signsBackIn ||
    environments.length !== 1 ||
    environment?.approvalRequired !== false ||
    !environment.canWrite ||
    isManagedSettingPath(
      appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environment.environmentId)
        ?.serverConfig?.managedPolicy,
      "requireConnectDeviceApproval",
    )
  ) {
    return {};
  }
  return {
    requireApproval: async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        {
          environmentId: environment.environmentId,
          input: { patch: { requireConnectDeviceApproval: true } },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") return true;
      toastManager.add({
        type: "error",
        title: m(msg("The settings could not be saved.")),
        description:
          accessFailureMessage(squashAtomCommandFailure(result), environment.label, m) ??
          m(msg("The action could not be completed. Try again.")),
      });
      return false;
    },
  };
}

export const deviceRevokeRun =
  (
    revocation: DeviceRevocation,
    environments: ReadonlyArray<AccessEnvironment>,
    m: M,
  ): RevokeStep["run"] =>
  async () => {
    const outcome = await revokeDevice(revocation, environments, {
      ...revokeChecks,
      revoke: (environmentId, proofKeyThumbprint) =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeConnectDevice,
          { environmentId, input: { proofKeyThumbprint } },
          { reportFailure: false },
        ),
    });
    const failure = deviceRevocationFailure(outcome, revocation.name, m);
    return failure === null
      ? null
      : {
          ...failure,
          confirm: m(msg("Try again")),
          failed: true,
          run: deviceRevokeRun(
            revocation,
            outcome.failed.map(({ environment }) => environment),
            m,
          ),
        };
  };

type RevokeEnvironment = Pick<AccessEnvironment, "environmentId" | "label">;

const environmentRevokeRun =
  <A,>(
    { environmentId, label }: RevokeEnvironment,
    title: string,
    revoke: () => Promise<AtomCommandResult<A, unknown>>,
    m: M,
    onRevoked?: (value: A) => void,
  ): RevokeStep["run"] =>
  async () => {
    const failed = (message: string): RevokeStep => ({
      title,
      message,
      confirm: m(msg("Try again")),
      failed: true,
      run: environmentRevokeRun({ environmentId, label }, title, revoke, m, onRevoked),
    });
    if (!readEnvironmentScope(environmentId, AuthAccessWriteScope)) {
      return failed(m(msg("This connection does not have permission to manage access.")));
    }
    const result = await revoke();
    if (result._tag === "Success") {
      onRevoked?.(result.value);
      return null;
    }
    const reason = isAtomCommandInterrupted(result)
      ? null
      : accessFailureMessage(squashAtomCommandFailure(result), label, m);
    return failed(reason ?? m(msg("The action could not be completed. Try again.")));
  };

export const sessionRevokeRun = ({ environment, sessions }: AccessPlace, m: M) =>
  environmentRevokeRun(
    environment,
    m(msg("Could not revoke client access")),
    () =>
      runAtomCommand(
        appAtomRegistry,
        authEnvironment.revokeClient,
        {
          environmentId: environment.environmentId,
          input: { sessionId: sessions[0]!.sessionId },
        },
        { reportFailure: false },
      ),
    m,
  );

/** Signs the other clients out of each environment, and offers to try again where that failed. */
export const otherClientsRevokeRun =
  (environments: ReadonlyArray<AccessEnvironment>, m: M): RevokeStep["run"] =>
  async () => {
    let revoked = 0;
    const outcome = await revokeOnEnvironments(environments, {
      ...revokeChecks,
      revoke: async (environmentId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeOtherClients,
          { environmentId, input: null },
          { reportFailure: false },
        );
        if (result._tag === "Success") revoked += result.value;
        return result;
      },
    });
    const failure = otherClientsRevocationFailure(outcome, m);
    // A partial failure names what was revoked itself.
    if (failure === null) {
      toastManager.add({
        type: "success",
        title: revokedOtherClientsMessage(revoked, m),
        description: m(
          msg("Other paired clients will need a new pairing link before reconnecting."),
        ),
      });
    }
    return failure === null
      ? null
      : {
          ...failure,
          confirm: m(msg("Try again")),
          failed: true,
          run: otherClientsRevokeRun(
            outcome.failed.map(({ environment }) => environment),
            m,
          ),
        };
  };

/** Asks before anything is revoked, and stays open to try again what failed. */
export function AccessRevokeDialog({
  step,
  onStep,
  onDone,
}: {
  readonly step: RevokeStep | null;
  readonly onStep: (next: RevokeStep | null) => void;
  readonly onDone?: () => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState(true);
  const confirm = async () => {
    if (step === null) return;
    setBusy(true);
    if (approval && step.requireApproval && !(await step.requireApproval())) {
      setBusy(false);
      return;
    }
    const next = await step.run();
    setBusy(false);
    onStep(next);
    if (next === null) {
      setApproval(true);
      onDone?.();
    }
  };
  return (
    <AlertDialog
      open={step !== null}
      onOpenChange={(open) => {
        if (open || busy) return;
        setApproval(true);
        onStep(null);
      }}
    >
      {step === null ? null : (
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle dir={textDirection(step.title)}>{step.title}</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block whitespace-pre-line" dir={textDirection(step.message)}>
                {step.message}
              </span>
            </AlertDialogDescription>
            {step.requireApproval ? (
              <label className="mt-2 flex cursor-pointer items-start gap-3 text-left">
                <Checkbox
                  className="mt-0.5"
                  checked={approval}
                  disabled={busy}
                  onCheckedChange={(checked) => setApproval(checked === true)}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-foreground">
                    <T>Require approval for new devices</T>
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    <T>The device has to be approved here before it can connect again.</T>
                  </span>
                </span>
              </label>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              {step.failed ? gt`Close` : gt`Cancel`}
            </AlertDialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
              {busy ? <Spinner size="sm" /> : null}
              {step.confirm}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      )}
    </AlertDialog>
  );
}
