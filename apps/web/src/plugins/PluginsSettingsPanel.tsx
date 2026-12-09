import {
  pluginApiRoutePath,
  type PluginConfigField,
  type PluginConfigSchema,
  type PluginConfigValue,
  type PluginHostAction,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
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
import { ensureLocalApi } from "../localApi";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginErrorDetails, PluginSafeModeMessage } from "./PluginErrorDetails";
import {
  pluginFetch,
  isPluginUnhealthy,
  performPluginAction,
  readPluginConfig,
  recordPluginRenderError,
  reloadPlugins,
  useLoadPluginHost,
  usePluginHostSnapshot,
  writePluginConfig,
} from "./pluginHostStore";
import type { LoadedPluginEntry } from "./types";

function defaultConfigValues(schema: PluginConfigSchema): Record<string, PluginConfigValue> {
  const result: Record<string, PluginConfigValue> = {};
  for (const [key, field] of Object.entries(schema)) {
    if (field.default !== undefined) {
      result[key] = field.default;
      continue;
    }
    switch (field.type) {
      case "boolean":
        result[key] = false;
        break;
      case "string":
        result[key] = "";
        break;
      case "number":
        result[key] = 0;
        break;
      case "enum":
        result[key] = field.options[0] ?? "";
        break;
    }
  }
  return result;
}

