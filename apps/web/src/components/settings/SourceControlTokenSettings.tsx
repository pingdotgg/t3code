import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { T, useGT, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  readHostCredentialSettings,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
} from "@t3tools/client-runtime/source-control-clients";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const hasToken = (token: SettingsSecretValue | undefined) =>
  typeof token === "string" ? token.length > 0 : token !== undefined;

export function SourceControlTokenSettings({
  environmentId,
  definition,
  credentials,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  // Translates the GitHub definition's English `tokenAccess`.
  const tokenAccess =
    definition.kind === "github"
      ? gt`read and write access to pull requests and contents`
      : credentials.tokenAccess;
  const { tokens } = useEnvironmentSettings(environmentId, (settings) =>
    readHostCredentialSettings(settings, definition.kind),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} token`,
  });
  const defaultHost = definition.publicHost ?? "";
  const [host, setHost] = useState(defaultHost);
  const secretSources = useSecretSources(environmentId);
  const [pending, setPending] = useState<{
    readonly key: string;
    readonly draft: string | SecretReference;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const normalizedHost = host.trim().toLowerCase();
  const savedToken = tokens[normalizedHost];
  const isSaved = hasToken(savedToken);
  const savedHosts = Object.entries(tokens)
    .filter(([, value]) => hasToken(value))
    .map(([saved]) => saved);
  const sourceKey = JSON.stringify([normalizedHost, savedToken ?? ""]);
  const draft =
    pending?.key === sourceKey ? pending.draft : isSecretReference(savedToken) ? savedToken : "";
  const submission = typeof draft === "string" ? draft.trim() : draft;

  const save = async (target: string, token: SettingsSecretValue) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      // Send the whole map; other tokens' redaction markers preserve their values.
      input: {
        patch: {
          sourceControlHosts: { [definition.kind]: { tokens: { ...tokens, [target]: token } } },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setPending(null);
      onSaved();
    }
  };

  const link = normalizedHost || defaultHost;
  return (
    <SettingsSection
      title={gt`Access token`}
      description={
        <>
          <T>
            Works without the <Var>{credentials.cliLabel}</Var>, and is used before{" "}
            <code className="font-mono text-foreground">
              <Var>{credentials.tokenEnvVar}</Var>
            </code>{" "}
            and the{" "}
            <code className="font-mono text-foreground">
              <Var>{credentials.cliName}</Var>
            </code>{" "}
            login. It needs <Var>{tokenAccess}</Var>.
          </T>{" "}
          {link ? (
            <InlineButton
              render={
                <a href={credentials.newTokenUrl(link)} target="_blank" rel="noreferrer noopener" />
              }
            >
              <T>Create a token</T>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </InlineButton>
          ) : null}
        </>
      }
    >
      <form
        className="grid gap-3 py-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (normalizedHost && submission !== "") void save(normalizedHost, submission);
        }}
      >
        {/* Locked while saving: a successful save clears the draft, which would drop edits made mid-request. */}
        <fieldset disabled={saving} className="contents">
          <div className="grid items-end gap-3 sm:grid-cols-[12rem_1fr_auto]">
            <div className="grid gap-1.5">
              <Label htmlFor={`${definition.kind}-token-host-${environmentId}`}>
                <T>Host</T>
              </Label>
              <Input
                dir="ltr"
                id={`${definition.kind}-token-host-${environmentId}`}
                autoComplete="off"
                size="sm"
                placeholder={defaultHost}
                value={host}
                onChange={(event) => setHost(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${definition.kind}-token-${environmentId}`}>
                <T>Token</T>
              </Label>
              <SecretSourceInput
                id={`${definition.kind}-token-${environmentId}`}
                size="sm"
                aria-label={gt`${{ host: definition.label }} token`}
                environmentId={environmentId}
                configured={isSaved && !isSecretReference(savedToken)}
                value={draft}
                sources={secretSources}
                onChange={(event) => setPending({ key: sourceKey, draft: event.target.value })}
                onSecretChange={(secret) => setPending({ key: sourceKey, draft: secret ?? "" })}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={!normalizedHost || submission === "" || saving}
            >
              {saving ? <Spinner /> : null}
              <T>Save</T>
            </Button>
          </div>
        </fieldset>
      </form>
      {savedHosts.map((saved) => (
        <SettingsRow
          key={saved}
          title={<span dir="ltr">{saved}</span>}
          description={gt`Token saved`}
          control={
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              aria-label={gt`Remove the token for ${{ host: saved }}`}
              onClick={() => void save(saved, "")}
            >
              <T>Remove</T>
            </Button>
          }
        />
      ))}
    </SettingsSection>
  );
}
