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
import { SaveMark, useSaveFeedback } from "./SaveFeedback";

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
  const removal = useSaveFeedback();
  const formDefinition = { settingsSchema: definition.settings };
  const hasSaved = Object.values(saved ?? {}).some((value) => value !== "");

  const save = async (fields: Record<string, unknown>) => {
    setSaving(true);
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
    // Not a disabled <fieldset>: in one, Chromium can drop a row's layout when its save mark changes.
    <div inert={saving}>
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
          removal.track();
          return save({ ...changed, ...Object.fromEntries(cleared.map((key) => [key, ""])) });
        }}
      />
      {hasSaved ? (
        <div className="flex items-center justify-between pt-2">
          <SaveMark status={removal.status} />
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              removal.track(
                save(Object.fromEntries(Object.keys(saved ?? {}).map((key) => [key, ""]))),
              )
            }
          >
            <T>Remove</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
