import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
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
          Create an OAuth application in Linear with the values below. Developer name, Developer URL
          and Description can be anything. Linear shows the webhook signing secret on the form, and
          the client ID and client secret after you click Create. Paste all three here.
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
        <CopyRow label={gt`Redirect URIs`} value={status.callbackUrls.join("\n")} multiline />
        {status.webhookUrl ? (
          <CopyRow label={gt`Webhook URL`} value={status.webhookUrl} />
        ) : (
          <p className="text-xs text-warning-foreground">
            <T>Check the public URL in step 1 to get the webhook URL.</T>
          </p>
        )}
        <div className="flex flex-wrap gap-x-8 gap-y-2 px-2.5">
          <EventList label={gt`App events`} events={status.appEvents} />
          <EventList label={gt`Authorization events`} events={status.authorizationEvents} />
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            Turn on Webhooks and tick these events. Leave Public and Client credentials off. Linear
            has no field for scopes: J4 Code requests <Var>{status.scopes.join(", ")}</Var> when you
            install.
          </T>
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

/** Checkboxes in Linear's form, so a list to tick off rather than values to copy. */
function EventList({
  label,
  events,
}: {
  readonly label: string;
  readonly events: ReadonlyArray<string>;
}) {
  return (
    <div>
      <div className="text-2xs text-muted-foreground">{label}</div>
      <ul className="list-disc pl-4 text-xs">
        {events.map((event) => (
          <li key={event}>{event}</li>
        ))}
      </ul>
    </div>
  );
}
