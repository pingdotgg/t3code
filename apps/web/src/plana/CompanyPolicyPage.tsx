import {
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  UiSurface,
  type ManagedPolicyDocument,
  type ManagedPolicyLimits,
  type ManagedPolicyUi,
  type ManagedProviderInstance,
  type RuntimeMode,
} from "@t3tools/contracts";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import { T, useGT, useMessages, Var, msg } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { runtimeModeConfig, runtimeModeOptions } from "../components/chat/runtimeModeConfig";
import { policyEntry, withPolicyEntry } from "../components/settings/managedPolicyEdit.logic";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { useEnvironmentThemeDefinitions } from "../hooks/useEnvironmentTheme";
import { useCompanyPolicy } from "./CompanyPolicyEditing";
import type { RemoteAuditRow, RemoteSecretMeta, SecretInput } from "./companyPolicy.logic";

type Update = (change: (document: ManagedPolicyDocument) => ManagedPolicyDocument) => void;
/** A change to some fields, where `undefined` removes one. */
type FieldPatch<A> = { readonly [K in keyof A]?: A[K] | undefined };

const SURFACE_LABELS = {
  git: {
    title: msg("Git and pull requests"),
    detail: msg("Branch, worktree and pull request controls."),
  },
  dev: {
    title: msg("Developer tools"),
    detail: msg("Terminal, side panels and developer commands."),
  },
  modelPicker: {
    title: msg("Model picker"),
    detail: msg("The model and effort picker in the composer."),
  },
  accessControls: {
    title: msg("Permission mode picker"),
    detail: msg("The composer's choice of how much agents may do unasked."),
  },
  workspaceDetails: {
    title: msg("Thread details"),
    detail: msg("The thread details card."),
  },
  projectFilter: {
    title: msg("Sidebar project filter"),
    detail: msg("The sidebar's project filter and the thread menu's filter entry."),
  },
  settledShelf: {
    title: msg("Settled threads shelf"),
    detail: msg("Settled threads stay searchable and can still be opened."),
  },
} satisfies Record<UiSurface, { readonly title: string; readonly detail: string }>;

const UNSET = "__unset";

const withUi = (document: ManagedPolicyDocument, patch: FieldPatch<ManagedPolicyUi>) => {
  const ui = Object.fromEntries(
    Object.entries({ ...document.ui, ...patch }).filter(([, value]) => value !== undefined),
  );
  const { ui: _old, ...rest } = document;
  return Object.keys(ui).length === 0 ? rest : { ...rest, ui };
};

const withLimits = (document: ManagedPolicyDocument, patch: FieldPatch<ManagedPolicyLimits>) => {
  const limits = Object.fromEntries(
    Object.entries({ ...document.limits, ...patch }).filter(([, value]) => value !== undefined),
  );
  const { limits: _old, ...rest } = document;
  return Object.keys(limits).length === 0 ? rest : { ...rest, limits };
};

/** Pins `driver` to `instance`, or unpins it with `undefined`. */
const withProviderInstance = (
  document: ManagedPolicyDocument,
  driver: string,
  instance: ManagedProviderInstance | undefined,
) => {
  const { [driver]: _removed, ...others }: Readonly<Record<string, ManagedProviderInstance>> =
    document.limits?.providers?.instances ?? {};
  const instances = instance === undefined ? others : { ...others, [driver]: instance };
  const { instances: _old, ...providers } = document.limits?.providers ?? {};
  const next = Object.keys(instances).length === 0 ? providers : { ...providers, instances };
  return withLimits(document, {
    providers: Object.keys(next).length === 0 ? undefined : next,
  });
};

/** Policy parts with no upstream Settings row: shell, look, limits, provider pins, secrets, history. */
export function CompanyPolicyPage(): ReactNode {
  const { session, update } = useCompanyPolicy();
  if (session === null) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          <T>
            Organization admins manage their organization here after choosing Edit company policy at
            the top of Settings.
          </T>
        </p>
      </SettingsPageContainer>
    );
  }
  const { document } = session;
  return (
    <SettingsPageContainer>
      <OrganizationSection document={document} update={update} />
      <LookSection document={document} update={update} />
      <HiddenSurfacesSection document={document} update={update} />
      <LimitsSection document={document} update={update} />
      <ProviderPinsSection document={document} update={update} />
      <SecretsSection secrets={session.saved.secrets} />
      <HistorySection entries={session.saved.auditEntries} />
    </SettingsPageContainer>
  );
}

