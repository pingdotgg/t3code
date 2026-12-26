import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { CustomSpeechServer } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";
import type { EnvironmentPresentation } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Label } from "../ui/label";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const decodeServer = Schema.decodeUnknownOption(CustomSpeechServer);

/** Sets the environment's own speech server, and has read aloud use it. */
export function CustomSpeechServerDialog({
  environment,
  active,
  onEnable,
  close,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label" | "serverConfig">;
  /** Read aloud already uses this server, so the dialog only edits it. */
  active: boolean;
  onEnable: () => void;
  close: () => void;
}) {
  const { environmentId } = environment;
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "speech server update",
    reportFailure: false,
  });
  const sources = useSecretSources(environmentId);
  const saved = environment.serverConfig?.settings.customSpeechServer ?? null;
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? "");
  const [key, setKey] = useState<string | SecretReference>(
    isSecretReference(saved?.apiKey) ? saved.apiKey : "",
  );
  const [keyValid, setKeyValid] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A saved key arrives redacted; sending the marker back keeps it, unless the address changed.
  const storedKey = typeof saved?.apiKey === "string" ? saved.apiKey : "";
  const server = decodeServer({
    baseUrl: baseUrl.trim(),
    apiKey: typeof key === "string" ? key.trim() || storedKey : key,
  });

  const save = async (customSpeechServer: CustomSpeechServer | null) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const result = await updateSettings({
      environmentId,
      input: { patch: { customSpeechServer } },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, messages));
      return;
    }
    if (customSpeechServer && !active) onEnable();
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{gt`Custom speech server`}</DialogTitle>
          <DialogDescription>
            <T>
              Replies you play are sent to this server from{" "}
              <strong className="font-medium text-foreground">
                <Var>{environment.label}</Var>
              </strong>
              . It must accept OpenAI’s speech requests.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {canManage ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (keyValid && Option.isSome(server)) void save(server.value);
              }}
            >
              <div className="grid gap-1.5">
                <Label htmlFor="custom-speech-url">
                  <T>Base URL</T>
                </Label>
                <Input
                  id="custom-speech-url"
                  placeholder="http://localhost:8880/v1"
                  value={baseUrl}
                  disabled={busy}
                  autoFocus
                  spellCheck={false}
                  onChange={(event) => setBaseUrl(event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="custom-speech-key">
                  <T>API key (optional)</T>
                </Label>
                <SecretSourceInput
                  id="custom-speech-key"
                  aria-label={gt`API key`}
                  value={key}
                  configured={storedKey !== ""}
                  sources={sources}
                  disabled={busy}
                  onChange={(event) => setKey(event.target.value)}
                  onSecretChange={(secret) => setKey(secret ?? "")}
                  onValidityChange={setKeyValid}
                />
              </div>
            </form>
          ) : saved ? (
            <p className="break-all text-sm">{saved.baseUrl}</p>
          ) : (
            <p className="text-sm">
              <T>
                Ask an administrator on <Var>{environment.label}</Var> to add a speech server.
              </T>
            </p>
          )}
        </DialogPanel>
        {error && (
          <p className="px-6 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          {canManage && saved && active && (
            <div className="sm:mr-auto">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void save(null)}
              >
                <T>Remove server</T>
              </Button>
            </div>
          )}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          {canManage ? (
            <Button
              type="submit"
              form={formId}
              size="sm"
              disabled={busy || !keyValid || Option.isNone(server)}
            >
              {active ? gt`Save` : gt`Save and enable`}
            </Button>
          ) : saved && !active ? (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onEnable();
                close();
              }}
            >
              <T>Use server</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
