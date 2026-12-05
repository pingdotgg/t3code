/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bitwarden form is in English until its words join the catalogs (FORK.md) */
import type {
  EnvironmentId,
  SecretProviderConfig,
  SecretProviderId,
  ServerSettings,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { useState, type ReactNode } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import type { Icon } from "../Icons";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  BITWARDEN_SECRET_PROVIDER_LABEL,
  bitwardenProviderFromDraft,
  bitwardenServerLabel,
  draftFromBitwardenProvider,
  readBitwardenProvider,
  type BitwardenProviderDraft,
  type BitwardenRegion,
} from "./BitwardenSecretProvider.logic";

/** A shield with one half filled, after Bitwarden's mark. */
export const BitwardenIcon: Icon = (props) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} {...props}>
    <path
      strokeLinejoin="round"
      d="M4.5 3h15v9c0 4.6-3.7 7.7-7.5 9.2C8.2 19.7 4.5 16.6 4.5 12V3Z"
    />
    <path fill="currentColor" stroke="none" d="M12 5.5h5v6.6c0 3.1-2.3 5.4-5 6.7V5.5Z" />
  </svg>
);

const REGIONS: ReadonlyArray<{ readonly value: BitwardenRegion; readonly label: string }> = [
  { value: "us", label: "Bitwarden cloud, US (bitwarden.com)" },
  { value: "eu", label: "Bitwarden cloud, EU (bitwarden.eu)" },
  { value: "self-hosted", label: "Self-hosted server" },
];

/** A Bitwarden provider's settings row: where it reads from, and a missing token. */
export function BitwardenSecretProviderSummary({
  provider,
}: {
  readonly provider: SecretProviderConfig;
}) {
  const read = readBitwardenProvider(provider);
  if (read === undefined) return null;
  return (
    <span className="min-w-0 wrap-anywhere">
      {BITWARDEN_SECRET_PROVIDER_LABEL} · {bitwardenServerLabel(read.serverUrl)}
      {read.tokenStored ? null : (
        <span className="text-destructive"> · Access token missing, edit to add one</span>
      )}
    </span>
  );
}

export type BitwardenDialogTarget =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly id: SecretProviderId };

/** Mounted per open, so each open starts from a fresh draft; an edit of a removed provider shows nothing. */
export function BitwardenSecretProviderDialog({
  onClose,
  environmentId,
  environmentLabel,
  providers,
  target,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providers: ServerSettings["secretProviders"];
  readonly target: BitwardenDialogTarget;
}) {
  const existing = target.mode === "edit" ? providers[target.id] : undefined;
  if (target.mode === "edit" && existing === undefined) return null;
  return (
    <BitwardenDialogForm
      onClose={onClose}
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      existingIds={new Set(Object.keys(providers))}
      {...(target.mode === "edit" && existing !== undefined
        ? { existing: { id: target.id, config: existing } }
        : {})}
    />
  );
}

function BitwardenDialogForm({
  onClose,
  environmentId,
  environmentLabel,
  existingIds,
  existing,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly existingIds: ReadonlySet<string>;
  readonly existing?: { readonly id: SecretProviderId; readonly config: SecretProviderConfig };
}) {
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<BitwardenProviderDraft>(
    existing
      ? draftFromBitwardenProvider(existing.config)
      : { name: "", region: "us", serverUrl: "", accessToken: "" },
  );
  const [submitted, setSubmitted] = useState(false);
  const result = bitwardenProviderFromDraft(
    draft,
    existingIds,
    existing ? { mode: "edit", id: existing.id, provider: existing.config } : { mode: "add" },
  );
  const issues = Result.isFailure(result) ? result.failure : {};
  const shown = (field: keyof typeof issues) => (submitted ? issues[field] : undefined);
  const tokenStored = existing
    ? readBitwardenProvider(existing.config)?.tokenStored === true
    : false;

  const update = (patch: Partial<BitwardenProviderDraft>) => setDraft({ ...draft, ...patch });
  const save = () => {
    setSubmitted(true);
    if (Result.isFailure(result)) return;
    updateSettings({ secretProviders: { [result.success.id]: result.success.config } });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {existing
              ? `Edit ${existing.config.label}`
              : "Add a Bitwarden Secrets Manager provider"}
          </DialogTitle>
          <DialogDescription>
            Provider variables on {environmentLabel} can read secrets from it by ID. They are read
            with the bws CLI, which must be installed on that server, when a provider starts.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="bitwarden-secret-provider-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <Field id="bitwarden-provider-name" label="Name" error={shown("name")}>
              <Input
                id="bitwarden-provider-name"
                placeholder="Team secrets"
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={64}
                aria-invalid={shown("name") !== undefined}
                autoFocus
              />
            </Field>
            <Field id="bitwarden-provider-server" label="Server" error={shown("serverUrl")}>
              <Select
                value={draft.region}
                onValueChange={(value) => {
                  if (value !== null) update({ region: value as BitwardenRegion });
                }}
              >
                <SelectTrigger id="bitwarden-provider-server" aria-label="Server">
                  <SelectValue>
                    {REGIONS.find((region) => region.value === draft.region)?.label}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {REGIONS.map((region) => (
                    <SelectItem key={region.value} value={region.value}>
                      {region.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {draft.region === "self-hosted" ? (
                <Input
                  aria-label="Server address"
                  placeholder="https://bitwarden.example.com"
                  value={draft.serverUrl}
                  onChange={(event) => update({ serverUrl: event.target.value })}
                  maxLength={2048}
                  spellCheck={false}
                  aria-invalid={shown("serverUrl") !== undefined}
                />
              ) : null}
            </Field>
            <Field
              id="bitwarden-provider-token"
              label="Access token"
              error={shown("accessToken")}
              hint="A machine account's access token. It is kept in this server's secret store, never shown again, and sent only to the server above."
            >
              <Input
                id="bitwarden-provider-token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={tokenStored ? "Stored, enter a new token to replace it" : "0.…"}
                value={draft.accessToken}
                onChange={(event) => update({ accessToken: event.target.value })}
                maxLength={4096}
                aria-invalid={shown("accessToken") !== undefined}
              />
            </Field>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="bitwarden-secret-provider-form"
            disabled={submitted && Result.isFailure(result)}
          >
            {existing ? "Save changes" : "Add provider"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Field({
  id,
  label,
  error,
  hint,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly error: string | undefined;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error !== undefined ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {hint !== undefined ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
