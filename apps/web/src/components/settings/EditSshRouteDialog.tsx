import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { pipe } from "effect/Function";
import { T, useGT } from "gt-react";
import { useId, useRef, useState } from "react";

import { updateSshEnvironment as updateSshEnvironmentAtom } from "~/connection/onboarding";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  formatDesktopSshConnectionError,
  parseManualDesktopSshTarget,
} from "./ConnectionsSettings.logic";
import { SshAuthOptionFields } from "./SshAuthOptionFields";

export interface EditableSshRoute {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connectionId: string;
  readonly target: DesktopSshEnvironmentTarget;
}

export function EditSshRouteDialog({
  route,
  onClose,
}: {
  readonly route: EditableSshRoute | null;
  readonly onClose: () => void;
}) {
  if (route === null) return null;
  return <EditSshRouteDialogInner key={route.connectionId} route={route} onClose={onClose} />;
}

function EditSshRouteDialogInner({
  route,
  onClose,
}: {
  readonly route: EditableSshRoute;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const updateSshEnvironment = useAtomCommand(updateSshEnvironmentAtom, { reportFailure: false });
  const [host, setHost] = useState(route.target.alias);
  const [username, setUsername] = useState(route.target.username ?? "");
  const [port, setPort] = useState(route.target.port === null ? "" : String(route.target.port));
  const [identityFile, setIdentityFile] = useState(route.target.identityFile ?? "");
  const [certificateFile, setCertificateFile] = useState(route.target.certificateFile ?? "");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);

  const handleSubmit = async () => {
    if (isSavingRef.current) return;
    let target: DesktopSshEnvironmentTarget;
    try {
      target = parseManualDesktopSshTarget({
        host,
        username,
        port,
        identityFile,
        certificateFile,
      });
    } catch (parseError) {
      setError(formatDesktopSshConnectionError(parseError));
      return;
    }

    isSavingRef.current = true;
    setIsSaving(true);
    setError(null);
    const result = await updateSshEnvironment({
      environmentId: route.environmentId,
      connectionId: route.connectionId,
      target,
    });
    isSavingRef.current = false;
    setIsSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        pipe(squashAtomCommandFailure(result), formatDesktopSshConnectionError, setError);
      }
      return;
    }

    onClose();
    toastManager.add({
      type: "success",
      title: gt("SSH route updated"),
      description: gt("{environment} now connects via SSH {host}.", {
        environment: route.environmentLabel,
        host: target.alias,
      }),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isSaving) onClose();
      }}
    >
      <DialogPopup className="max-w-lg" showCloseButton={!isSaving}>
        <DialogHeader>
          <DialogTitle>
            <T>Edit SSH route</T>
          </DialogTitle>
          <DialogDescription>
            {gt("Update the SSH connection details for {environment}.", {
              environment: route.environmentLabel,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-foreground">
                <T>SSH host or alias</T>
              </span>
              <Input
                dir="ltr"
                value={host}
                onChange={(event) => setHost(event.target.value)}
                placeholder="devbox"
                disabled={isSaving}
                spellCheck={false}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-foreground">
                  <T>Username</T>
                </span>
                <Input
                  dir="ltr"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="root"
                  disabled={isSaving}
                  spellCheck={false}
                />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-foreground">
                  <T>Port</T>
                </span>
                <Input
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                  placeholder="22"
                  inputMode="numeric"
                  disabled={isSaving}
                  spellCheck={false}
                />
              </label>
            </div>
            <SshAuthOptionFields
              identityFile={identityFile}
              certificateFile={certificateFile}
              disabled={isSaving}
              onIdentityFileChange={setIdentityFile}
              onCertificateFileChange={setCertificateFile}
            />
            {error ? (
              <Alert variant="error">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={isSaving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={isSaving || host.trim().length === 0}>
            {isSaving ? <Spinner size="xs" /> : null}
            {isSaving ? gt("Saving…") : gt("Save")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
