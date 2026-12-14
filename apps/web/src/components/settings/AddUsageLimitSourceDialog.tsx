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
import { RefreshCwIcon } from "lucide-react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { deriveProviderInstanceEntries } from "../../providerInstances";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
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
  DEFAULT_MEITUAN_OIDC_URL,
  DEFAULT_OPENAI_COSTS_URL,
  DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  parseCookieDomainsInput,
  parseMonthlyBudgetInput,
  sourceIdFromUrl,
} from "./AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const NO_PROVIDER_INSTANCE = "__none__";
const SOURCE_PROVIDER_INSTANCE = "__source__";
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
  const effectiveKind = editing?.source.kind ?? kind;
  const http = effectiveKind === "http";
  const [format, setFormat] = useState<HttpUsageLimitSourceFormat>(
    editing?.source.format ?? "quota",
  );
  const [label, setLabel] = useState(editing?.source.label ?? "");
  const [url, setUrl] = useState(editing?.source.url ?? "");
  const [cookieDomainsText, setCookieDomainsText] = useState(
    editing?.source.cookieDomains?.join(", ") ?? "",
  );
  const [budgetText, setBudgetText] = useState(
    editing?.source.monthlyBudgetUsd !== undefined
      ? String(editing.source.monthlyBudgetUsd)
      : DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  );
  const [providerInstanceId, setProviderInstanceId] = useState<string>(
    editing?.source.providerInstanceId ?? NO_PROVIDER_INSTANCE,
  );
  const [accountBindings, setAccountBindings] = useState<
    NonNullable<UsageLimitSourceConfig["accountBindings"]>
  >(editing?.source.accountBindings ?? {});
  const quotaAccounts =
    config?.usageLimitSources?.find((source) => source.id === editing?.id)?.quotaAccounts ?? [];
  const bindingAccountIds = [
    ...new Set([...quotaAccounts.map((account) => account.id), ...Object.keys(accountBindings)]),
  ];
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

  const reset = () => {
    setFormat(editing?.source.format ?? "quota");
    setLabel(editing?.source.label ?? "");
    setUrl(editing?.source.url ?? "");
    setCookieDomainsText(editing?.source.cookieDomains?.join(", ") ?? "");
    setBudgetText(
      editing?.source.monthlyBudgetUsd !== undefined
        ? String(editing.source.monthlyBudgetUsd)
        : DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
    );
    setProviderInstanceId(editing?.source.providerInstanceId ?? NO_PROVIDER_INSTANCE);
    setAccountBindings(editing?.source.accountBindings ?? {});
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
    const cookieDomains = parseCookieDomainsInput(cookieDomainsText);
    const nextConfig: UsageLimitSourceConfig = {
      kind: effectiveKind,
      ...(http && (format === "openaiCosts" || format === "meituanOidc") ? { format } : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
      url: effectiveUrl,
      managementKey: meituanOidc ? "" : managementKey,
      ...(http && format === "quota" && cookieDomains.length > 0 ? { cookieDomains } : {}),
      ...(http && (format === "quota" || format === "meituanOidc") ? { accountBindings } : {}),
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
                    if (value === "quota" || value === "openaiCosts" || value === "meituanOidc") {
                      handleFormatChange(value);
                    }
                  }}
                >
                  <SelectTrigger id="usage-source-format" aria-label={t("Source type")}>
                    <SelectValue>
                      {format === "openaiCosts"
                        ? t("OpenAI Costs (Codex API)")
                        : format === "meituanOidc"
                          ? t("Meituan OIDC (CatPaw & FRIDAY)")
                          : t("HTTP quota endpoint")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="quota">{t("HTTP quota endpoint")}</SelectItem>
                    <SelectItem value="openaiCosts">{t("OpenAI Costs (Codex API)")}</SelectItem>
                    <SelectItem value="meituanOidc">
                      {t("Meituan OIDC (CatPaw & FRIDAY)")}
                    </SelectItem>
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
            {http &&
            (format === "quota" || format === "meituanOidc") &&
            editing &&
            config?.environment.capabilities.httpQuotaAccountBindings === true ? (
              <div className="grid gap-3">
                <div className="flex items-center justify-between">
                  <Label>{t("Account bindings")}</Label>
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
                </div>
                {bindingAccountIds.map((accountId) => {
                  const account = quotaAccounts.find((item) => item.id === accountId);
                  const binding = Object.hasOwn(accountBindings, accountId)
                    ? accountBindings[accountId]
                    : undefined;
                  const value =
                    binding === undefined
                      ? SOURCE_PROVIDER_INSTANCE
                      : (binding ?? NO_PROVIDER_INSTANCE);
                  const sourceLabel = t("Source default");
                  return (
                    <div className="grid gap-1.5" key={accountId}>
                      <Label htmlFor={`${formId}-${accountId}`}>
                        {account?.label ?? accountId}
                      </Label>
                      <Select
                        value={value}
                        modal={false}
                        onValueChange={(next) => {
                          if (next === null) return;
                          if (next === SOURCE_PROVIDER_INSTANCE) {
                            const nextBindings = { ...accountBindings };
                            delete nextBindings[accountId];
                            setAccountBindings(nextBindings);
                          } else {
                            setAccountBindings({
                              ...accountBindings,
                              [accountId]:
                                next === NO_PROVIDER_INSTANCE
                                  ? null
                                  : ProviderInstanceId.make(next),
                            });
                          }
                        }}
                      >
                        <SelectTrigger
                          id={`${formId}-${accountId}`}
                          aria-label={t("Provider for {account}", {
                            account: account?.label ?? accountId,
                          })}
                        >
                          <SelectValue>
                            {value === SOURCE_PROVIDER_INSTANCE
                              ? sourceLabel
                              : value === NO_PROVIDER_INSTANCE
                                ? t("None")
                                : (instanceOptions.find((item) => item.id === value)?.label ??
                                  value)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value={SOURCE_PROVIDER_INSTANCE}>{sourceLabel}</SelectItem>
                          <SelectItem value={NO_PROVIDER_INSTANCE}>{t("None")}</SelectItem>
                          {instanceOptions.map((item) => (
                            <SelectItem key={item.id} value={item.id}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {http && format === "quota" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-cookie-domains">
                  {t("Browser cookie domains (optional)")}
                </Label>
                <Input
                  id="usage-source-cookie-domains"
                  placeholder={t("console.catpaw.sankuai.com, friday.sankuai.com")}
                  value={cookieDomainsText}
                  onChange={(event) => setCookieDomainsText(event.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  {t(
                    "Read matching cookies from T3's built-in browser on each request and pass them in X-Usage-Browser-Cookies.",
                  )}
                </p>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">{t("Label (optional)")}</Label>
              <Input
                id="usage-source-label"
                placeholder={
                  openAiCosts
                    ? t("Codex API")
                    : meituanOidc
                      ? t("Meituan OIDC")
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
