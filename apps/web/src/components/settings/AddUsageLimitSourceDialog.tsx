import { useUiTranslation } from "~/hooks/useUiTranslation";
import {
  isSecretReference,
  ProviderInstanceId,
  type EnvironmentId,
  type HttpUsageLimitSourceFormat,
  type SecretReference,
  type UnifiedSettings,
  type UsageLimitSourceConfig,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { useId, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  ownHttpQuotaBinding,
  readHttpQuotaAccountBindings,
  resolveHttpQuotaBindingAccounts,
  serializeHttpQuotaAccountBindings,
} from "@t3tools/shared/usageLimits";
import { RefreshCwIcon, XIcon } from "lucide-react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { deriveProviderInstanceEntries } from "../../providerInstances";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Badge } from "../ui/badge";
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
import {
  Menu,
  MenuCheckboxItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
  SelectButton,
} from "../ui/select";
import {
  DEFAULT_MEITUAN_OIDC_URL,
  DEFAULT_OPENAI_COSTS_URL,
  DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  parseMonthlyBudgetInput,
  sourceIdFromUrl,
} from "./AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const NO_PROVIDER_INSTANCE = "__none__";
/** Mirrors the server's SECRET_REDACTED marker for saved secrets sent to older clients. */
const REDACTED_SECRET_MARKER = "••••••";

/** Send the management key once to server secret storage; settings retain only a redaction marker. */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  kind = "cliproxy",
  editing,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: "cliproxy" | "http";
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly editing?: {
    readonly id: UsageLimitSourceId;
    readonly source: UsageLimitSourceConfig;
  };
}) {
  const t = useUiTranslation();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const providerInstances = useEnvironmentSettings(
    environmentId,
    (settings) => settings?.providerInstances,
  );
  const meituanIntegrationEnabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings?.meituanIntegrationEnabled === true,
  );
  const showMeituanQuotaOption =
    meituanIntegrationEnabled || editing?.source.format === "meituanOidc";
  const effectiveKind = editing?.source.kind ?? kind;
  const http = effectiveKind === "http";
  const [format, setFormat] = useState<HttpUsageLimitSourceFormat>(
    editing?.source.format ?? "quota",
  );
  const [label, setLabel] = useState(editing?.source.label ?? "");
  const [url, setUrl] = useState(editing?.source.url ?? "");
  const [budgetText, setBudgetText] = useState(
    editing?.source.monthlyBudgetUsd !== undefined
      ? String(editing.source.monthlyBudgetUsd)
      : DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  );
  const [providerInstanceId, setProviderInstanceId] = useState<string>(
    editing?.source.providerInstanceId ?? NO_PROVIDER_INSTANCE,
  );
  const [accountBindings, setAccountBindings] = useState<Record<string, ProviderInstanceId[]>>(() =>
    readHttpQuotaAccountBindings(editing?.source),
  );
  const quotaAccounts =
    config?.usageLimitSources?.find((source) => source.id === editing?.id)?.quotaAccounts ?? [];
  const secretSources = useSecretSources(environmentId);
  const savedManagementKey = editing?.source.managementKey;
  const savedKeyIsReference =
    savedManagementKey !== undefined && isSecretReference(savedManagementKey);
  const savedKeyIsRedacted =
    typeof savedManagementKey === "string" && savedManagementKey === REDACTED_SECRET_MARKER;
  const savedKey = savedManagementKey !== undefined && (savedKeyIsReference || savedKeyIsRedacted);
  const initialKeyDraft: string | SecretReference = savedKeyIsReference ? savedManagementKey : "";
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(initialKeyDraft);
  const [keyValid, setKeyValid] = useState(true);
  const draftKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  // An untouched saved key keeps its reference or redaction marker, so saving never persists bullets.
  const managementKey: string | SecretReference =
    draftKey === "" && savedKey ? (savedManagementKey ?? "") : draftKey;
  const trimmedUrl = url.trim();
  const endpoint = URL.parse(trimmedUrl);
  const openAiCosts = http && format === "openaiCosts";
  const meituanOidc = http && format === "meituanOidc";
  const parsedBudget = parseMonthlyBudgetInput(budgetText);
  const httpEndpointValid =
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password;
  const canSave =
    keyValid &&
    (meituanOidc
      ? true
      : openAiCosts
        ? httpEndpointValid && managementKey !== "" && parsedBudget !== null
        : http
          ? httpEndpointValid
          : trimmedUrl.length > 0 && managementKey !== "");

  const instanceLabels = new Map(
    deriveProviderInstanceEntries(config?.providers ?? []).map((entry) => [
      String(entry.instanceId),
      entry.displayName,
    ]),
  );
  for (const [id, instance] of Object.entries(providerInstances ?? {})) {
    instanceLabels.set(id, instance.displayName?.trim() || instanceLabels.get(id) || id);
  }
  const instanceOptions = [...instanceLabels].map(([id, label]) => ({ id, label }));
  const canBind =
    http &&
    (format === "quota" || format === "meituanOidc") &&
    (editing !== undefined || meituanOidc) &&
    config?.environment.capabilities.httpQuotaAccountBindings === true;
  const bindingAccounts = resolveHttpQuotaBindingAccounts({
    quotaAccounts,
    bindings: accountBindings,
    savedSource: editing?.source,
    meituanOidc,
  });

  const setSourceDefault = (accountId: string) => {
    setAccountBindings((current) => {
      const next = { ...current };
      delete next[accountId];
      return next;
    });
  };
  const toggleProvider = (accountId: string, instanceId: ProviderInstanceId, checked: boolean) => {
    setAccountBindings((current) => {
      const existing = ownHttpQuotaBinding(current, accountId) ?? [];
      const next = checked
        ? existing.includes(instanceId)
          ? existing
          : [...existing, instanceId]
        : existing.filter((id) => id !== instanceId);
      return { ...current, [accountId]: next };
    });
  };

  const reset = () => {
    setFormat(editing?.source.format ?? "quota");
    setLabel(editing?.source.label ?? "");
    setUrl(editing?.source.url ?? "");
    setBudgetText(
      editing?.source.monthlyBudgetUsd !== undefined
        ? String(editing.source.monthlyBudgetUsd)
        : DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
    );
    setProviderInstanceId(editing?.source.providerInstanceId ?? NO_PROVIDER_INSTANCE);
    setAccountBindings(readHttpQuotaAccountBindings(editing?.source));
    setKeyDraft(initialKeyDraft);
    setKeyValid(true);
  };

  const handleFormatChange = (next: HttpUsageLimitSourceFormat) => {
    setFormat(next);
    if (next === "openaiCosts") {
      if (!url.trim() || url.trim() === DEFAULT_MEITUAN_OIDC_URL) setUrl(DEFAULT_OPENAI_COSTS_URL);
      if (!budgetText.trim()) setBudgetText(DEFAULT_OPENAI_MONTHLY_BUDGET_USD);
    } else if (next === "meituanOidc") {
      if (!url.trim() || url.trim() === DEFAULT_OPENAI_COSTS_URL) setUrl(DEFAULT_MEITUAN_OIDC_URL);
    } else if (url.trim() === DEFAULT_OPENAI_COSTS_URL || url.trim() === DEFAULT_MEITUAN_OIDC_URL) {
      setUrl("");
    }
  };

  const save = () => {
    if (!canSave) return;
    const effectiveUrl = meituanOidc ? trimmedUrl || DEFAULT_MEITUAN_OIDC_URL : trimmedUrl;
    const id = editing?.id ?? sourceIdFromUrl(effectiveUrl, sources, effectiveKind);
    const nextConfig: UsageLimitSourceConfig = {
      kind: effectiveKind,
      ...(http && (format === "openaiCosts" || format === "meituanOidc") ? { format } : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
      url: effectiveUrl,
      managementKey: meituanOidc ? "" : managementKey,
      ...(http && format === "quota" && editing?.source.cookieDomains?.length
        ? { cookieDomains: editing.source.cookieDomains }
        : {}),
      ...(http &&
      (format === "quota" || format === "meituanOidc") &&
      (editing !== undefined || meituanOidc)
        ? serializeHttpQuotaAccountBindings(accountBindings)
        : {}),
      ...(openAiCosts && parsedBudget !== null ? { monthlyBudgetUsd: parsedBudget } : {}),
      ...(openAiCosts && providerInstanceId !== NO_PROVIDER_INSTANCE
        ? { providerInstanceId: ProviderInstanceId.make(providerInstanceId) }
        : {}),
      enabled: editing?.source.enabled ?? true,
    };
    updateSettings({
      usageLimitSources: {
        [id]: nextConfig,
      },
    });
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {editing
              ? http
                ? t("Edit HTTP quota source")
                : t("Edit CLIProxyAPI hub")
              : http
                ? t("Add an HTTP quota source")
                : t("Add a CLIProxyAPI hub")}
          </DialogTitle>
          <DialogDescription>
            {http
              ? t("Read quotas from an endpoint on {environment}.", {
                  environment: environmentLabel,
                })
              : t(
                  "Show the quota of every Codex, Claude, and Grok account the hub pools, next to the providers on {environment}. The key stays on that server.",
                  { environment: environmentLabel },
                )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {http ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-format">{t("Source type")}</Label>
                <Select
                  value={format}
                  modal={false}
                  onValueChange={(value) => {
                    if (
                      value === "quota" ||
                      value === "openaiCosts" ||
                      (showMeituanQuotaOption && value === "meituanOidc")
                    ) {
                      handleFormatChange(value);
                    }
                  }}
                >
                  <SelectTrigger id="usage-source-format" aria-label={t("Source type")}>
                    <SelectValue>
                      {format === "openaiCosts"
                        ? t("OpenAI Costs (Codex API)")
                        : format === "meituanOidc"
                          ? t("Meituan personal quota")
                          : t("HTTP quota endpoint")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="quota">{t("HTTP quota endpoint")}</SelectItem>
                    <SelectItem value="openaiCosts">{t("OpenAI Costs (Codex API)")}</SelectItem>
                    {showMeituanQuotaOption ? (
                      <SelectItem value="meituanOidc">{t("Meituan personal quota")}</SelectItem>
                    ) : null}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            {meituanOidc ? (
              <p className="text-xs text-muted-foreground">
                {t(
                  "Reads CatPaw Console and FRIDAY personal quotas locally via Meituan OIDC with automatic renewal. No browser cookies or proxy endpoint needed.",
                )}
              </p>
            ) : (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="usage-source-url">
                    {http ? t("Endpoint URL") : t("Hub URL")}
                  </Label>
                  <Input
                    id="usage-source-url"
                    placeholder={
                      openAiCosts
                        ? DEFAULT_OPENAI_COSTS_URL
                        : http
                          ? "http://127.0.0.1:8082/v1/usage"
                          : "https://hub.example.ts.net:8318"
                    }
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    autoFocus
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="usage-source-key">
                    {openAiCosts
                      ? t("Admin API key")
                      : http
                        ? t("Bearer token (optional)")
                        : t("Management key")}
                  </Label>
                  <SecretSourceInput
                    id="usage-source-key"
                    aria-label={
                      openAiCosts
                        ? t("Admin API key")
                        : http
                          ? t("Bearer token (optional)")
                          : t("Management key")
                    }
                    placeholder={openAiCosts ? "sk-admin-..." : undefined}
                    configured={savedKey && keyDraft === ""}
                    value={keyDraft}
                    sources={secretSources}
                    environmentId={environmentId}
                    onChange={(event) => setKeyDraft(event.target.value)}
                    onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                    onValidityChange={setKeyValid}
                  />
                </div>
              </>
            )}
            {openAiCosts ? (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="usage-source-budget">{t("Monthly budget (USD)")}</Label>
                  <Input
                    id="usage-source-budget"
                    type="number"
                    min="0"
                    step="any"
                    placeholder={DEFAULT_OPENAI_MONTHLY_BUDGET_USD}
                    value={budgetText}
                    onChange={(event) => setBudgetText(event.target.value)}
                  />
                </div>
                {instanceOptions.length > 0 ? (
                  <div className="grid gap-1.5">
                    <Label htmlFor="usage-source-instance">
                      {t("Provider instance (optional)")}
                    </Label>
                    <Select
                      value={providerInstanceId}
                      modal={false}
                      onValueChange={(value) => {
                        setProviderInstanceId(value ?? NO_PROVIDER_INSTANCE);
                      }}
                    >
                      <SelectTrigger
                        id="usage-source-instance"
                        aria-label={t("Provider instance (optional)")}
                      >
                        <SelectValue>
                          {providerInstanceId === NO_PROVIDER_INSTANCE
                            ? t("None")
                            : (instanceOptions.find((item) => item.id === providerInstanceId)
                                ?.label ?? providerInstanceId)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value={NO_PROVIDER_INSTANCE}>{t("None")}</SelectItem>
                        {instanceOptions.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </>
            ) : null}
            {canBind ? (
              <div className="grid gap-3">
                <div className="flex items-center justify-between">
                  <Label>{t("Account bindings")}</Label>
                  {editing ? (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title={t("Refresh")}
                      aria-label={t("Refresh")}
                      onClick={() =>
                        void refreshUsageLimits(environmentId, () =>
                          refreshProviders({ environmentId, input: { limitsOnly: true } }),
                        )
                      }
                    >
                      <RefreshCwIcon className="size-4" />
                    </Button>
                  ) : null}
                </div>
                {bindingAccounts.map((account) => {
                  const accountId = account.id;
                  const accountLabel = account.label;
                  const binding = ownHttpQuotaBinding(accountBindings, accountId);
                  const defaultLabels = account.defaultProviderInstanceIds.map(
                    (id) => instanceLabels.get(id) ?? String(id),
                  );
                  const displayLabel =
                    binding === undefined
                      ? defaultLabels.length > 0
                        ? `${t("Source default")} · ${defaultLabels.join(", ")}`
                        : t("Source default")
                      : binding.length === 0
                        ? t("None")
                        : binding.map((id) => instanceLabels.get(id) ?? String(id)).join(", ");
                  const accountInstanceOptions = [
                    ...instanceOptions,
                    ...(binding ?? [])
                      .filter((id) => !instanceLabels.has(id))
                      .map((id) => ({ id: String(id), label: String(id) })),
                  ];
                  return (
                    <div className="grid gap-1.5" key={accountId}>
                      <Label htmlFor={`${formId}-${accountId}`}>{accountLabel}</Label>
                      <Menu modal={false}>
                        <MenuTrigger
                          render={
                            <SelectButton
                              id={`${formId}-${accountId}`}
                              aria-label={t("Provider for {account}", { account: accountLabel })}
                            />
                          }
                        >
                          {displayLabel}
                        </MenuTrigger>
                        <MenuPopup align="start" className="w-(--anchor-width)">
                          <MenuCheckboxItem
                            checked={binding === undefined}
                            onCheckedChange={() => setSourceDefault(accountId)}
                          >
                            {t("Source default")}
                          </MenuCheckboxItem>
                          <MenuCheckboxItem
                            checked={binding !== undefined && binding.length === 0}
                            onCheckedChange={() =>
                              setAccountBindings((current) => ({ ...current, [accountId]: [] }))
                            }
                          >
                            {t("None")}
                          </MenuCheckboxItem>
                          {accountInstanceOptions.length > 0 ? (
                            <>
                              <MenuSeparator />
                              {accountInstanceOptions.map((item) => {
                                const instanceId = ProviderInstanceId.make(item.id);
                                return (
                                  <MenuCheckboxItem
                                    key={item.id}
                                    checked={binding?.includes(instanceId) === true}
                                    closeOnClick={false}
                                    onCheckedChange={(checked) =>
                                      toggleProvider(accountId, instanceId, checked)
                                    }
                                  >
                                    <MenuItemLabel>{item.label}</MenuItemLabel>
                                  </MenuCheckboxItem>
                                );
                              })}
                            </>
                          ) : null}
                        </MenuPopup>
                      </Menu>
                      {binding && binding.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {binding.map((instanceId) => {
                            const providerLabel =
                              instanceLabels.get(instanceId) ?? String(instanceId);
                            return (
                              <Badge
                                key={instanceId}
                                variant="outline"
                                size="control"
                                render={<button type="button" />}
                                aria-label={t("Remove {name}", {
                                  name: `${providerLabel} · ${accountLabel}`,
                                })}
                                onClick={() => toggleProvider(accountId, instanceId, false)}
                              >
                                <span className="max-w-44 truncate">{providerLabel}</span>
                                <XIcon className="size-3" aria-hidden />
                              </Badge>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">{t("Label (optional)")}</Label>
              <Input
                id="usage-source-label"
                dir="auto"
                placeholder={
                  openAiCosts
                    ? t("Codex API")
                    : meituanOidc
                      ? t("Meituan personal quota")
                      : t("Defaults to the hub's host name")
                }
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            {t("Cancel")}
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {editing ? t("Save") : http ? t("Add source") : t("Add hub")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
