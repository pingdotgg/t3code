import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  EnvironmentTheme,
  ProviderDriverKind,
  UiSurface,
  type ManagedPolicyDocument,
  type ManagedProviderInstance,
  type RuntimeMode,
} from "@t3tools/contracts";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var, msg } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { ReactNode } from "react";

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
import { Toggle } from "../components/ui/toggle";
import { useCustomThemes } from "../hooks/useCustomThemes";
import { useEnvironmentThemeDefinitions } from "../hooks/useEnvironmentTheme";
import { serializeThemeFile, type ThemeDefinition } from "../themePalette";
import { useCompanyPolicy } from "./CompanyPolicyEditing";
import {
  toggleAllowedDriver,
  withLimits,
  withProviderInstance,
  withPublishedTheme,
  withUi,
  type RemoteAuditRow,
} from "./companyPolicy.logic";

const decodeEnvironmentTheme = Schema.decodeUnknownOption(EnvironmentTheme);

function toPolicyEnvironmentTheme(theme: ThemeDefinition): EnvironmentTheme | null {
  try {
    const parsed = JSON.parse(serializeThemeFile(theme)) as Record<string, unknown>;
    const decoded = decodeEnvironmentTheme({ id: theme.id, ...parsed });
    return decoded._tag === "Some" ? decoded.value : null;
  } catch {
    return null;
  }
}

type Update = (change: (document: ManagedPolicyDocument) => ManagedPolicyDocument) => void;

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
  connect: {
    title: msg("T3 Connect"),
    detail: msg("Connect onboarding and account server management."),
  },
  t3Chat: {
    title: msg("T3 Chat"),
    detail: msg("The T3 Chat account link tab."),
  },
  mobileClients: {
    title: msg("Mobile clients"),
    detail: msg("The mobile clients tab in the account menu."),
  },
} satisfies Record<UiSurface, { readonly title: string; readonly detail: string }>;

const UNSET = "__unset";

