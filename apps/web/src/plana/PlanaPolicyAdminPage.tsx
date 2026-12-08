import { useAuth, useClerk, useOrganizationList } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  PLANA_DEFAULT_CLIENT_SETTINGS,
  type ManagedPolicySetting,
  type RuntimeMode,
  type UiShell,
  type UiSurface,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  LockIcon,
  LockOpenIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { hasCloudPublicConfig, resolveRelayClerkTokenOptions } from "../cloud/publicConfig";
import { useT3ConnectAuthPrompt } from "../components/clerk/useT3ConnectAuthPrompt";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../components/ui/select";
import { Separator } from "../components/ui/separator";
import { Spinner } from "../components/ui/spinner";
import { Switch } from "../components/ui/switch";
import { globalManagedPolicyAtom } from "../state/server";
import {
  ALL_UI_SURFACES,
  MANAGED_CLIENT_SETTING_ROWS,
  MANAGED_SERVER_SETTING_ROWS,
  RUNTIME_MODE_OPTIONS,
  copyTextToClipboard,
  createInitialPolicyDraft,
  deleteControlPlaneSecret,
  draftToPolicyDocument,
  fetchControlPlaneState,
  publishControlPlaneState,
  resolvePolicyApiUrl,
  resolvePreviewRows,
  saveControlPlaneSecret,
  validatePolicyDraft,
  withDraftSetting,
  withSettingHidden,
  type ControlPlaneConnection,
  type ManagedSettingRow,
  type PolicyAdminDraft,
  type PolicyAdminTab,
  type RemoteAuditRow,
  type RemoteSecretMeta,
} from "./planaPolicyAdmin.logic";

// Clerk's built-in admin role; the policy service requires it in the token.
const CLERK_ORG_ADMIN_ROLE = "org:admin";

interface AdminOrganization {
  readonly id: string;
  readonly name: string;
}

function AdminNotice(props: { readonly children: ReactNode }): ReactNode {
  return (
    <SettingsPageContainer>
      <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        {props.children}
      </div>
    </SettingsPageContainer>
  );
}

export function PlanaPolicyAdminPage(): ReactNode {
  const apiUrl = resolvePolicyApiUrl();
  if (apiUrl === null || !hasCloudPublicConfig()) {
    return (
      <AdminNotice>
        <T>Organization admin is not set up in this build.</T>
      </AdminNotice>
    );
  }
  return <ClerkPolicyAdminPage apiUrl={apiUrl} />;
}

/** Finds the organizations the signed-in user administers; the console manages one of them. */
function ClerkPolicyAdminPage(props: { readonly apiUrl: string }): ReactNode {
  const clerk = useClerk();
  const { isLoaded, isSignedIn, orgId: activeOrgId } = useAuth();
  const { userMemberships } = useOrganizationList({
    userMemberships: { infinite: true, pageSize: 100 },
  });
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const [pickedOrgId, setPickedOrgId] = useState<string | null>(null);
  const { hasNextPage, isFetching, isLoading, fetchNext } = userMemberships;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages through Clerk's membership list until every organization is loaded
  useEffect(() => {
    if (hasNextPage && !isFetching) fetchNext?.();
  }, [hasNextPage, isFetching, fetchNext]);

  if (!isLoaded || (isSignedIn && (isLoading || hasNextPage))) {
    return (
      <AdminNotice>
        <Spinner />
      </AdminNotice>
    );
  }
  if (!isSignedIn) {
    return (
      <AdminNotice>
        <T>Sign in to manage your organization.</T>
        <Button onClick={openAuthPrompt} size="sm" type="button">
          <T>Sign in</T>
        </Button>
      </AdminNotice>
    );
  }
  const organizations: ReadonlyArray<AdminOrganization> = (userMemberships.data ?? [])
    .filter((membership) => membership.role === CLERK_ORG_ADMIN_ROLE)
    .map((membership) => ({ id: membership.organization.id, name: membership.organization.name }));
  const organization =
    organizations.find((org) => org.id === pickedOrgId) ??
    organizations.find((org) => org.id === activeOrgId) ??
    organizations[0];
  if (organization === undefined) {
    return (
      <AdminNotice>
        <T>
          Only organization admins can manage an organization's policy. Ask an admin of your
          organization to give you the admin role.
        </T>
      </AdminNotice>
    );
  }

  const getBearerToken = async () => {
    if (!clerk.session) return null;
    // Clerk JS ignores `organizationId` for template tokens, so the token carries the active one.
    if (clerk.organization?.id !== organization.id) {
      await clerk.setActive({ organization: organization.id });
    }
    return (await clerk.session?.getToken(resolveRelayClerkTokenOptions())) ?? null;
  };
  return (
    <PolicyAdminConsole
      conn={{ apiUrl: props.apiUrl, orgId: organization.id, getBearerToken }}
      key={organization.id}
      onPickOrganization={setPickedOrgId}
      organization={organization}
      organizations={organizations}
    />
  );
}