function OrganizationSection(props: { document: ManagedPolicyDocument; update: Update }) {
  const gt = useGT();
  const { document, update } = props;
  return (
    <SettingsSection title={gt`Organization`}>
      <SettingsRow
        title={gt`Name`}
        description={gt`Shown on every setting the policy locks.`}
        control={
          <Input
            size="sm"
            aria-label={gt`Organization name`}
            value={document.organization}
            onChange={(event) => {
              const organization = event.target.value;
              update((doc) => ({ ...doc, organization }));
            }}
          />
        }
      />
      <SettingsRow
        title={gt`Support link`}
        description={gt`Where people go with questions about a locked setting.`}
        control={
          <Input
            size="sm"
            aria-label={gt`Support link`}
            placeholder="https://"
            value={document.supportUrl ?? ""}
            onChange={(event) => {
              const supportUrl = event.target.value.trim();
              update(({ supportUrl: _old, ...doc }) =>
                supportUrl === "" ? doc : { ...doc, supportUrl },
              );
            }}
          />
        }
      />
    </SettingsSection>
  );
}

function LookSection(props: { document: ManagedPolicyDocument; update: Update }) {
  const gt = useGT();
  const { document, update } = props;
  const ui = document.ui ?? {};
  const environmentThemes = useEnvironmentThemeDefinitions();
  const theme = policyEntry(document, { scope: "server", key: "defaultTheme" });
  const currentThemeId = typeof theme?.value === "string" ? theme.value : null;
  const seenThemeIds = new Set<string>();
  const availableThemes = [...environmentThemes, ...BUILT_IN_THEMES]
    .filter((candidate) => {
      if (seenThemeIds.has(candidate.id)) return false;
      seenThemeIds.add(candidate.id);
      return true;
    })
    .map((candidate) => ({ id: candidate.id, label: candidate.label }));
  const themeOptions =
    currentThemeId !== null && !seenThemeIds.has(currentThemeId)
      ? [{ id: currentThemeId, label: currentThemeId }, ...availableThemes]
      : availableThemes;
  const threadOrder = policyEntry(document, { scope: "client", key: "sidebarThreadSortOrder" });
  const threadOrderLabels: Readonly<Record<string, string>> = {
    [UNSET]: gt`Users choose`,
    updated_at: gt`Recently updated`,
    created_at: gt`Recently created`,
  };
  return (
    <SettingsSection title={gt`Look`}>
      <SettingsRow
        title={gt`Shell`}
        description={gt`Plana marks a policy written for Plana. It hides and presets nothing by itself.`}
        control={
          <Select
            value={ui.shell ?? "default"}
            onValueChange={(shell) => {
              if (shell === "plana" || shell === "default") {
                update((doc) => withUi(doc, { shell }));
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Shell`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="plana">{gt`Plana`}</SelectItem>
              <SelectItem value="default">T3 Code</SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt`App name`}
        description={gt`Replaces T3 Code in the window title and at the top of the sidebar.`}
        control={
          <Input
            size="sm"
            aria-label={gt`App name`}
            placeholder="T3 Code"
            value={ui.appName ?? ""}
            onChange={(event) => {
              const appName = event.target.value;
              update((doc) =>
                withUi(doc, { appName: appName.trim() === "" ? undefined : appName }),
              );
            }}
          />
        }
      />
      <SettingsRow
        title={gt`Logo`}
        description={gt`An https image used as the favicon and at the top of the sidebar.`}
        control={
          <Input
            size="sm"
            aria-label={gt`Logo address`}
            placeholder="https://"
            value={ui.logoUrl ?? ""}
            onChange={(event) => {
              const logoUrl = event.target.value.trim();
              update((doc) => withUi(doc, { logoUrl: logoUrl === "" ? undefined : logoUrl }));
            }}
          />
        }
      />
      <SettingsRow
        title={gt`Dark mode logo`}
        description={gt`Optional https image used in dark mode instead of the main logo.`}
        control={
          <Input
            size="sm"
            aria-label={gt`Dark mode logo address`}
            placeholder="https://"
            value={ui.darkLogoUrl ?? ""}
            onChange={(event) => {
              const darkLogoUrl = event.target.value.trim();
              update((doc) =>
                withUi(doc, { darkLogoUrl: darkLogoUrl === "" ? undefined : darkLogoUrl }),
              );
            }}
          />
        }
      />
      <SettingsRow
        title={gt`Invert logo in dark mode`}
        description={gt`For a single dark monochrome logo when no dark mode logo is set.`}
        control={
          <Switch
            aria-label={gt`Invert logo in dark mode`}
            checked={ui.monochromeLogo === true}
            onCheckedChange={(checked) =>
              update((doc) => withUi(doc, { monochromeLogo: checked ? true : undefined }))
            }
          />
        }
      />
      <SettingsRow
        title={gt`Default theme`}
        description={gt`The theme every client starts on. People can still pick their own.`}
        control={
          <Select
            value={currentThemeId ?? UNSET}
            onValueChange={(value) => {
              if (value === null) return;
              update((doc) =>
                withPolicyEntry(
                  doc,
                  { scope: "server", key: "defaultTheme" },
                  value === UNSET ? undefined : { value, locked: theme?.locked ?? false },
                ),
              );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Default theme`}>
              <SelectValue>
                {(value: string) =>
                  value === UNSET
                    ? gt`Users choose`
                    : (themeOptions.find((candidate) => candidate.id === value)?.label ?? value)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={UNSET}>{gt`Users choose`}</SelectItem>
              {themeOptions.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt`Thread order`}
        description={gt`How conversations are ordered in the sidebar.`}
        control={
          <Select
            value={typeof threadOrder?.value === "string" ? threadOrder.value : UNSET}
            onValueChange={(value) => {
              if (value === null) return;
              update((doc) =>
                withPolicyEntry(
                  doc,
                  { scope: "client", key: "sidebarThreadSortOrder" },
                  value === UNSET ? undefined : { value, locked: threadOrder?.locked ?? false },
                ),
              );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Thread order`}>
              <SelectValue>{(value: string) => threadOrderLabels[value] ?? value}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {Object.entries(threadOrderLabels).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}

function HiddenSurfacesSection(props: { document: ManagedPolicyDocument; update: Update }) {
  const gt = useGT();
  const messages = useMessages();
  const hidden = props.document.ui?.hidden ?? [];
  return (
    <SettingsSection
      title={gt`Hidden parts of the app`}
      description={gt`Hiding removes controls, shortcuts and command palette entries. Agents keep every capability.`}
    >
      {UiSurface.literals.map((surface) => (
        <SettingsRow
          key={surface}
          title={messages(SURFACE_LABELS[surface].title)}
          description={messages(SURFACE_LABELS[surface].detail)}
          control={
            <Switch
              aria-label={gt`Hide ${{ part: messages(SURFACE_LABELS[surface].title) }}`}
              checked={hidden.includes(surface)}
              onCheckedChange={(checked) =>
                props.update((doc) => {
                  const rest = (doc.ui?.hidden ?? []).filter((item) => item !== surface);
                  return withUi(doc, { hidden: checked ? [...rest, surface] : rest });
                })
              }
            />
          }
        />
      ))}
    </SettingsSection>
  );
}

function LimitsSection(props: { document: ManagedPolicyDocument; update: Update }) {
  const gt = useGT();
  const messages = useMessages();
  const limits = props.document.limits ?? {};
  const capability = (
    key: "telemetry" | "connect" | "webhookTasks",
    title: string,
    detail: string,
  ) => (
    <SettingsRow
      title={title}
      description={detail}
      control={
        <Switch
          aria-label={title}
          checked={limits[key] !== false}
          onCheckedChange={(checked) =>
            props.update((doc) => withLimits(doc, { [key]: checked ? undefined : false }))
          }
        />
      }
    />
  );
  return (
    <SettingsSection title={gt`Limits`}>
      <SettingsRow
        title={gt`Highest permission mode`}
        description={gt`No thread runs with more access than this.`}
        control={
          <Select
            value={limits.maxRuntimeMode ?? UNSET}
            onValueChange={(value) => {
              if (value === null) return;
              props.update((doc) =>
                withLimits(doc, {
                  maxRuntimeMode: value === UNSET ? undefined : (value as RuntimeMode),
                }),
              );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Highest permission mode`}>
              <SelectValue>
                {(value: string) =>
                  value === UNSET
                    ? gt`No limit`
                    : messages(runtimeModeConfig[value as RuntimeMode].label)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={UNSET}>{gt`No limit`}</SelectItem>
              {runtimeModeOptions.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {messages(runtimeModeConfig[mode].label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {capability("telemetry", gt`Product analytics`, gt`Off stops usage data and relay tracing.`)}
      {capability("connect", gt`T3 Connect`, gt`Off turns T3 Connect off and unlinks machines.`)}
      {capability(
        "webhookTasks",
        gt`Webhook tasks`,
        gt`Off stops scheduled tasks and workflows from taking webhooks.`,
      )}
    </SettingsSection>
  );
}

const PROVIDER_DRIVERS = Object.keys(PROVIDER_DISPLAY_NAMES).map((driver) =>
  ProviderDriverKind.make(driver),
);

function ProviderPinsSection(props: { document: ManagedPolicyDocument; update: Update }) {
  const gt = useGT();
  const instances: Readonly<Record<string, ManagedProviderInstance>> =
    props.document.limits?.providers?.instances ?? {};
  const setInstance = (driver: string, instance: ManagedProviderInstance | undefined) =>
    props.update((doc) => withProviderInstance(doc, driver, instance));
  const unpinned = PROVIDER_DRIVERS.filter((driver) => instances[driver] === undefined);
  return (
    <SettingsSection
      title={gt`Provider pins`}
      description={gt`Environment variables and launch arguments every instance of a provider gets, such as an AI gateway or Braintrust tracing. Every user can read them: keep keys out.`}
      headerAction={
        unpinned.length > 0 ? (
          <Select
            value={null}
            onValueChange={(driver) => {
              if (driver) setInstance(driver, { locked: true });
            }}
          >
            <SelectTrigger size="xs" aria-label={gt`Pin a provider`}>
              <PlusIcon />
              <T>Pin a provider</T>
            </SelectTrigger>
            <SelectPopup>
              {unpinned.map((driver) => (
                <SelectItem key={driver} value={driver}>
                  {PROVIDER_DISPLAY_NAMES[driver] ?? driver}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null
      }
    >
      {Object.keys(instances).length === 0 ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          <T>No provider is pinned.</T>
        </p>
      ) : null}
      {Object.entries(instances).map(([driver, instance]) => (
        <ProviderPinRow
          key={driver}
          driver={driver}
          instance={instance}
          onChange={(next) => setInstance(driver, next)}
        />
      ))}
    </SettingsSection>
  );
}

function ProviderPinRow(props: {
  driver: string;
  instance: ManagedProviderInstance;
  onChange: (instance: ManagedProviderInstance | undefined) => void;
}) {
  const gt = useGT();
  const { driver, instance, onChange } = props;
  const name = PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(driver)] ?? driver;
  const environment = instance.environment ?? [];
  const setEnvironment = (next: ReadonlyArray<{ name: string; value: string }>) => {
    const { environment: _old, ...rest } = instance;
    onChange(next.length === 0 ? rest : { ...rest, environment: next });
  };
  return (
    <SettingsRow
      title={name}
      description={
        instance.locked
          ? gt`Locked: users can't change these fields.`
          : gt`Defaults: fill only what users left empty.`
      }
      control={
        <div className="flex items-center gap-2">
          <Switch
            aria-label={gt`Lock ${{ provider: name }}`}
            checked={instance.locked}
            onCheckedChange={(locked) => onChange({ ...instance, locked: Boolean(locked) })}
          />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Unpin ${{ provider: name }}`}
            onClick={() => onChange(undefined)}
          >
            <Trash2Icon />
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2 pb-3">
        {environment.map((variable, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- rows only append or remove, and a name being typed must keep its input
          <div key={index} className="flex items-center gap-2">
            <Input
              size="sm"
              aria-label={gt`Variable name`}
              placeholder="NAME"
              value={variable.name}
              onChange={(event) =>
                setEnvironment(
                  environment.map((item, at) =>
                    at === index ? { ...item, name: event.target.value } : item,
                  ),
                )
              }
            />
            <Input
              size="sm"
              aria-label={gt`Variable value`}
              placeholder={gt`Value`}
              value={variable.value}
              onChange={(event) =>
                setEnvironment(
                  environment.map((item, at) =>
                    at === index ? { ...item, value: event.target.value } : item,
                  ),
                )
              }
            />
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Remove ${{ variable: variable.name }}`}
              onClick={() => setEnvironment(environment.filter((_, at) => at !== index))}
            >
              <Trash2Icon />
            </Button>
          </div>
        ))}
        <div>
          <Button
            size="xs"
            variant="outline"
            onClick={() => setEnvironment([...environment, { name: "", value: "" }])}
          >
            <PlusIcon />
            <T>Add variable</T>
          </Button>
        </div>
        <Textarea
          size="sm"
          aria-label={gt`Launch arguments for ${{ provider: name }}`}
          placeholder={gt`Launch arguments`}
          value={instance.launchArgs ?? ""}
          onChange={(event) => {
            const { launchArgs: _old, ...rest } = instance;
            const launchArgs = event.target.value;
            onChange(launchArgs.trim() === "" ? rest : { ...rest, launchArgs });
          }}
        />
      </div>
    </SettingsRow>
  );
}

function SecretsSection(props: { secrets: ReadonlyArray<RemoteSecretMeta> }) {
  const gt = useGT();
  const { busy, saveSecret, deleteSecret } = useCompanyPolicy();
  const [kind, setKind] = useState<SecretInput["kind"]>("encrypted");
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [provider, setProvider] = useState("1password");
  const [reference, setReference] = useState("");
  const kindLabels: Readonly<Record<SecretInput["kind"], string>> = {
    encrypted: gt`Stored encrypted`,
    reference: gt`1Password reference`,
  };
  const submit = async () => {
    const trimmed = name.trim();
    const saved = await saveSecret(
      kind === "encrypted"
        ? { kind, name: trimmed, value }
        : { kind, name: trimmed, provider, reference },
    );
    if (saved) {
      setName("");
      setValue("");
      setReference("");
    }
  };
  return (
    <SettingsSection
      title={gt`Secrets`}
      description={gt`Write-only: a saved value is never shown again. Saving a name that exists replaces it.`}
    >
      {props.secrets.map((secret) => (
        <SettingsRow
          key={secret.id}
          title={<span className="font-mono">{secret.name}</span>}
          description={
            secret.kind === "reference" && secret.providerRef
              ? `${secret.providerRef.provider}: ${secret.providerRef.reference}`
              : gt`Stored encrypted, updated by ${{ actor: secret.updatedBy }}`
          }
          control={
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={busy}
              aria-label={gt`Remove ${{ secret: secret.name }}`}
              onClick={() => void deleteSecret(secret.name)}
            >
              <Trash2Icon />
            </Button>
          }
        />
      ))}
      <div className="grid gap-2 px-3 py-3 sm:grid-cols-2 sm:px-4">
        <Input
          size="sm"
          aria-label={gt`Secret name`}
          placeholder={gt`Name`}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Select
          value={kind}
          onValueChange={(next) => {
            if (next === "encrypted" || next === "reference") setKind(next);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`How the secret is stored`}>
            <SelectValue>{(next: SecretInput["kind"]) => kindLabels[next]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="encrypted">{kindLabels.encrypted}</SelectItem>
            <SelectItem value="reference">{kindLabels.reference}</SelectItem>
          </SelectPopup>
        </Select>
        {kind === "encrypted" ? (
          <Input
            size="sm"
            type="password"
            aria-label={gt`Secret value`}
            placeholder={gt`Value`}
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        ) : (
          <>
            <Input
              size="sm"
              aria-label={gt`Secret provider`}
              placeholder="1password"
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
            />
            <Input
              size="sm"
              aria-label={gt`Secret reference`}
              placeholder="op://Vault/Item/credential"
              value={reference}
              onChange={(event) => setReference(event.target.value)}
            />
          </>
        )}
        <div className="flex justify-end sm:col-span-2">
          <Button size="sm" disabled={busy || name.trim() === ""} onClick={() => void submit()}>
            <T>Save secret</T>
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}

function HistorySection(props: { entries: ReadonlyArray<RemoteAuditRow> }) {
  const gt = useGT();
  return (
    <SettingsSection title={gt`History`}>
      {props.entries.length === 0 ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          <T>Nothing has changed yet.</T>
        </p>
      ) : (
        props.entries.map((entry) => (
          <SettingsRow
            key={entry.id}
            title={entry.summary}
            description={
              <T>
                <Var>{entry.actor}</Var>, <Var>{new Date(entry.createdAt).toLocaleString()}</Var>
              </T>
            }
          />
        ))
      )}
    </SettingsSection>
  );
}