function PluginConfigFieldRow({
  pluginId,
  fieldKey,
  field,
  value,
  onChange,
  onCommit,
}: {
  readonly pluginId: string;
  readonly fieldKey: string;
  readonly field: PluginConfigField;
  readonly value: PluginConfigValue;
  readonly onChange: (next: PluginConfigValue, save: boolean) => void;
  readonly onCommit: () => void;
}) {
  const inputId = `plugin-config-${pluginId}-${fieldKey}`;
  return (
    <div
      data-plugin-config-field={`${pluginId}:${fieldKey}`}
      className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <label htmlFor={inputId} className="text-xs font-medium text-foreground">
          {field.label}
        </label>
        {field.description ? (
          <p className="mt-0.5 text-2xs text-muted-foreground">{field.description}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center">
        {field.type === "boolean" ? (
          <Switch
            id={inputId}
            checked={Boolean(value)}
            onCheckedChange={(checked) => onChange(Boolean(checked), true)}
            aria-label={field.label}
          />
        ) : field.type === "string" ? (
          <div className="w-56">
            <Input
              id={inputId}
              size="sm"
              type="text"
              value={typeof value === "string" ? value : String(value)}
              onChange={(event) => onChange(event.currentTarget.value, false)}
              onBlur={onCommit}
              aria-label={field.label}
            />
          </div>
        ) : field.type === "number" ? (
          <div className="w-28">
            <Input
              id={inputId}
              size="sm"
              type="number"
              value={typeof value === "number" ? String(value) : String(Number(value) || 0)}
              onChange={(event) => {
                const parsed = Number(event.currentTarget.value);
                if (!Number.isNaN(parsed)) onChange(parsed, false);
              }}
              onBlur={onCommit}
              aria-label={field.label}
            />
          </div>
        ) : (
          <div className="w-40">
            <Select
              value={typeof value === "string" ? value : (field.options[0] ?? "")}
              onValueChange={(next) => {
                if (typeof next === "string") onChange(next, true);
              }}
            >
              <SelectTrigger id={inputId} size="sm" aria-label={field.label}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {field.options.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        )}
      </div>
    </div>
  );
}

function PluginConfigForm({
  pluginId,
  schema,
}: {
  readonly pluginId: string;
  readonly schema: PluginConfigSchema;
}) {
  const [values, setValues] = useState<Record<string, PluginConfigValue> | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saved" | "failed">("idle");
  const [error, setError] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the saved configuration when the row is expanded
  useEffect(() => {
    let active = true;
    void readPluginConfig(pluginId).then(
      (saved) => {
        if (active) setValues({ ...defaultConfigValues(schema), ...saved });
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [pluginId, schema]);

  const entries = Object.entries(schema);
  if (entries.length === 0) return null;
  if (values === null) {
    return error ? (
      <p role="alert" className="mt-2 text-xs text-destructive-foreground">
        <T>Could not read plugin configuration.</T>
      </p>
    ) : (
      <p role="status" className="mt-2 text-xs text-muted-foreground">
        <T>Loading plugin configuration…</T>
      </p>
    );
  }

  async function save(next: Record<string, PluginConfigValue>) {
    setDirty(false);
    try {
      await writePluginConfig(pluginId, next);
      setSaveState("saved");
    } catch {
      setSaveState("failed");
    }
  }

  return (
    <div data-plugin-config-schema={pluginId} className="mt-3 border-s-2 border-primary/70 ps-3">
      <div className="divide-y divide-border/50">
        {entries.map(([key, field]) => (
          <PluginConfigFieldRow
            key={key}
            pluginId={pluginId}
            fieldKey={key}
            field={field}
            value={values[key] ?? ""}
            onChange={(next, commit) => {
              const updated = { ...values, [key]: next };
              setValues(updated);
              if (commit) void save(updated);
              else setDirty(true);
            }}
            onCommit={() => {
              if (dirty) void save(values);
            }}
          />
        ))}
      </div>
      {saveState === "failed" ? (
        <p role="alert" className="py-2 text-xs text-destructive-foreground">
          <T>Could not save plugin configuration.</T>
        </p>
      ) : saveState === "saved" ? (
        <p role="status" className="py-2 text-xs text-muted-foreground">
          <T>Configuration saved.</T>
        </p>
      ) : null}
    </div>
  );
}

function PluginStatusBadge({ plugin }: { readonly plugin: LoadedPluginEntry }) {
  if (plugin.loadState === "rejected") {
    return (
      <Badge size="sm" variant="error">
        <T>Rejected</T>
      </Badge>
    );
  }
  if (plugin.loadState === "error") {
    return (
      <Badge size="sm" variant="error">
        <T>Load error</T>
      </Badge>
    );
  }
  if (plugin.renderError !== undefined) {
    return (
      <Badge size="sm" variant="error">
        <T>Render error</T>
      </Badge>
    );
  }
  if (plugin.status === "safe_disabled") {
    return (
      <Badge size="sm" variant="warning">
        <T>Paused</T>
      </Badge>
    );
  }
  if (plugin.status === "disabled") {
    return (
      <Badge size="sm" variant="secondary">
        <T>Disabled</T>
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="success">
      <T>Enabled</T>
    </Badge>
  );
}

function PluginSettingsEntryRow({ plugin }: { readonly plugin: LoadedPluginEntry }) {
  const gt = useGT();
  const [configOpen, setConfigOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<PluginHostAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const isHealthyEnabled = plugin.status === "enabled" && !isPluginUnhealthy(plugin);
  const paused = plugin.status === "safe_disabled" || plugin.renderError !== undefined;
  const canConfigure =
    isHealthyEnabled &&
    (plugin.configSchema !== undefined || plugin.declaredSlots.includes("config"));
  const configId = `plugin-config-${plugin.pluginId}`;

  async function act(action: PluginHostAction) {
    setPendingAction(action);
    setActionError(null);
    try {
      const confirmed =
        action !== "uninstall" ||
        (await ensureLocalApi().dialogs.confirm(
          gt`Uninstall "${{ title: plugin.title }}"? Its data will be kept.`,
        ));
      if (confirmed) await performPluginAction(plugin.pluginId, action);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
    setPendingAction(null);
  }

  const ConfigSlot = isHealthyEnabled ? plugin.module?.slots?.config : undefined;
  const apiBaseUrl = pluginApiRoutePath(plugin.pluginId);
  const slotsLabel = plugin.declaredSlots.length > 0 ? plugin.declaredSlots.join(", ") : gt`None`;

  return (
    <SettingsRow
      id={`plugin-${plugin.pluginId}`}
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>{plugin.title}</span>
          <PluginStatusBadge plugin={plugin} />
        </span>
      }
      description={
        <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-mono text-2xs">{plugin.pluginId}</span>
          <span>
            <T>Slots:</T> {slotsLabel}
          </span>
        </span>
      }
      control={
        <div className="flex flex-wrap items-center gap-2">
          {canConfigure ? (
            <Button
              size="sm"
              variant="outline"
              aria-expanded={configOpen}
              aria-controls={configOpen ? configId : undefined}
              onClick={() => setConfigOpen(!configOpen)}
            >
              {configOpen ? <T>Collapse configuration</T> : <T>Configure</T>}
            </Button>
          ) : null}
          {paused ? null : (
            <Switch
              size="sm"
              tone="success"
              checked={plugin.status === "enabled"}
              disabled={pendingAction !== null}
              onCheckedChange={(checked) => void act(checked ? "enable" : "disable")}
              aria-label={gt`Enable plugin ${{ title: plugin.title }}`}
            />
          )}
          {paused ? (
            <Button
              size="sm"
              variant="outline"
              disabled={pendingAction !== null}
              onClick={() => void act("enable")}
            >
              <T>Retry enabling</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={pendingAction !== null}
            onClick={() => void act("uninstall")}
          >
            <T>Uninstall</T>
          </Button>
        </div>
      }
    >
      <div data-plugin-settings-entry={plugin.pluginId}>
        {plugin.status === "safe_disabled" && plugin.renderError === undefined ? (
          <div
            role="alert"
            data-plugin-safe-disabled-reason={plugin.pluginId}
            className="mt-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
          >
            <p>
              <PluginSafeModeMessage stage={plugin.safeModeStage} />
            </p>
            {plugin.lastError !== undefined ? (
              <PluginErrorDetails error={plugin.lastError} />
            ) : null}
          </div>
        ) : null}

        {plugin.renderError !== undefined ? (
          <div
            role="alert"
            data-plugin-render-error={plugin.pluginId}
            className="mt-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground"
          >
            <p className="font-medium">
              <T>Plugin stopped rendering</T>
            </p>
            <p className="mt-1 text-destructive-foreground/90">
              <T>
                This plugin ran into a display error and was hidden from the sidebar so Refresh
                stays usable.
              </T>
            </p>
            <PluginErrorDetails error={plugin.renderError} />
          </div>
        ) : null}

        {plugin.loadError !== undefined ? (
          <div
            role="alert"
            data-plugin-load-error={plugin.pluginId}
            className="mt-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground"
          >
            <p className="font-medium">
              <T>Refresh could not load this plugin.</T>
            </p>
            <PluginErrorDetails error={plugin.loadError} />
          </div>
        ) : null}

        {actionError !== null ? (
          <div role="alert" className="mt-2 text-xs text-destructive-foreground">
            <T>Plugin action failed.</T>
            <PluginErrorDetails error={actionError} />
          </div>
        ) : null}

        {canConfigure && configOpen ? (
          <div id={configId}>
            {plugin.configSchema !== undefined ? (
              <PluginConfigForm pluginId={plugin.pluginId} schema={plugin.configSchema} />
            ) : null}
            {ConfigSlot !== undefined ? (
              <div data-plugin-config-slot={plugin.pluginId} className="mt-3">
                <PluginErrorBoundary
                  pluginId={plugin.pluginId}
                  slot="config"
                  onError={(error) => recordPluginRenderError(plugin, error)}
                >
                  <ConfigSlot
                    pluginId={plugin.pluginId}
                    title={plugin.title}
                    apiBaseUrl={apiBaseUrl}
                    fetch={pluginFetch(plugin.pluginId)}
                  />
                </PluginErrorBoundary>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </SettingsRow>
  );
}

export function PluginsSettingsPanel() {
  const gt = useGT();
  const { status, hostVersion, plugins, fetchError } = usePluginHostSnapshot();

  useLoadPluginHost();

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="installed-plugins"
        title={gt`Installed plugins`}
        description={
          hostVersion !== null
            ? gt`Refresh plugin host ${{ version: hostVersion }}.`
            : gt`Manage installed Refresh plugins, configuration, and safe-mode status.`
        }
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={status === "loading"}
            onClick={() => void reloadPlugins()}
          >
            <RefreshCwIcon className="size-3.5" />
            <T>Reload</T>
          </Button>
        }
      >
        {fetchError !== null ? (
          <div
            role="alert"
            className="mx-4 my-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground"
          >
            <p className="font-medium">
              <T>Could not load plugins</T>
            </p>
            <p className="mt-1 font-mono text-2xs opacity-90">{fetchError}</p>
          </div>
        ) : status === "loading" && plugins.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            <T>Loading plugins…</T>
          </p>
        ) : plugins.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            <T>No plugins installed.</T>
          </p>
        ) : (
          plugins.map((plugin) => <PluginSettingsEntryRow key={plugin.pluginId} plugin={plugin} />)
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