/** Policy parts with no upstream Settings row: look, limits, provider pins, history. */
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
      <AllowedProvidersSection document={document} update={update} />
      <ProviderPinsSection document={document} update={update} />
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
              const supportUrl = event.target.value;
              update(({ supportUrl: _old, ...doc }) =>
                supportUrl === "" ? doc : { ...doc, supportUrl },
              );
            }}
            onBlur={(event) => {
              const supportUrl = event.target.value.trim();
              if (supportUrl === (document.supportUrl ?? "")) return;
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
  const customThemes = useCustomThemes();
  const publishableThemes = [...customThemes, ...environmentThemes].filter(
    (candidate, index, list) =>
      list.findIndex((other) => other.id === candidate.id) === index &&
      toPolicyEnvironmentTheme(candidate) !== null,
  );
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
              const logoUrl = event.target.value;
              update((doc) => withUi(doc, { logoUrl: logoUrl === "" ? undefined : logoUrl }));
            }}
            onBlur={(event) => {
              const logoUrl = event.target.value.trim();
              if (logoUrl === (ui.logoUrl ?? "")) return;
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
              const darkLogoUrl = event.target.value;
              update((doc) =>
                withUi(doc, { darkLogoUrl: darkLogoUrl === "" ? undefined : darkLogoUrl }),
              );
            }}
            onBlur={(event) => {
              const darkLogoUrl = event.target.value.trim();
              if (darkLogoUrl === (ui.darkLogoUrl ?? "")) return;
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
        description={
          theme?.locked
            ? gt`Locked: every client uses this theme.`
            : gt`The theme every client starts on. People can still pick their own.`
        }
        control={
          <div className="flex items-center gap-2">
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
            {currentThemeId !== null ? (
              <Toggle
                size="compact"
                variant="outline"
                aria-label={gt`Lock default theme`}
                pressed={theme?.locked === true}
                onPressedChange={(locked) =>
                  update((doc) =>
                    withPolicyEntry(
                      doc,
                      { scope: "server", key: "defaultTheme" },
                      { value: currentThemeId, locked },
                    ),
                  )
                }
              >
                {gt({ context: "policy rule" })`Locked`}
              </Toggle>
            ) : null}
          </div>
        }
      />
      {publishableThemes.length > 0 ? (
        <SettingsRow
          title={gt`Publish as company theme`}
          description={gt`Embed a theme from the Theme Editor into the company policy and lock it as the default.`}
          control={
            <Select
              value={null}
              onValueChange={(themeId) => {
                if (!themeId) return;
                const selected = publishableThemes.find((candidate) => candidate.id === themeId);
                if (selected === undefined) return;
                const encoded = toPolicyEnvironmentTheme(selected);
                if (encoded !== null) {
                  update((doc) => withPublishedTheme(doc, encoded));
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Publish as company theme`}>
                <SelectValue>{() => gt`Choose a theme…`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {publishableThemes.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    {candidate.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Thread order`}
        description={
          threadOrder?.locked
            ? gt`Locked: conversations in the sidebar always use this order.`
            : gt`How conversations are ordered in the sidebar. People can still pick their own.`
        }
        control={
          <div className="flex items-center gap-2">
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
            {typeof threadOrder?.value === "string" ? (
              <Toggle
                size="compact"
                variant="outline"
                aria-label={gt`Lock thread order`}
                pressed={threadOrder.locked === true}
                onPressedChange={(locked) =>
                  update((doc) =>
                    withPolicyEntry(
                      doc,
                      { scope: "client", key: "sidebarThreadSortOrder" },
                      { value: threadOrder.value, locked },
                    ),
                  )
                }
              >
                {gt({ context: "policy rule" })`Locked`}
              </Toggle>
            ) : null}
          </div>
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
                  const next = checked ? [...rest, surface] : rest;
                  return withUi(doc, { hidden: next.length === 0 ? undefined : next });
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

function AllowedProvidersSection(props: { document: ManagedPolicyDocument; update: Update }) {
  const gt = useGT();
  const allowedDrivers = props.document.limits?.providers?.allowedDrivers;
  const allDrivers = providerClients.definitions.map((definition) => definition.driverKind);
  return (
    <SettingsSection
      title={gt`Allowed providers`}
      description={gt`Only enabled providers can run in this organization. Turn off providers you do not route through your gateway.`}
    >
      {providerClients.definitions.map((definition) => {
        const allowed =
          allowedDrivers === undefined || allowedDrivers.includes(definition.driverKind);
        const isLastAllowed =
          allowed && allowedDrivers !== undefined && allowedDrivers.length === 1;
        return (
          <SettingsRow
            key={definition.driverKind}
            title={definition.label}
            control={
              <Switch
                aria-label={gt`Allow ${{ provider: definition.label }}`}
                checked={allowed}
                disabled={isLastAllowed}
                onCheckedChange={(checked) =>
                  props.update((doc) =>
                    toggleAllowedDriver(doc, definition.driverKind, checked, allDrivers),
                  )
                }
              />
            }
          />
        );
      })}
    </SettingsSection>
  );
}

function ProviderPinsSection(props: { document: ManagedPolicyDocument; update: Update }) {
  const gt = useGT();
  const instances: Readonly<Record<string, ManagedProviderInstance>> =
    props.document.limits?.providers?.instances ?? {};
  const setInstance = (driver: string, instance: ManagedProviderInstance | undefined) =>
    props.update((doc) => withProviderInstance(doc, driver, instance));
  const unpinned = providerClients.definitions.filter(
    (definition) => instances[definition.driverKind] === undefined,
  );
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
              {unpinned.map((definition) => (
                <SelectItem key={definition.driverKind} value={definition.driverKind}>
                  {definition.label}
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
  const client = providerClients.get(ProviderDriverKind.make(driver));
  const name = client?.label ?? driver;
  const environment = instance.environment ?? [];
  const setEnvironment = (next: NonNullable<ManagedProviderInstance["environment"]>) => {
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
        {/* Servers refuse a policy that pins a field the driver's settings lack. */}
        {client !== undefined && "launchArgs" in client.settingsSchema.fields ? (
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
        ) : null}
      </div>
    </SettingsRow>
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
