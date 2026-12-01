import {
  type EnvironmentId,
  type ModelSelection,
  type PluginId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import {
  readDevicePluginPreference,
  useDevicePluginPreference,
  usePluginPreferences,
} from "./usePluginPreference";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  canUndoPreset,
  readPresetDocument,
  savePreset,
  undoPreset,
  writePresetDocument,
} from "./pluginModelPresetState";

type Props = {
  environmentId: EnvironmentId;
  selection: ModelSelection;
  getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  onApply: (selection: ModelSelection) => void;
};

export function PluginModelPresets(props: Props) {
  const capability = usePluginPreferences(props.environmentId, "composerModelPresets")[0];
  if (!capability) return null;
  const { manifest, value } = capability;
  const preference = `composer-model-presets:${props.environmentId}:${manifest.id}`;
  return (
    <ModelPresets
      key={preference}
      preference={preference}
      pluginId={manifest.id}
      {...value}
      {...props}
    />
  );
}

function ModelPresets({
  selection,
  onApply,
  getModelDisabledReason,
  label,
  limit,
  preference,
  pluginId,
  environmentId,
}: Props & { label: string; limit: number; preference: string; pluginId: PluginId }) {
  const gt = useGT();
  const [stored, setStored] = useDevicePluginPreference(preference);
  const [nextTaskName, setNextTaskName] = useDevicePluginPreference(`${preference}:next-task`);
  const [, setNextTaskPlugin] = useDevicePluginPreference(
    `next-task-preset-plugin:${environmentId}`,
  );
  const [name, setName] = useState("");
  const document = readPresetDocument(stored);
  const { presets } = document;
  const nextName = name.trim();
  const existing = presets.some(({ name }) => name === nextName);
  const update = (transform: (current: typeof document) => typeof document) => {
    const current = readPresetDocument(readDevicePluginPreference(preference));
    const next = transform(current);
    if (next !== current && next.presets.length <= Math.max(limit, current.presets.length)) {
      setStored(writePresetDocument(next));
    }
  };
  const save = (name: string, selection: ModelSelection | null) =>
    update((current) => savePreset(current, name, selection, Date.now()));

  return (
    <details className="px-2 py-1 text-meta" data-composer-context-control>
      <summary className="w-fit cursor-pointer">{label}</summary>
      <div className="mt-1 space-y-1">
        {presets.map(({ name, selection }) => {
          const disabledReason = getModelDisabledReason(selection.instanceId, selection.model);
          return (
            <div key={name} className="flex items-center gap-2">
              <Button
                size="xs"
                variant="ghost"
                type="button"
                disabled={disabledReason !== null}
                title={disabledReason ?? selection.model}
                aria-pressed={name === nextTaskName}
                onClick={() => {
                  setNextTaskName(name);
                  setNextTaskPlugin(pluginId);
                  onApply(selection);
                }}
              >
                {name}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                type="button"
                aria-label={gt("Delete preset {name}", { name })}
                onClick={() => save(name, null)}
              >
                <T>Delete</T>
              </Button>
            </div>
          );
        })}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            size="compact"
            value={name}
            className="w-40"
            aria-label={gt("Preset name")}
            placeholder={gt("Preset name")}
            maxLength={80}
            onChange={(event) => setName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault();
            }}
          />
          <Button
            size="xs"
            variant="ghost"
            type="button"
            disabled={!nextName || (!existing && presets.length >= limit)}
            onClick={() => {
              save(nextName, selection);
              setName("");
            }}
          >
            {existing ? <T>Update preset</T> : <T>Save preset</T>}
          </Button>
          {presets.some(({ name }) => name === nextTaskName) ? (
            <Button size="xs" variant="ghost" type="button" onClick={() => setNextTaskName("")}>
              <T>Clear next-task preset</T>
            </Button>
          ) : null}
        </div>
        {document.changes.length > 0 ? (
          <details>
            <summary className="w-fit cursor-pointer">
              <T>Preset change history</T>
            </summary>
            {document.changes.map((change) => (
              <div key={change.id} className="flex items-center gap-2">
                <span>{change.name}</span>
                <Button
                  size="xs"
                  variant="ghost"
                  type="button"
                  aria-label={gt("Undo change to {name}", { name: change.name })}
                  disabled={!canUndoPreset(document, change)}
                  onClick={() => update((current) => undoPreset(current, change.id, Date.now()))}
                >
                  <T>Undo preset change</T>
                </Button>
              </div>
            ))}
          </details>
        ) : null}
      </div>
    </details>
  );
}
