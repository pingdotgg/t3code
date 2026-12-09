import {
  pluginApiRoutePath,
  type PluginConfigField,
  type PluginConfigSchema,
  type PluginConfigValue,
  type PluginHostAction,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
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
}: {
  readonly pluginId: string;
  readonly fieldKey: string;
  readonly field: PluginConfigField;
  readonly value: PluginConfigValue;
  readonly onChange: (next: PluginConfigValue) => void;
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
            onCheckedChange={(checked) => onChange(Boolean(checked))}
            aria-label={field.label}
          />
        ) : field.type === "string" ? (
          <div className="w-56">
            <Input
              id={inputId}
              size="sm"
              type="text"
              value={typeof value === "string" ? value : String(value)}
              onChange={(event) => onChange(event.currentTarget.value)}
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
                if (!Number.isNaN(parsed)) onChange(parsed);
              }}
              aria-label={field.label}
            />
          </div>
        ) : (
          <div className="w-40">
            <Select
              value={typeof value === "string" ? value : (field.options[0] ?? "")}
              onValueChange={(next) => {
                if (typeof next === "string") onChange(next);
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
  const [saving, setSaving] = useState(false);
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

  async function save() {
    if (values === null) return;
    setSaving(true);
    setError(false);
    try {
      await writePluginConfig(pluginId, values);
      setDirty(false);
    } catch {
      setError(true);
    }
    setSaving(false);
  }

  return (
    <form
      data-plugin-config-schema={pluginId}
      className="mt-3 rounded-lg border border-border/60 bg-muted/20 px-3 py-1"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset className="divide-y divide-border/50" disabled={saving}>
        {entries.map(([key, field]) => (
          <PluginConfigFieldRow
            key={key}
            pluginId={pluginId}
            fieldKey={key}
            field={field}
            value={values[key] ?? ""}
            onChange={(next) => {
              setValues({ ...values, [key]: next });
              setDirty(true);
            }}
          />
        ))}
      </fieldset>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/50 py-2">
        {error ? (
          <p role="alert" className="me-auto text-xs text-destructive-foreground">
            <T>Could not save plugin configuration.</T>
          </p>
        ) : null}
        <Button size="sm" type="submit" disabled={!dirty || saving}>
          <T>Save configuration</T>
        </Button>
      </div>
    </form>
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
        <T>Safe disabled</T>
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

function PluginErrorDetails({ error }: { readonly error: string }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="mt-2 inline-flex items-center gap-1 text-2xs font-medium opacity-85 transition-opacity hover:opacity-100 data-panel-open:[&_svg]:rotate-90">
        <ChevronRightIcon className="size-3 shrink-0 transition-transform" />
        <T>Technical details</T>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-current/10 px-2.5 py-2 font-mono text-2xs opacity-90">
          {error}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function PluginSettingsEntryRow({ plugin }: { readonly plugin: LoadedPluginEntry }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [configOpen, setConfigOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<PluginHostAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const isHealthyEnabled = plugin.status === "enabled" && !isPluginUnhealthy(plugin);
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
          {isHealthyEnabled && plugin.slots.includes("main") ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void navigate({ to: "/plugins/$pluginId", params: { pluginId: plugin.pluginId } })
              }
            >
              <ExternalLinkIcon className="size-3.5" />
              <T>Open</T>
            </Button>
          ) : null}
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
          <Switch
            size="sm"
            checked={plugin.status === "enabled" && plugin.renderError === undefined}
            disabled={
              pendingAction !== null ||
              plugin.status === "safe_disabled" ||
              plugin.renderError !== undefined
            }
            onCheckedChange={(checked) => void act(checked ? "enable" : "disable")}
            aria-label={gt`Enable plugin ${{ title: plugin.title }}`}
          />
          {plugin.status === "safe_disabled" || plugin.renderError !== undefined ? (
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
            <p className="font-medium">
              <T>Disabled in safe mode</T>
            </p>
            <p className="mt-1 text-warning-foreground/90">
              <T>The server disabled this plugin during startup so Refresh could keep running.</T>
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
