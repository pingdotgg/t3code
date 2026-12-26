import { secretForUrl } from "@t3tools/client-runtime/secret-request";
import {
  type UsageSourceKind,
  usageSourceId,
  usageSourceKeyNote,
  usageSourceKeyProblem,
  usageSourceName,
  usageSourceUrlProblem,
  usageSourceUrlTaken,
  usageSourceWithUrl,
} from "@t3tools/client-runtime/usage-sources";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { UnifiedSettings, UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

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
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsNote } from "./SettingsNote";
import { FieldProblem, useSaveEnvironmentSettings } from "./SettingsItemRow";

/** What the dialog is open for: a new source of a kind, or a saved one. */
export interface UsageSourceTarget {
  readonly kind: UsageSourceKind;
  readonly saved: {
    readonly id: UsageLimitSourceId;
    readonly source: UsageLimitSourceConfig;
  } | null;
}

/**
 * Adds or edits a usage source. The key goes once to the environment's secret storage; settings
 * keep only a redaction marker.
 */
export function UsageLimitSourceDialog({
  target: { kind, saved },
  environmentId,
  environmentLabel,
  sources,
  onClose,
}: {
  readonly target: UsageSourceTarget;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const saveSettings = useSaveEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const [label, setLabel] = useState(saved?.source.label ?? "");
  const [urlDraft, setUrlDraft] = useState(saved?.source.url ?? "");
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(
    isSecretReference(saved?.source.managementKey) ? saved.source.managementKey : "",
  );
  const [keyValid, setKeyValid] = useState(true);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);

  const http = kind === "http";
  const url = urlDraft.trim();
  // The live entry: another client can change or remove it while this is open.
  const current =
    saved !== null && Object.hasOwn(sources, saved.id) ? sources[saved.id] : undefined;
  const removed = saved !== null && !saving && current === undefined;
  const key = secretForUrl(
    current === undefined ? null : { url: current.url, secret: current.managementKey },
    url,
    typeof keyDraft === "string" ? keyDraft.trim() : keyDraft,
  );
  const duplicate = usageSourceWithUrl(sources, { kind, url }, saved?.id);
  const urlProblem =
    usageSourceUrlProblem(url, m) ?? (duplicate ? usageSourceUrlTaken(duplicate, m) : null);
  const keyProblem = !keyValid
    ? gt`Enter a valid secret reference.`
    : usageSourceKeyProblem(kind, key, m);

  const save = async () => {
    setAttempted(true);
    if (saving || removed || urlProblem !== null || keyProblem !== null) return;
    const source: UsageLimitSourceConfig = {
      kind,
      ...(label.trim() ? { label: label.trim() } : {}),
      url,
      managementKey: key.value,
      enabled: current?.enabled ?? true,
    };
    setSaving(true);
    const done = await saveSettings({
      usageLimitSources: { [saved?.id ?? usageSourceId(url, sources, kind)]: source },
    });
    setSaving(false);
    if (!done) return;
    onClose();
    const name = usageSourceName(source);
    toastManager.add({
      type: "success",
      title: saved === null ? gt`Added ${{ name }}` : gt`Saved ${{ name }}`,
      ...(saved === null ? { description: gt`Its limits show in Usage → Limits.` } : {}),
    });
  };

  const keyLabel = http ? gt`Bearer token (optional)` : gt`Management key`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {saved !== null
              ? gt`Edit ${{ name: usageSourceName(saved.source) }}`
              : http
                ? gt`Add an HTTP quota source`
                : gt`Add a CLIProxyAPI hub`}
          </DialogTitle>
          <DialogDescription>
            {http ? (
              <T>
                Shows the limits an endpoint reports. <Var>{environmentLabel}</Var> reads it and
                stores the token.
              </T>
            ) : (
              <T>
                Shows the limits of every Codex, Claude, and Grok account the hub pools.{" "}
                <Var>{environmentLabel}</Var> reads it and stores the key.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <fieldset disabled={saving} className="contents">
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-url">
                  {http ? <T>Endpoint URL</T> : <T>Hub URL</T>}
                </Label>
                <Input
                  id="usage-source-url"
                  dir="ltr"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    http ? "https://example.com/quota.json" : "https://hub.example.ts.net:8318"
                  }
                  value={urlDraft}
                  aria-invalid={attempted && urlProblem !== null}
                  onChange={(event) => setUrlDraft(event.target.value)}
                  autoFocus
                />
                <FieldProblem>{attempted ? urlProblem : null}</FieldProblem>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-key">{keyLabel}</Label>
                <SecretSourceInput
                  id="usage-source-key"
                  aria-label={keyLabel}
                  aria-invalid={attempted && keyProblem !== null}
                  value={keyDraft}
                  configured={key.stored}
                  sources={secretSources}
                  environmentId={environmentId}
                  onChange={(event) => setKeyDraft(event.target.value)}
                  onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                  onValidityChange={setKeyValid}
                />
                {attempted && keyProblem !== null ? (
                  <FieldProblem>{keyProblem}</FieldProblem>
                ) : key.leftBehind && keyDraft === "" ? (
                  <p className="text-xs text-muted-foreground">{usageSourceKeyNote(kind, m)}</p>
                ) : null}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-label">
                  <T>Name (optional)</T>
                </Label>
                <Input
                  id="usage-source-label"
                  placeholder={
                    usageSourceUrlProblem(url) === null
                      ? usageSourceName({ url })
                      : gt`If empty, uses the host name`
                  }
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>
              {removed ? (
                <SettingsNote tone="danger">{gt`This usage source no longer exists.`}</SettingsNote>
              ) : null}
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="ghost" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} aria-busy={saving} disabled={saving || removed}>
            {saving ? <Spinner /> : null}
            {saved === null
              ? saving
                ? gt`Adding`
                : gt`Add source`
              : saving
                ? gt`Saving`
                : gt`Save`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
