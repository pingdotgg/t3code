import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  type ApiGateway,
  apiGateways,
  createGatewayRefreshAtom,
  gatewayModelGroups,
  gatewayRefreshKey,
  gatewayStatus,
  gatewayTestPrompt,
  gatewayTestResult,
} from "@t3tools/client-runtime/api-gateways";
import {
  managedInstanceLocks,
  managedProviderEnableDenial,
  providerInstanceFailureText,
  withProviderEnabled,
} from "@t3tools/client-runtime/provider-instance-settings";
import { secretForUrl } from "@t3tools/client-runtime/secret-request";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { CodexSettings } from "@t3tools/contracts/settings";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, PlayIcon, PlusIcon, ServerIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { showAnchoredCopyErrorToast } from "../ui/anchoredCopyToast";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogPopup,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { MenuItem } from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { FieldProblem, RemoveSettingsItemDialog, SettingsItemRow } from "./SettingsItemRow";
import { SettingsSection, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const driver = ProviderDriverKind.make("codex");
const refreshAtom = createGatewayRefreshAtom(serverEnvironment.refreshProviders);
const decode = Schema.decodeUnknownOption(CodexSettings);

type GatewayEditorTarget = {
  readonly gateway: ApiGateway | null;
  readonly url: string;
  readonly modelIds: string;
};

function GatewayStatus({ gateway }: { readonly gateway: ApiGateway }) {
  const m = useMessages();
  const status = gateway.enabled ? gateway.provider?.status : "disabled";
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        aria-hidden
        className={`size-1.5 shrink-0 rounded-full ${
          status === "ready"
            ? "bg-success"
            : status === "error"
              ? "bg-destructive"
              : status === "warning"
                ? "bg-warning"
                : "bg-muted-foreground"
        }`}
      />
      {gatewayStatus(gateway, m)}
    </span>
  );
}

function CopyModelId({ modelId }: { readonly modelId: string }) {
  const gt = useGT();
  const m = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, m),
  });
  const label = isCopied ? gt`Copied` : gt`Copy model ID`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          ref={ref}
          size="icon-xs"
          variant="ghost-muted"
          aria-label={label}
          onClick={() => copyToClipboard(modelId)}
        />
      }
    >
      {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
    </SharedTooltipTrigger>
  );
}

