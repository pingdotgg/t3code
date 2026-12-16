import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { linearAgentEnvironment } from "../../state/linearAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { SecretInput } from "../settings/SecretInput";
import { CopyRow, Field, linearAgentFailureText } from "./linearAgentShared";

const DEFAULT_APP_NAME = "J4 Code";

export function WizardCreateAppStep({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const saveApp = useAtomCommand(linearAgentEnvironment.saveApp, { reportFailure: false });
  const [appName, setAppName] = useState<string | null>(null);
  const [clientId, setClientId] = useState<string | null>(null);
  const [clientSecret, setClientSecret] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const name = appName ?? (status.appName.trim() || DEFAULT_APP_NAME);
  const idValue = clientId ?? status.clientId ?? "";
  const missing = {
    clientId: idValue.trim() === "",
    clientSecret: clientSecret.trim() === "" && status.clientSecretHint === null,
    webhookSecret: webhookSecret.trim() === "" && status.webhookSecretHint === null,
  };
  const dirty =
    name !== status.appName ||
    idValue.trim() !== (status.clientId ?? "") ||
    clientSecret.trim() !== "" ||
    webhookSecret.trim() !== "";
  const canSave = !saving && dirty && name.trim() !== "" && !missing.clientId;

  const save = async () => {
    setSaving(true);
    setFailure(null);
    setSaved(false);
    const result = await saveApp({
      environmentId,
      input: {
        appName: name.trim(),
        clientId: idValue.trim(),
        ...(clientSecret.trim() === "" ? {} : { clientSecret: clientSecret.trim() }),
        ...(webhookSecret.trim() === "" ? {} : { webhookSecret: webhookSecret.trim() }),
      },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(linearAgentFailureText(result, gt`Could not save the app.`));
      return;
    }
    setClientSecret("");
    setWebhookSecret("");
    setSaved(true);
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Create an OAuth application in Linear with the values below, enable webhooks, then paste
          the client ID, client secret and webhook signing secret it gives you.
        </T>
      </p>
      <Button
        variant="outline"
        size="sm"
        render={<a href={status.newAppUrl} target="_blank" rel="noreferrer noopener" />}
      >
        <T>Create the app in Linear</T>
        <ExternalLinkIcon aria-hidden className="size-3.5" />
      </Button>
      <div className="space-y-2">
        <Field label={gt`Application name`} htmlFor="linear-agent-app-name">
          <div className="flex items-center gap-2">
            <Input
              id="linear-agent-app-name"
              size="sm"
              className="min-w-0 flex-1"
              value={name}
              onChange={(event) => setAppName(event.target.value)}
            />
          </div>
        </Field>
        {status.callbackUrls.map((url) => (
          <CopyRow key={url} label={gt`Callback URL`} value={url} />
        ))}
        {status.webhookUrl ? (
          <CopyRow label={gt`Webhook URL`} value={status.webhookUrl} />
        ) : (
          <p className="text-xs text-warning-foreground">
            <T>Save and check the public URL first to get the webhook URL.</T>
          </p>
        )}
        <CopyRow
          label={gt`Webhook categories`}
          value={status.webhookCategories.join("\n")}
          multiline
        />
        <CopyRow label={gt`Scopes`} value={status.scopes.join(",")} />
        <p className="text-xs text-muted-foreground">
          <T>Turn on the app's "Agent" options so people can mention and assign it.</T>
        </p>
      </div>
      <div className="space-y-3">
        <Field label={gt`Client ID`} htmlFor="linear-agent-client-id">
          <Input
            id="linear-agent-client-id"
            size="sm"
            value={idValue}
            onChange={(event) => {
              setClientId(event.target.value);
              setSaved(false);
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <Field
          label={gt`Client secret`}
          htmlFor="linear-agent-client-secret"
          hint={status.clientSecretHint ? gt`saved ${status.clientSecretHint}` : undefined}
        >
          <SecretInput
            id="linear-agent-client-secret"
            size="sm"
            configured={status.clientSecretHint !== null}
            value={clientSecret}
            onChange={(event) => {
              setClientSecret(event.target.value);
              setSaved(false);
            }}
          />
          {missing.clientSecret ? (
            <p className="text-xs text-muted-foreground">
              <T>Required.</T>
            </p>
          ) : null}
        </Field>
        <Field
          label={gt`Webhook signing secret`}
          htmlFor="linear-agent-webhook-secret"
          hint={status.webhookSecretHint ? gt`saved ${status.webhookSecretHint}` : undefined}
        >
          <SecretInput
            id="linear-agent-webhook-secret"
            size="sm"
            configured={status.webhookSecretHint !== null}
            value={webhookSecret}
            onChange={(event) => {
              setWebhookSecret(event.target.value);
              setSaved(false);
            }}
          />
          {missing.webhookSecret ? (
            <p className="text-xs text-muted-foreground">
              <T>Required.</T>
            </p>
          ) : null}
        </Field>
      </div>
      <div className="flex items-center gap-3">
        <Button size="sm" disabled={!canSave} onClick={() => void save()}>
          {saving ? <Spinner className="size-3.5" /> : null}
          <T>Save</T>
        </Button>
        {saved ? (
          <span className="text-xs text-success-foreground">
            <T>Saved. Secrets stay on the server.</T>
          </span>
        ) : null}
        {failure ? <span className="text-xs text-destructive">{failure}</span> : null}
      </div>
    </div>
  );
}
