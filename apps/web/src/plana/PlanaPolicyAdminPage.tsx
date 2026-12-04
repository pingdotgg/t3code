import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  PLANA_DEFAULT_CLIENT_SETTINGS,
  PLANA_DEFAULT_HIDDEN_SURFACES,
  type ClientSettingsPatch,
  type RuntimeMode,
  type UiShell,
  type UiSurface,
} from "@t3tools/contracts";
import {
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  LockIcon,
  LockOpenIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../components/ui/select";
import { Separator } from "../components/ui/separator";
import { Switch } from "../components/ui/switch";
import { useCustomThemes } from "../hooks/useCustomThemes";
import { globalManagedPolicyAtom } from "../state/server";
import {
  ALL_UI_SURFACES,
  MANAGED_CLIENT_SETTING_FIELDS,
  RUNTIME_MODE_OPTIONS,
  controlPlaneTargetKey,
  copyTextToClipboard,
  createInitialPolicyDraft,
  deleteControlPlaneSecret,
  draftToPolicyDocument,
  fetchControlPlaneState,
  isAllowedControlPlaneApiUrl,
  policyThemeFromCustomTheme,
  publishControlPlaneState,
  resolvePreviewRows,
  saveControlPlaneSecret,
  validatePolicyDraft,
  type PolicyAdminDraft,
  type PolicyAdminScope,
  type PolicyAdminTab,
  type RemoteAuditRow,
  type RemoteSecretMeta,
} from "./planaPolicyAdmin.logic";

/* oxlint-disable t3code/no-untranslated-copy -- Plana organization admin console */
// Theme ids cannot contain "_", so this never collides with one.
const NO_THEME = "__none";

export function PlanaPolicyAdminPage(): ReactNode {
  const activePolicy = useAtomValue(globalManagedPolicyAtom);

  const [scope, setScope] = useState<PolicyAdminScope>("org");
  const [tab, setTab] = useState<PolicyAdminTab>("ui");

  // Optional live connection to `infra/plana/` Cloudflare Worker API.
  const [apiUrl, setApiUrl] = useState("");
  const [orgId, setOrgId] = useState("acme");
  const [adminToken, setAdminToken] = useState("");
  const [previewUserId, setPreviewUserId] = useState("anna@acme.se");

  const [draft, setDraft] = useState<PolicyAdminDraft>(() =>
    createInitialPolicyDraft(activePolicy),
  );
  const customThemes = useCustomThemes();
  const libraryTheme = customThemes.find((theme) => theme.id === draft.theme?.value.id);
  const [userOverrides, setUserOverrides] = useState<ClientSettingsPatch>({});
  const [secrets, setSecrets] = useState<ReadonlyArray<RemoteSecretMeta>>([]);
  const [auditEntries, setAuditEntries] = useState<ReadonlyArray<RemoteAuditRow>>([]);

  // Write-only secret form state
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretKind, setNewSecretKind] = useState<"encrypted" | "reference">("encrypted");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [newSecretProvider, setNewSecretProvider] = useState("1password");
  const [newSecretRef, setNewSecretRef] = useState("");

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [loadedTargetKey, setLoadedTargetKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const loadSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const trimmedApiUrl = apiUrl.trim().replace(/\/+$/, "");
  const isApiUrlValid = trimmedApiUrl.length === 0 || isAllowedControlPlaneApiUrl(trimmedApiUrl);
  const isRemoteConfigured =
    isAllowedControlPlaneApiUrl(trimmedApiUrl) && adminToken.trim().length > 0;
  const validationError = !isApiUrlValid
    ? "Policy Worker URL must use https:// before sending tokens or secrets."
    : validatePolicyDraft(draft);
  const previewRows = resolvePreviewRows({ draft, userOverrides });
  const policyDocument = draftToPolicyDocument(draft);

  const conn = {
    apiUrl: trimmedApiUrl,
    orgId,
    adminToken,
    userId: previewUserId,
  };
  const currentTargetKey = controlPlaneTargetKey(conn, scope);
  const isTargetLoaded = loadedTargetKey === currentTargetKey;

  const clearSecretForm = () => {
    setNewSecretName("");
    setNewSecretKind("encrypted");
    setNewSecretValue("");
    setNewSecretProvider("1password");
    setNewSecretRef("");
  };

  const changeScope = (nextScope: PolicyAdminScope) => {
    if (nextScope !== scope) clearSecretForm();
    setScope(nextScope);
  };

  const changeApiUrl = (nextApiUrl: string) => {
    if (nextApiUrl !== apiUrl) clearSecretForm();
    setApiUrl(nextApiUrl);
  };

  const changeOrgId = (nextOrgId: string) => {
    if (nextOrgId !== orgId) clearSecretForm();
    setOrgId(nextOrgId);
  };

  const changePreviewUserId = (nextUserId: string) => {
    if (nextUserId !== previewUserId) clearSecretForm();
    setPreviewUserId(nextUserId);
  };

  const loadFromControlPlane = async (options?: { readonly preserveStatusMessage?: boolean }) => {
    if (!isRemoteConfigured) {
      setStatusMessage(
        !isApiUrlValid
          ? "Policy Worker URL must use https:// before connecting."
          : "Enter an https:// Policy API URL and Admin Token to connect live.",
      );
      return;
    }
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    setBusy(true);
    if (!options?.preserveStatusMessage) setStatusMessage(null);
    const result = await fetchControlPlaneState(conn, scope);
    if (loadSeqRef.current !== seq) return;
    setBusy(false);
    if (!result.ok) {
      setLoadedTargetKey(null);
      setStatusMessage(`Could not load control plane state: ${result.error}`);
      return;
    }
    setDraft(result.draft);
    setUserOverrides(result.userOverrides);
    setSecrets(result.secrets);
    setAuditEntries(result.auditEntries);
    setLoadedTargetKey(result.targetKey);
    if (!options?.preserveStatusMessage) {
      setStatusMessage(
        result.policyExists
          ? `Loaded live state for org "${orgId}".`
          : `No policy exists yet for org "${orgId}". Ready to create one.`,
      );
    }
  };

  const publishToControlPlane = async () => {
    if (scope === "defaults") {
      setStatusMessage("Plana Defaults is read-only. Switch to Org or User scope to publish.");
      return;
    }
    if (validationError) {
      setStatusMessage(validationError);
      return;
    }
    if (!isRemoteConfigured) {
      setStatusMessage(
        "Offline preview mode: copy policy.json or connect an https:// Policy API URL.",
      );
      return;
    }
    if (!isTargetLoaded) {
      setStatusMessage(
        `Load live state for org "${orgId}" and user "${previewUserId}" before publishing so another target's draft is not overwritten.`,
      );
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    const result = await publishControlPlaneState({
      conn,
      scope,
      policyDocument,
      expectedEtag: draft.baseEtag,
      userOverrides,
    });
    if (!result.ok) {
      setBusy(false);
      setStatusMessage(`Publish failed: ${result.error}`);
      return;
    }
    setStatusMessage(result.message);
    await loadFromControlPlane({ preserveStatusMessage: true });
  };

  const saveSecret = async () => {
    const name = newSecretName.trim();
    if (!name) return;
    if (!isRemoteConfigured) {
      setStatusMessage("Connect the Policy API URL + Admin Token to store encrypted secrets.");
      return;
    }
    if (!isTargetLoaded) {
      setStatusMessage(
        `Reload live state for org "${orgId}" (${scope} scope) before modifying secrets.`,
      );
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    const result = await saveControlPlaneSecret({
      conn,
      scope,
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
    await loadFromControlPlane({ preserveStatusMessage: true });
  };

  const deleteSecret = async (name: string) => {
    if (!isRemoteConfigured) return;
    if (!isTargetLoaded) {
      setStatusMessage(
        `Reload live state for org "${orgId}" (${scope} scope) before deleting secrets.`,
      );
      return;
    }
    setBusy(true);
    const result = await deleteControlPlaneSecret({ conn, scope, name });
    if (!result.ok) {
      setBusy(false);
      setStatusMessage(`Could not remove secret: ${result.error}`);
      return;
    }
    setStatusMessage(`Removed secret "${name}".`);
    await loadFromControlPlane({ preserveStatusMessage: true });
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

  const updateOrgClientSetting = (key: string, value: unknown, locked: boolean) => {
    setDraft((prev) => ({
      ...prev,
      clientSettings: {
        ...prev.clientSettings,
        [key]: { value, locked },
      },
    }));
  };

  const clearOrgClientSetting = (key: string) => {
    setDraft((prev) => {
      const next = { ...prev.clientSettings };
      delete next[key];
      return { ...prev, clientSettings: next };
    });
  };

  return (
    <SettingsPageContainer>
      <div className="flex flex-col gap-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <ShieldCheckIcon className="size-4 text-muted-foreground" />
              <h1 className="text-lg font-semibold text-foreground">
                Organization Policy &amp; Settings
              </h1>
              <Badge size="sm" variant={isRemoteConfigured ? "info" : "secondary"}>
                {isRemoteConfigured ? "Control plane" : "Local preview"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              Manage Plana UI surfaces, client defaults/locks, server limits, and encrypted org/user
              secrets from one schema-validated console.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button onClick={() => void copyPolicyJson()} size="sm" type="button" variant="outline">
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copied ? "Copied policy.json" : "Copy policy.json"}
            </Button>
            <Button
              disabled={busy || validationError !== undefined || scope === "defaults"}
              onClick={() => void publishToControlPlane()}
              size="sm"
              type="button"
            >
              {isRemoteConfigured ? "Save & Push Live" : "Validate Draft"}
            </Button>
          </div>
        </header>

        {/* Control-plane connection bar (optional — works offline too) */}
        <section className="grid gap-2.5 rounded-lg border border-border bg-card p-3 sm:grid-cols-4">
          <div className="flex flex-col gap-1 sm:col-span-2">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="plana-api-url">
              Policy Worker URL (infra/plana)
            </label>
            <Input
              id="plana-api-url"
              onChange={(event) => changeApiUrl(event.target.value)}
              placeholder="https://plana-policy-api.workers.dev"
              value={apiUrl}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="plana-org-id">
              Org ID
            </label>
            <Input
              id="plana-org-id"
              onChange={(event) => changeOrgId(event.target.value)}
              placeholder="acme"
              value={orgId}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="plana-token">
              Admin Token
            </label>
            <div className="flex gap-1.5">
              <Input
                id="plana-token"
                onChange={(event) => setAdminToken(event.target.value)}
                placeholder="Bearer token"
                type="password"
                value={adminToken}
              />
              <Button
                aria-label="Load from control plane"
                disabled={busy}
                onClick={() => void loadFromControlPlane()}
                size="icon"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        </section>

        {/* Scope switcher breadcrumb */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Policy scope"
          >
            <Button
              onClick={() => changeScope("defaults")}
              size="sm"
              type="button"
              variant={scope === "defaults" ? "secondary" : "ghost"}
            >
              Plana Defaults
            </Button>
            <span className="text-xs text-muted-foreground">→</span>
            <Button
              onClick={() => changeScope("org")}
              size="sm"
              type="button"
              variant={scope === "org" ? "secondary" : "ghost"}
            >
              Org: {draft.organization || orgId}
            </Button>
            <span className="text-xs text-muted-foreground">→</span>
            <Button
              onClick={() => changeScope("user")}
              size="sm"
              type="button"
              variant={scope === "user" ? "secondary" : "ghost"}
            >
              User: {previewUserId}
            </Button>
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              aria-label="Preview user ID"
              onChange={(event) => changePreviewUserId(event.target.value)}
              placeholder="anna@acme.se"
              value={previewUserId}
            />
          </div>
        </div>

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

        {statusMessage ? (
          <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
            {statusMessage}
          </p>
        ) : null}

        <div className="grid gap-5 lg:grid-cols-3">
          {/* Left 2 columns: editor */}
          <div className="flex flex-col gap-4 lg:col-span-2">
            {tab === "ui" ? (
              <>
                {scope !== "user" ? (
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
                          disabled={scope === "defaults"}
                          onValueChange={(value) => {
                            if (value === "plana" || value === "default") {
                              setDraft((prev) => ({ ...prev, shell: value as UiShell }));
                            }
                          }}
                          value={scope === "defaults" ? "plana" : draft.shell}
                        >
                          <SelectTrigger aria-label="App shell">
                            <span>
                              {(scope === "defaults" ? "plana" : draft.shell) === "plana"
                                ? "Plana"
                                : "Default T3 Code"}
                            </span>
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
                        disabled={scope === "defaults"}
                        onChange={(event) =>
                          setDraft((prev) => ({ ...prev, organization: event.target.value }))
                        }
                        placeholder="Organization name"
                        value={draft.organization}
                      />
                      <Input
                        aria-label="Support URL"
                        disabled={scope === "defaults"}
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
                      {ALL_UI_SURFACES.map((surface) => {
                        const hidden =
                          scope === "defaults"
                            ? PLANA_DEFAULT_HIDDEN_SURFACES.includes(surface.id)
                            : draft.hidden.includes(surface.id);
                        return (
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
                              checked={hidden}
                              disabled={scope === "defaults"}
                              onCheckedChange={() => toggleSurfaceHidden(surface.id)}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ) : null}

                {scope === "org" ? (
                  <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h2 className="text-sm font-medium text-foreground">Theme</h2>
                        <p className="text-xs text-muted-foreground">
                          Build or import the theme in Settings → Appearance, then pick it here.
                          Publishing copies its colors into the policy.
                        </p>
                      </div>
                      <div className="w-44 shrink-0">
                        <Select
                          onValueChange={(value) => {
                            const picked = customThemes.find((theme) => theme.id === value);
                            setDraft((prev) => ({
                              ...prev,
                              theme: picked
                                ? policyThemeFromCustomTheme(picked, prev.theme?.locked ?? false)
                                : undefined,
                            }));
                          }}
                          value={draft.theme?.value.id ?? NO_THEME}
                        >
                          <SelectTrigger aria-label="Organization theme">
                            <span>{draft.theme?.value.name ?? "None"}</span>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value={NO_THEME}>None</SelectItem>
                            {draft.theme &&
                            !customThemes.some((theme) => theme.id === draft.theme?.value.id) ? (
                              <SelectItem value={draft.theme.value.id}>
                                {draft.theme.value.name}
                              </SelectItem>
                            ) : null}
                            {customThemes.map((theme) => (
                              <SelectItem key={theme.id} value={theme.id}>
                                {theme.label}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    </div>
                    {draft.theme ? (
                      <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2">
                        <div className="flex flex-col">
                          <span className="text-sm text-foreground">Lock theme</span>
                          <span className="text-xs text-muted-foreground">
                            Off: applied once as a default. On: users cannot pick another theme.
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          {libraryTheme ? (
                            <Button
                              onClick={() =>
                                setDraft((prev) => ({
                                  ...prev,
                                  theme: policyThemeFromCustomTheme(
                                    libraryTheme,
                                    prev.theme?.locked ?? false,
                                  ),
                                }))
                              }
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              Use latest colors
                            </Button>
                          ) : null}
                          <Switch
                            checked={draft.theme.locked}
                            onCheckedChange={(checked) =>
                              setDraft((prev) =>
                                prev.theme
                                  ? { ...prev, theme: { ...prev.theme, locked: Boolean(checked) } }
                                  : prev,
                              )
                            }
                          />
                        </div>
                      </div>
                    ) : null}
                  </section>
                ) : null}

                <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                  <div>
                    <h2 className="text-sm font-medium text-foreground">
                      {scope === "user"
                        ? `User overrides (${previewUserId})`
                        : "Managed Client Settings"}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      {scope === "user"
                        ? "Stored for this user. Clients do not apply user overrides yet; only the org policy reaches devices."
                        : "Set org defaults (unlocked) or enforce locked values on Web and Desktop. Mobile enforces tool call visibility only."}
                    </p>
                  </div>

                  {MANAGED_CLIENT_SETTING_FIELDS.map((field) => {
                    const orgEntry = draft.clientSettings[field.key];
                    const userValue = (userOverrides as Record<string, unknown>)[field.key];
                    const defaultValue =
                      (PLANA_DEFAULT_CLIENT_SETTINGS as Record<string, unknown>)[field.key] ??
                      (DEFAULT_CLIENT_SETTINGS as Record<string, unknown>)[field.key];
                    const currentValue =
                      scope === "defaults"
                        ? defaultValue
                        : scope === "user"
                          ? (userValue ?? orgEntry?.value ?? defaultValue)
                          : (orgEntry?.value ?? defaultValue);
                    const isLockedByOrg = orgEntry?.locked === true;

                    return (
                      <div
                        className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2.5"
                        key={field.key}
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-foreground">
                              {field.label}
                            </span>
                            {orgEntry ? (
                              <Badge size="sm" variant={orgEntry.locked ? "warning" : "info"}>
                                {orgEntry.locked ? "Locked by org" : "Org default"}
                              </Badge>
                            ) : (
                              <Badge size="sm" variant="secondary">
                                Inherited
                              </Badge>
                            )}
                          </div>
                          <span className="text-xs text-muted-foreground">{field.description}</span>
                        </div>

                        <div className="flex items-center gap-2">
                          {field.control === "boolean" ? (
                            <Switch
                              checked={Boolean(currentValue)}
                              disabled={scope === "defaults" || (scope === "user" && isLockedByOrg)}
                              onCheckedChange={(checked) => {
                                if (scope === "user") {
                                  setUserOverrides((prev) => ({
                                    ...prev,
                                    [field.key]: Boolean(checked),
                                  }));
                                } else {
                                  updateOrgClientSetting(
                                    field.key,
                                    Boolean(checked),
                                    orgEntry?.locked ?? false,
                                  );
                                }
                              }}
                            />
                          ) : (
                            <Select
                              disabled={scope === "defaults" || (scope === "user" && isLockedByOrg)}
                              onValueChange={(value) => {
                                if (!value) return;
                                if (scope === "user") {
                                  setUserOverrides((prev) => ({ ...prev, [field.key]: value }));
                                } else {
                                  updateOrgClientSetting(
                                    field.key,
                                    value,
                                    orgEntry?.locked ?? false,
                                  );
                                }
                              }}
                              value={String(currentValue)}
                            >
                              <SelectTrigger aria-label={field.label}>
                                <span>
                                  {field.options?.find((opt) => opt.value === String(currentValue))
                                    ?.label ?? "Inherit"}
                                </span>
                              </SelectTrigger>
                              <SelectPopup>
                                {field.options?.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectPopup>
                            </Select>
                          )}

                          {scope === "org" && orgEntry ? (
                            <>
                              <Button
                                onClick={() =>
                                  updateOrgClientSetting(
                                    field.key,
                                    orgEntry.value,
                                    !orgEntry.locked,
                                  )
                                }
                                size="xs"
                                type="button"
                                variant={orgEntry.locked ? "secondary" : "outline"}
                              >
                                {orgEntry.locked ? (
                                  <LockIcon className="size-3" />
                                ) : (
                                  <LockOpenIcon className="size-3" />
                                )}
                                {orgEntry.locked ? "Locked" : "Default"}
                              </Button>
                              <Button
                                aria-label={`Reset ${field.label}`}
                                onClick={() => clearOrgClientSetting(field.key)}
                                size="icon-xs"
                                type="button"
                                variant="ghost"
                              >
                                <RotateCcwIcon className="size-3" />
                              </Button>
                            </>
                          ) : null}

                          {scope === "user" && userValue !== undefined ? (
                            <Button
                              aria-label={`Reset ${field.label}`}
                              onClick={() =>
                                setUserOverrides((prev) => {
                                  const next = { ...prev } as Record<string, unknown>;
                                  delete next[field.key];
                                  return next as ClientSettingsPatch;
                                })
                              }
                              size="icon-xs"
                              type="button"
                              variant="ghost"
                            >
                              <RotateCcwIcon className="size-3" />
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </section>
              </>
            ) : null}

            {tab === "limits" ? (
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
                    disabled={scope === "defaults"}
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
                      disabled={scope === "defaults"}
                      onCheckedChange={(checked) =>
                        setDraft((prev) => ({ ...prev, [key]: Boolean(checked) }))
                      }
                    />
                  </div>
                ))}
              </section>
            ) : null}

            {tab === "secrets" ? (
              <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-medium text-foreground">
                      {scope === "user"
                        ? `User Secrets (${previewUserId})`
                        : `Organization Secrets (${orgId})`}
                    </h2>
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

                {isRemoteConfigured && !isTargetLoaded ? (
                  <p className="text-xs text-muted-foreground">
                    Target or scope changed. Click refresh above to load secrets for{" "}
                    {scope === "user" ? previewUserId : orgId}.
                  </p>
                ) : secrets.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {isRemoteConfigured
                      ? "No secrets stored in this scope yet."
                      : "Connect the Policy Worker URL above to list and rotate encrypted secrets."}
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
                    {isRemoteConfigured
                      ? "No audit events recorded for this organization yet."
                      : "Connect the Policy Worker URL above to inspect org audit history."}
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
              <span className="truncate text-xs text-muted-foreground">{previewUserId}</span>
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