export function ApiGatewaysSettings({
  environmentId,
  readOnly,
  canRefresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly canRefresh: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useEnvironmentSettings(environmentId);
  const policy = useManagedPolicy(environmentId);
  const lockedKeys = managedInstanceLocks(policy, driver)?.configKeys;
  const locked =
    readOnly ||
    managedProviderEnableDenial(policy, driver) !== undefined ||
    (policy !== undefined && isManagedSettingPath(policy, "providerInstances.")) ||
    ["setupMode", "gatewayUrl", "gatewayKey", "customModels"].some((field) =>
      lockedKeys?.has(field),
    );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const gateways = apiGateways(environmentId, settings, providers ?? []);
  const check = refreshAtom(gatewayRefreshKey(canRefresh ? gateways : []));
  const result = useAtomValue(check);
  const refresh = useAtomRefresh(check);
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const testApiGateway = useAtomCommand(serverEnvironment.testApiGateway, { reportFailure: false });
  const [testing, setTesting] = useState<{ instanceId: ProviderInstanceId; model: string } | null>(
    null,
  );
  const [editing, setEditing] = useState<GatewayEditorTarget | null>(null);
  const [removing, setRemoving] = useState<ApiGateway | null>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(20);
  const groups = gatewayModelGroups(gateways, query);
  const testModel = async (gateway: ApiGateway, model: string) => {
    if (locked || testing) return;
    const input = { instanceId: gateway.instanceId, model };
    setTesting(input);
    const confirmed = await settlePromise(() =>
      ensureLocalApi().dialogs.confirm(gatewayTestPrompt(gateway, model, m)),
    );
    if (confirmed._tag === "Success" && confirmed.value) {
      const outcome = await testApiGateway({ environmentId: gateway.environmentId, input });
      toastManager.add({
        type: outcome._tag === "Success" && outcome.value.status === "ok" ? "success" : "error",
        title: gatewayTestResult(outcome, m),
        description: (
          <>
            <bdi>{gateway.name}</bdi> · <bdi dir="ltr">{model}</bdi>
          </>
        ),
      });
    }
    setTesting(null);
  };
  const save = async (mutation: ProviderInstanceMutation) => {
    const response = await persist(mutation);
    if (response._tag === "Success") return true;
    const error = providerInstanceFailureText(response, m);
    if (error)
      toastManager.add({
        type: "error",
        title: gt`Could not save provider settings`,
        description: error,
      });
    return false;
  };
  if (locked && !gateways.length) return null;
  return (
    <SettingsSection
      {...setting("api-gateways")}
      description={gt`Connect Codex to OpenAI Responses APIs. Opening this page checks the model lists without sending a prompt.`}
      headerAction={
        <div className="flex items-center gap-2">
          {canRefresh && gateways.some((gateway) => gateway.enabled) ? (
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Refresh`}
              disabled={result.waiting}
              onClick={refresh}
            >
              <RefreshIcon refreshing={result.waiting} />
            </Button>
          ) : null}
          {locked ? null : (
            <Button
              variant="outline"
              size="xs"
              onClick={() => setEditing({ gateway: null, url: "", modelIds: "" })}
            >
              <PlusIcon />
              <T>Add gateway</T>
            </Button>
          )}
        </div>
      }
    >
      {!gateways.length ? <SettingsRow title={gt`No API gateways yet`} /> : null}
      {gateways.map((gateway) => {
        const { instanceId, name, provider, enabled } = gateway;
        const openEditor = (mode: "edit" | "anotherKey") => {
          setEditing({
            gateway: mode === "edit" ? gateway : null,
            url: gateway.config?.gatewayUrl ?? "",
            modelIds:
              gateway.config?.customModels
                .map((model) => (typeof model === "string" ? model : model.slug))
                .join(", ") ?? "",
          });
        };
        return (
          <SettingsItemRow
            key={instanceId}
            environmentId={environmentId}
            settingPath={`providerInstances.${instanceId}`}
            name={name}
            icon={<ServerIcon />}
            detail={
              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 whitespace-normal">
                <GatewayStatus gateway={gateway} />
                {enabled && provider?.gatewayStatus && provider.gatewayStatus !== "pending" ? (
                  <time dateTime={provider.checkedAt}>
                    {new Date(provider.checkedAt).toLocaleString()}
                  </time>
                ) : null}
                <bdi dir="ltr" className="min-w-0 wrap-anywhere">
                  {gateway.config?.gatewayUrl}
                </bdi>
              </span>
            }
            problem={
              enabled && provider?.gatewayStatus !== "pending" ? provider?.message : undefined
            }
            enabled={enabled}
            readOnly={locked}
            menuItems={
              <MenuItem onClick={() => openEditor("anotherKey")}>
                <T>Add another key</T>
              </MenuItem>
            }
            onEdit={() => openEditor("edit")}
            onRemove={() => setRemoving(gateway)}
            onEnabledChange={(on) =>
              void save({
                operation: "upsert",
                instanceId,
                instance: withProviderEnabled(gateway.instance, on),
              })
            }
          />
        );
      })}
      {result._tag === "Success" && result.value ? (
        <FieldProblem>{gt`Could not refresh providers`}</FieldProblem>
      ) : null}
      {groups.length || query ? (
        <div className="space-y-3 px-3 py-3 sm:px-4">
          <Input
            type="search"
            placeholder={gt`Search models or gateways`}
            aria-label={gt`Search models or gateways`}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setLimit(20);
            }}
          />
          {groups.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No models found</T>
            </p>
          ) : null}
          <dl className="divide-y divide-border/50">
            {groups.slice(0, limit).map((group) => (
              <div
                key={group.id}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 text-sm"
              >
                <dt className="flex min-w-0 items-center gap-1 font-medium">
                  <span className="min-w-0 wrap-anywhere" dir="auto">
                    {group.name}
                    {group.id === group.name ? null : (
                      <span className="block font-mono text-xs text-muted-foreground" dir="ltr">
                        {group.id}
                      </span>
                    )}
                  </span>
                  <CopyModelId modelId={group.id} />
                </dt>
                <dd className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  {group.gateways.map((gateway) => (
                    <span
                      key={gateway.instanceId}
                      className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5"
                    >
                      <bdi className="wrap-anywhere text-foreground">{gateway.name}</bdi>
                      <GatewayStatus gateway={gateway} />
                      {!locked && gateway.provider?.status !== "error" ? (
                        <SharedTooltipTrigger
                          label={gt`Test model`}
                          render={
                            <Button
                              variant="ghost-muted"
                              size="icon-xs"
                              aria-label={gt`Test model`}
                              disabled={testing !== null}
                              onClick={() => void testModel(gateway, group.id)}
                            />
                          }
                        >
                          {testing?.instanceId === gateway.instanceId &&
                          testing.model === group.id ? (
                            <Spinner />
                          ) : (
                            <PlayIcon />
                          )}
                        </SharedTooltipTrigger>
                      ) : null}
                    </span>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
          {groups.length > limit ? (
            <Button size="sm" variant="outline" onClick={() => setLimit(limit + 50)}>
              <T>Show more</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {editing && !locked ? (
        <GatewayEditor
          environmentId={environmentId}
          target={editing}
          onClose={() => setEditing(null)}
          onSave={async (instance) => {
            const targetId = editing.gateway?.instanceId;
            if (
              targetId !== undefined &&
              !gateways.some(({ instanceId }) => instanceId === targetId)
            )
              return false;
            const saved = await save(
              targetId === undefined
                ? {
                    operation: "create",
                    instanceId: ProviderInstanceId.make(`gateway-${randomUUID()}`),
                    instance,
                  }
                : { operation: "upsert", instanceId: targetId, instance },
            );
            if (saved) setEditing(null);
            return saved;
          }}
        />
      ) : null}
      {removing && !locked ? (
        <RemoveSettingsItemDialog
          name={removing.name}
          description={<T>This deletes the gateway and its stored API key.</T>}
          onClose={() => setRemoving(null)}
          onRemove={() => save({ operation: "remove", instanceId: removing.instanceId })}
        />
      ) : null}
    </SettingsSection>
  );
}

function GatewayEditor({
  environmentId,
  target,
  onClose,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: GatewayEditorTarget;
  readonly onClose: () => void;
  readonly onSave: (instance: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const sources = useSecretSources(environmentId);
  const id = useId();
  const { gateway } = target;
  const existing = gateway?.config;
  const [name, setName] = useState(gateway?.name ?? "");
  const [url, setUrl] = useState(target.url);
  const [draft, setDraft] = useState<SettingsSecretValue>(
    isSecretReference(existing?.gatewayKey) ? existing.gatewayKey : "",
  );
  const [valid, setValid] = useState(true);
  const [manual, setManual] = useState(target.modelIds);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const key = secretForUrl(
    existing?.gatewayUrl ? { url: existing.gatewayUrl, secret: existing.gatewayKey ?? "" } : null,
    url.trim(),
    typeof draft === "string" ? draft.trim() : draft,
  );
  const keyProblem = !valid
    ? gt`Enter a valid secret reference.`
    : key.refused || (key.leftBehind && key.value === "")
      ? gt`The saved key isn't sent to a new URL. Enter it again.`
      : key.value === ""
        ? gt`Enter the API key.`
        : null;
  const config = {
    setupMode: "gateway",
    gatewayUrl: url.trim(),
    gatewayKey: key.value,
    customModels: [
      ...new Set(
        manual
          .split(/[,，;；\n\t]+/)
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ].map(
      (slug) =>
        existing?.customModels.find((model) => typeof model !== "string" && model.slug === slug) ??
        slug,
    ),
  };
  const urlValid = decode(config)._tag === "Some";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gateway ? gt`Edit gateway` : gt`Add gateway`}</DialogTitle>
          <DialogDescription>
            <T>Use an OpenAI Responses API with Codex</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={id}
            onSubmit={(event) => {
              event.preventDefault();
              setAttempted(true);
              if (saving || !urlValid || keyProblem || !name.trim()) return;
              setSaving(true);
              void onSave({
                ...gateway?.instance,
                driver,
                displayName: name.trim(),
                config,
              }).finally(() => setSaving(false));
            }}
          >
            <fieldset disabled={saving} className="grid gap-2">
              <Label htmlFor={id + "-name"}>
                <T>Name</T>
              </Label>
              <Input
                id={id + "-name"}
                value={name}
                required
                autoFocus
                aria-invalid={attempted && !name.trim()}
                onChange={(e) => setName(e.target.value)}
              />
              <FieldProblem>{attempted && !name.trim() ? gt`Enter a name.` : null}</FieldProblem>
              <Label htmlFor={id + "-url"}>
                <T>Base URL</T>
              </Label>
              <Input
                id={id + "-url"}
                value={url}
                inputMode="url"
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                aria-invalid={attempted && !urlValid}
                placeholder="https://api.example.com/v1"
                required
                onChange={(e) => setUrl(e.target.value)}
              />
              <FieldProblem>
                {attempted && !urlValid ? gt`Enter an http:// or https:// address.` : null}
              </FieldProblem>
              <Label htmlFor={id + "-key"}>
                <T>API key</T>
              </Label>
              <SecretSourceInput
                id={id + "-key"}
                value={draft}
                configured={key.stored}
                aria-invalid={(attempted || key.leftBehind) && keyProblem !== null}
                environmentId={environmentId}
                sources={sources}
                onChange={(e) => setDraft(e.target.value)}
                onSecretChange={(value) => setDraft(value ?? "")}
                onValidityChange={setValid}
              />
              <FieldProblem>{attempted || key.leftBehind ? keyProblem : null}</FieldProblem>
              <Label htmlFor={id + "-models"}>
                <T>Extra model IDs (commas or line breaks)</T>
              </Label>
              <Textarea
                id={id + "-models"}
                value={manual}
                rows={2}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                dir="ltr"
                onChange={(e) => setManual(e.target.value)}
              />
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={id} disabled={saving}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