/* oxlint-disable t3code/no-untranslated-copy -- Plana organization admin console */

function ManagedSettingRowView(props: {
  readonly row: ManagedSettingRow;
  readonly entry: ManagedPolicySetting | undefined;
  readonly currentValue: unknown;
  readonly onChange: (value: unknown) => void;
  /** Sets or clears the org rule. */
  readonly onOrgChange: (entry: ManagedPolicySetting | undefined) => void;
  /** For rows with a Settings row to hide. */
  readonly hidden: boolean;
  readonly onHiddenChange: ((hidden: boolean) => void) | undefined;
}): ReactNode {
  const { row, entry, currentValue } = props;
  const control = row.control;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2.5">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground">{row.label}</span>
          {entry ? (
            <Badge size="sm" variant={entry.locked ? "warning" : "info"}>
              {entry.locked ? "Locked by org" : "Org default"}
            </Badge>
          ) : (
            <Badge size="sm" variant="secondary">
              Inherited
            </Badge>
          )}
          {props.hidden ? (
            <Badge size="sm" variant="warning">
              Hidden from users
            </Badge>
          ) : null}
        </div>
        <span className="text-xs text-muted-foreground">{row.description}</span>
      </div>

      <div className="flex items-center gap-2">
        {control._tag === "switch" ? (
          <Switch
            checked={Boolean(currentValue)}
            onCheckedChange={(checked) => props.onChange(Boolean(checked))}
          />
        ) : (
          <Select
            onValueChange={(value) => {
              if (value) props.onChange(value);
            }}
            value={String(currentValue)}
          >
            <SelectTrigger aria-label={row.label}>
              <span>
                {control.options.find((option) => option.value === String(currentValue))?.label ??
                  "Inherit"}
              </span>
            </SelectTrigger>
            <SelectPopup>
              {control.options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}

        {entry ? (
          <>
            <Button
              onClick={() => props.onOrgChange({ value: entry.value, locked: !entry.locked })}
              size="xs"
              type="button"
              variant={entry.locked ? "secondary" : "outline"}
            >
              {entry.locked ? <LockIcon className="size-3" /> : <LockOpenIcon className="size-3" />}
              {entry.locked ? "Locked" : "Default"}
            </Button>
            <Button
              aria-label={`Reset ${row.label}`}
              onClick={() => props.onOrgChange(undefined)}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <RotateCcwIcon className="size-3" />
            </Button>
          </>
        ) : null}

        {props.onHiddenChange ? (
          <Button
            aria-label={`${props.hidden ? "Show" : "Hide"} ${row.label}`}
            onClick={() => props.onHiddenChange?.(!props.hidden)}
            size="xs"
            type="button"
            variant={props.hidden ? "secondary" : "outline"}
          >
            {props.hidden ? <EyeOffIcon className="size-3" /> : <EyeIcon className="size-3" />}
            {props.hidden ? "Hidden" : "Shown"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function PolicyAdminConsole(props: {
  readonly conn: ControlPlaneConnection;
  readonly organization: AdminOrganization;
  readonly organizations: ReadonlyArray<AdminOrganization>;
  readonly onPickOrganization: (orgId: string) => void;
}): ReactNode {
  const { conn, organization } = props;
  const activePolicy = useAtomValue(globalManagedPolicyAtom);
  const gt = useGT();

  const [tab, setTab] = useState<PolicyAdminTab>("ui");
  const [draft, setDraft] = useState<PolicyAdminDraft>(() =>
    createInitialPolicyDraft(activePolicy),
  );
  const [secrets, setSecrets] = useState<ReadonlyArray<RemoteSecretMeta>>([]);
  const [auditEntries, setAuditEntries] = useState<ReadonlyArray<RemoteAuditRow>>([]);

  // Write-only secret form state
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretKind, setNewSecretKind] = useState<"encrypted" | "reference">("encrypted");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [newSecretProvider, setNewSecretProvider] = useState("1password");
  const [newSecretRef, setNewSecretRef] = useState("");

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(true);
  const [copied, setCopied] = useState(false);
  const loadSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const validationError = validatePolicyDraft(draft);
  const previewRows = resolvePreviewRows(draft);
  const policyDocument = draftToPolicyDocument(draft);

  const clearSecretForm = () => {
    setNewSecretName("");
    setNewSecretKind("encrypted");
    setNewSecretValue("");
    setNewSecretProvider("1password");
    setNewSecretRef("");
  };

  const fetchState = async (options?: { readonly preserveStatusMessage?: boolean }) => {
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    const result = await fetchControlPlaneState(conn);
    if (loadSeqRef.current !== seq) return;
    setBusy(false);
    if (!result.ok) {
      setStatusMessage(`Could not load the organization policy: ${result.error}`);
      return;
    }
    setDraft(result.draft);
    setSecrets(result.secrets);
    setAuditEntries(result.auditEntries);
    setLoaded(true);
    if (!options?.preserveStatusMessage && !result.policyExists) {
      setStatusMessage(`${organization.name} has no policy yet. Save to create one.`);
    }
  };

  const load = async (options?: { readonly preserveStatusMessage?: boolean }) => {
    setBusy(true);
    if (!options?.preserveStatusMessage) setStatusMessage(null);
    await fetchState(options);
  };

  const loadOnOpen = useEffectEvent(() => void fetchState());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the organization's policy from the policy service when the console opens
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- State changes only after the response arrives.
    loadOnOpen();
  }, []);

  const publish = async () => {
    if (validationError) {
      setStatusMessage(validationError);
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    const result = await publishControlPlaneState({
      conn,
      policyDocument,
      expectedEtag: draft.baseEtag,
    });
    if (!result.ok) {
      setBusy(false);
      setStatusMessage(`Save failed: ${result.error}`);
      return;
    }
    setStatusMessage(`Saved the policy for ${organization.name}.`);
    await load({ preserveStatusMessage: true });
  };

  const saveSecret = async () => {
    const name = newSecretName.trim();
    if (!name) return;
    setBusy(true);
    setStatusMessage(null);
    const result = await saveControlPlaneSecret({
      conn,
      name,
      kind: newSecretKind,
      value: newSecretValue,
      provider: newSecretProvider,
      reference: newSecretRef,
    });
    if (!result.ok) {
      setBusy(false);
      setStatusMessage(`Secret save failed: ${result.error}`);
      return;
    }
    clearSecretForm();
    setStatusMessage(`Stored ${newSecretKind} secret "${name}".`);
    await load({ preserveStatusMessage: true });
  };

  const deleteSecret = async (name: string) => {
    setBusy(true);
    const result = await deleteControlPlaneSecret({ conn, name });
    if (!result.ok) {
      setBusy(false);
      setStatusMessage(`Could not remove secret: ${result.error}`);
      return;
    }
    setStatusMessage(`Removed secret "${name}".`);
    await load({ preserveStatusMessage: true });
  };

  const copyPolicyJson = async () => {
    const ok = await copyTextToClipboard(`${JSON.stringify(policyDocument, null, 2)}\n`);
    if (!ok) {
      setStatusMessage("Clipboard write failed. Copy the policy after granting clipboard access.");
      return;
    }
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  const toggleSurfaceHidden = (surface: UiSurface) => {
    setDraft((prev) => ({
      ...prev,
      hidden: prev.hidden.includes(surface)
        ? prev.hidden.filter((item) => item !== surface)
        : [...prev.hidden, surface],
    }));
  };

  const updateOrgSetting = (row: ManagedSettingRow, entry: ManagedPolicySetting | undefined) => {
    setDraft((prev) => withDraftSetting(prev, row, entry));
  };

  const hiddenProps = (row: ManagedSettingRow) => ({
    hidden: draft.hiddenSettings.includes(row.key),
    onHiddenChange:
      row.rowId !== null
        ? (hidden: boolean) => setDraft((prev) => withSettingHidden(prev, row.key, hidden))
        : undefined,
  });

  const organizationPicker =
    props.organizations.length > 1 ? (
      <Select
        disabled={busy}
        onValueChange={(value) => {
          if (value) props.onPickOrganization(value);
        }}
        value={organization.id}
      >
        <SelectTrigger aria-label={gt`Organization`} className="w-auto min-w-40">
          <span>{organization.name}</span>
        </SelectTrigger>
        <SelectPopup>
          {props.organizations.map((org) => (
            <SelectItem key={org.id} value={org.id}>
              {org.name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : (
      <Badge size="sm" variant="secondary">
        {organization.name}
      </Badge>
    );

  const header = (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheckIcon className="size-4 text-muted-foreground" />
          <h1 className="text-lg font-semibold text-foreground">
            Organization Policy &amp; Settings
          </h1>
          {organizationPicker}
        </div>
        <p className="text-xs text-muted-foreground">
          Manage Plana UI surfaces, client defaults/locks, server limits, and encrypted secrets for
          your organization.
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button
          aria-label={gt`Reload from the policy service`}
          disabled={busy}
          onClick={() => void load()}
          size="icon-sm"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon className="size-3.5" />
        </Button>
        <Button
          disabled={!loaded}
          onClick={() => void copyPolicyJson()}
          size="sm"
          type="button"
          variant="outline"
        >
          {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
          {copied ? "Copied policy.json" : "Copy policy.json"}
        </Button>
        <Button
          disabled={busy || !loaded || validationError !== undefined}
          onClick={() => void publish()}
          size="sm"
          type="button"
        >
          Save &amp; Push Live
        </Button>
      </div>
    </header>
  );

  const status =
    (statusMessage ?? (loaded ? validationError : undefined)) ? (
      <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
        {statusMessage ?? validationError}
      </p>
    ) : null;

  if (!loaded) {
    return (
      <SettingsPageContainer>
        <div className="flex flex-col gap-5">
          {header}
          {busy ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner />
              <T>
                Loading the policy for <Var>{organization.name}</Var>…
              </T>
            </div>
          ) : (
            status
          )}
        </div>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer>
      <div className="flex flex-col gap-5">
        {header}

        {/* Section tabs */}
        <div className="flex flex-wrap gap-1 border-b border-border pb-2" role="tablist">
          {(
            [
              ["ui", "UI & Client Settings"],
              ["limits", "Server & Limits"],
              ["secrets", "Secrets (Encrypted)"],
              ["audit", "Audit Log"],
            ] as const
          ).map(([id, label]) => (
            <Button
              aria-selected={tab === id}
              key={id}
              onClick={() => setTab(id)}
              role="tab"
              size="sm"
              type="button"
              variant={tab === id ? "secondary" : "ghost"}
            >
              {label}
            </Button>
          ))}
        </div>

        {status}

        <div className="grid gap-5 lg:grid-cols-3">
          {/* Left 2 columns: editor */}
          <div className="flex flex-col gap-4 lg:col-span-2">
            {tab === "ui" ? (
              <>
                <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <h2 className="text-sm font-medium text-foreground">
                        Organization &amp; Shell
                      </h2>
                      <p className="text-xs text-muted-foreground">
                        Controls the shell and hidden developer surfaces for this organization.
                      </p>
                    </div>
                    <div className="w-44 shrink-0">
                      <Select
                        onValueChange={(value) => {
                          if (value === "plana" || value === "default") {
                            setDraft((prev) => ({ ...prev, shell: value as UiShell }));
                          }
                        }}
                        value={draft.shell}
                      >
                        <SelectTrigger aria-label="App shell">
                          <span>{draft.shell === "plana" ? "Plana" : "Default T3 Code"}</span>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="plana">Plana</SelectItem>
                          <SelectItem value="default">Default T3 Code</SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>

                  <div className="grid gap-2 sm:grid-cols-2">
                    <Input
                      aria-label="Organization name"
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, organization: event.target.value }))
                      }
                      placeholder="Organization name"
                      value={draft.organization}
                    />
                    <Input
                      aria-label="Support URL"
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, supportUrl: event.target.value }))
                      }
                      placeholder="Support URL (optional)"
                      value={draft.supportUrl}
                    />
                  </div>

                  <Separator />

                  <div className="flex flex-col gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      Hidden UI surfaces (removes controls, palette items, and shortcuts)
                    </span>
                    {ALL_UI_SURFACES.map((surface) => (
                      <div
                        className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2"
                        key={surface.id}
                      >
                        <div className="flex flex-col">
                          <span className="text-sm text-foreground">{surface.label}</span>
                          <span className="font-mono text-xs text-muted-foreground">
                            ui.hidden: {surface.id}
                          </span>
                        </div>
                        <Switch
                          checked={draft.hidden.includes(surface.id)}
                          onCheckedChange={() => toggleSurfaceHidden(surface.id)}
                        />
                      </div>
                    ))}
                  </div>
                </section>

                <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                  <div>
                    <h2 className="text-sm font-medium text-foreground">Managed Client Settings</h2>
                    <p className="text-xs text-muted-foreground">
                      Set org defaults (unlocked) or enforce locked values on Web and Desktop.
                    </p>
                  </div>

                  {MANAGED_CLIENT_SETTING_ROWS.map((row) => {
                    const orgEntry = draft.clientSettings[row.key];
                    const defaultValue =
                      (PLANA_DEFAULT_CLIENT_SETTINGS as Record<string, unknown>)[row.key] ??
                      (DEFAULT_CLIENT_SETTINGS as Record<string, unknown>)[row.key];
                    return (
                      <ManagedSettingRowView
                        currentValue={orgEntry?.value ?? defaultValue}
                        entry={orgEntry}
                        key={row.key}
                        onChange={(value) =>
                          updateOrgSetting(row, { value, locked: orgEntry?.locked === true })
                        }
                        onOrgChange={(entry) => updateOrgSetting(row, entry)}
                        row={row}
                        {...hiddenProps(row)}
                      />
                    );
                  })}
                </section>
              </>
            ) : null}

            {tab === "limits" ? (
              <>
                <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                  <div>
                    <h2 className="text-sm font-medium text-foreground">Managed Server Settings</h2>
                    <p className="text-xs text-muted-foreground">
                      Applied by each user's environment. Locked values refuse changes there.
                    </p>
                  </div>

                  {MANAGED_SERVER_SETTING_ROWS.map((row) => {
                    const orgEntry = draft.settings[row.key];
                    const defaultValue = (DEFAULT_SERVER_SETTINGS as Record<string, unknown>)[
                      row.key
                    ];
                    return (
                      <ManagedSettingRowView
                        currentValue={orgEntry?.value ?? defaultValue}
                        entry={orgEntry}
                        key={row.key}
                        onChange={(value) =>
                          updateOrgSetting(row, { value, locked: orgEntry?.locked === true })
                        }
                        onOrgChange={(entry) => updateOrgSetting(row, entry)}
                        row={row}
                        {...hiddenProps(row)}
                      />
                    );
                  })}
                </section>
                <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                  <h2 className="text-sm font-medium text-foreground">Server-Enforced Limits</h2>
                  <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2.5">
                    <div>
                      <div className="text-sm font-medium text-foreground">Max runtime mode</div>
                      <div className="text-xs text-muted-foreground">
                        Caps agent permission mode across every thread in this org.
                      </div>
                    </div>
                    <Select
                      onValueChange={(value) =>
                        setDraft((prev) => ({
                          ...prev,
                          maxRuntimeMode: (value ?? "") as RuntimeMode | "",
                        }))
                      }
                      value={draft.maxRuntimeMode}
                    >
                      <SelectTrigger aria-label="Max runtime mode">
                        <span>
                          {RUNTIME_MODE_OPTIONS.find((opt) => opt.value === draft.maxRuntimeMode)
                            ?.label ?? "No ceiling"}
                        </span>
                      </SelectTrigger>
                      <SelectPopup>
                        {RUNTIME_MODE_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value || "none"} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>

                  {(
                    [
                      [
                        "telemetryAllowed",
                        "Allow telemetry",
                        "Turning off disables product usage telemetry for managed hosts.",
                      ],
                      [
                        "connectAllowed",
                        "Allow T3 Connect",
                        "Turning off blocks T3 Connect relay tunnels for this org.",
                      ],
                      [
                        "webhookTasksAllowed",
                        "Allow webhook tasks",
                        "Controls whether scheduled tasks and workflows can expose webhooks.",
                      ],
                    ] as const
                  ).map(([key, label, desc]) => (
                    <div
                      className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2.5"
                      key={key}
                    >
                      <div>
                        <div className="text-sm font-medium text-foreground">{label}</div>
                        <div className="text-xs text-muted-foreground">{desc}</div>
                      </div>
                      <Switch
                        checked={draft[key]}
                        onCheckedChange={(checked) =>
                          setDraft((prev) => ({ ...prev, [key]: Boolean(checked) }))
                        }
                      />
                    </div>
                  ))}
                </section>
              </>
            ) : null}

            {tab === "secrets" ? (
              <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-medium text-foreground">Organization Secrets</h2>
                    <p className="text-xs text-muted-foreground">
                      Write-only AES-256-GCM encrypted rows in PlanetScale, or external 1Password
                      SecretReferences. Plaintext values are never returned to clients.
                    </p>
                  </div>
                  <KeyRoundIcon className="size-4 text-muted-foreground" />
                </div>

                <div className="grid gap-2 rounded-md border border-border/60 p-3 sm:grid-cols-2">
                  <Input
                    aria-label="Secret name"
                    onChange={(event) => setNewSecretName(event.target.value)}
                    placeholder="OPENAI_API_KEY"
                    value={newSecretName}
                  />
                  <Select
                    onValueChange={(value) => {
                      if (value === "encrypted" || value === "reference") setNewSecretKind(value);
                    }}
                    value={newSecretKind}
                  >
                    <SelectTrigger aria-label="Secret storage mode">
                      <span>
                        {newSecretKind === "encrypted"
                          ? "Encrypted in PlanetScale (AES-GCM)"
                          : "External SecretReference (1Password)"}
                      </span>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="encrypted">Encrypted in PlanetScale (AES-GCM)</SelectItem>
                      <SelectItem value="reference">
                        External SecretReference (1Password)
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                  {newSecretKind === "encrypted" ? (
                    <Input
                      aria-label="Secret value"
                      onChange={(event) => setNewSecretValue(event.target.value)}
                      placeholder="Write-only secret value"
                      type="password"
                      value={newSecretValue}
                    />
                  ) : (
                    <>
                      <Input
                        aria-label="Secret provider slug"
                        onChange={(event) => setNewSecretProvider(event.target.value)}
                        placeholder="1password"
                        value={newSecretProvider}
                      />
                      <Input
                        aria-label="Secret reference path"
                        onChange={(event) => setNewSecretRef(event.target.value)}
                        placeholder="op://Vault/Item/credential"
                        value={newSecretRef}
                      />
                    </>
                  )}
                  <div className="flex justify-end sm:col-span-2">
                    <Button
                      disabled={busy || !newSecretName.trim()}
                      onClick={() => void saveSecret()}
                      size="sm"
                      type="button"
                    >
                      Save / Rotate Secret
                    </Button>
                  </div>
                </div>

                {secrets.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No secrets stored for this organization yet.
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {secrets.map((secret) => (
                      <div
                        className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2"
                        key={secret.id}
                      >
                        <div className="flex flex-col">
                          <span className="font-mono text-xs font-medium text-foreground">
                            {secret.name}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {secret.kind === "reference" && secret.providerRef
                              ? `${secret.providerRef.provider}: ${secret.providerRef.reference}`
                              : `AES-256-GCM · updated by ${secret.updatedBy}`}
                          </span>
                        </div>
                        <Button
                          aria-label={`Delete ${secret.name}`}
                          disabled={busy}
                          onClick={() => void deleteSecret(secret.name)}
                          size="icon-xs"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ) : null}

            {tab === "audit" ? (
              <section className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
                <h2 className="text-sm font-medium text-foreground">
                  Config &amp; Secret Audit Log
                </h2>
                {auditEntries.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No audit events recorded for this organization yet.
                  </p>
                ) : (
                  auditEntries.map((entry) => (
                    <div
                      className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2 text-xs"
                      key={entry.id}
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="font-medium text-foreground">{entry.summary}</span>
                        <span className="text-muted-foreground">
                          {entry.scope} · {entry.actor}
                        </span>
                      </div>
                      <span className="font-mono text-muted-foreground">
                        {entry.createdAt.slice(0, 19).replace("T", " ")}
                      </span>
                    </div>
                  ))
                )}
              </section>
            ) : null}
          </div>

          {/* Right column: live Effective Preview ("View as user") */}
          <aside className="flex min-w-0 flex-col gap-3 self-start rounded-lg border border-border bg-card p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="shrink-0 text-sm font-medium text-foreground">Effective Preview</h2>
              <span className="truncate text-xs text-muted-foreground">What a new user gets</span>
            </div>
            <div className="flex flex-col gap-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 border-b border-border/50 pb-1.5">
                <span className="font-mono text-muted-foreground">ui.shell</span>
                <span className="font-medium text-foreground">{draft.shell}</span>
              </div>
              <div className="flex flex-col gap-0.5 border-b border-border/50 pb-1.5">
                <span className="font-mono text-muted-foreground">ui.hidden</span>
                <span className="break-words font-medium text-foreground">
                  {draft.hidden.length === 0 ? "none" : draft.hidden.join(", ")}
                </span>
              </div>
              {previewRows.map((row) => (
                <div
                  className="flex flex-col gap-1 border-b border-border/50 pb-1.5 last:border-b-0 last:pb-0"
                  key={row.key}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-muted-foreground">{row.key}</span>
                    <Badge size="sm" variant={row.locked ? "warning" : "secondary"}>
                      {row.origin}
                    </Badge>
                  </div>
                  <span className="font-medium text-foreground">{String(row.value)}</span>
                </div>
              ))}
            </div>
          </aside>
        </div>
      </div>
    </SettingsPageContainer>
  );
}
/* oxlint-enable t3code/no-untranslated-copy */
