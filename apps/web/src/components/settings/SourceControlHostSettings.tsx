import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlDefinition } from "@t3tools/client-runtime/source-control-clients";
import * as Equal from "effect/Equal";
import { T } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ProviderSettingsForm } from "./ProviderSettingsForm";

export function SourceControlHostSettings({
  environmentId,
  definition,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition & {
    readonly settings: NonNullable<SourceControlDefinition["settings"]>;
  };
  readonly onSaved: () => void;
}) {
  const saved = useEnvironmentSettings(
    environmentId,
    (settings) => settings.sourceControlHosts[definition.kind],
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} settings`,
  });
  const [saving, setSaving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const formDefinition = { settingsSchema: definition.settings };
  const hasSaved = Object.values(saved ?? {}).some((value) => value !== "");

  const save = async (fields: Record<string, unknown>) => {
    setSaving(true);
    setRemoveFailed(false);
    const result = await updateSettings({
      environmentId,
      input: { patch: { sourceControlHosts: { [definition.kind]: fields } } },
    });
    setSaving(false);
    const succeeded = result._tag === "Success";
    if (succeeded) onSaved();
    return succeeded;
  };

  return (
    // Locked while saving, so an edit made mid-request is not overwritten by the saved value.
    <fieldset disabled={saving} className="contents">
      <ProviderSettingsForm
        definition={formDefinition}
        value={saved ?? {}}
        idPrefix={`source-control-${definition.kind}-${environmentId}`}
        environmentId={environmentId}
        onChange={(next) => {
          const fields = next ?? {};
          const changed = Object.fromEntries(
            Object.entries(fields).filter(([key, value]) => !Equal.equals(saved?.[key], value)),
          );
          const cleared = Object.keys(saved ?? {}).filter((key) => !(key in fields));
          const patch = { ...changed, ...Object.fromEntries(cleared.map((key) => [key, ""])) };
          if (Object.keys(patch).length > 0) return save(patch);
        }}
      />
      {hasSaved ? (
        <div className="flex items-center justify-end gap-2 pt-2">
          {removeFailed ? (
            <p role="alert" className="text-xs text-destructive">
              <T>Not saved</T>
            </p>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            onClick={async () => {
              const cleared = Object.keys(saved ?? {}).map((key) => [key, ""]);
              setRemoveFailed(!(await save(Object.fromEntries(cleared))));
            }}
          >
            <T>Remove</T>
          </Button>
        </div>
      ) : null}
    </fieldset>
  );
}
