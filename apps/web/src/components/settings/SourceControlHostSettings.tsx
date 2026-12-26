import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlDefinition } from "@t3tools/client-runtime/source-control-clients";
import * as Equal from "effect/Equal";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ProviderSettingsForm } from "./ProviderSettingsForm";
import { SettingsRow, SettingsSection } from "./settingsLayout";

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
  const gt = useGT();
  const saved = useEnvironmentSettings(
    environmentId,
    (settings) => settings.sourceControlHosts[definition.kind],
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} settings`,
  });
  const [saving, setSaving] = useState(false);
  const formDefinition = { settingsSchema: definition.settings };
  const hasSaved = Object.values(saved ?? {}).some((value) => value !== "");

  const save = async (fields: Record<string, unknown>) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { sourceControlHosts: { [definition.kind]: fields } } },
    });
    setSaving(false);
    if (result._tag === "Success") onSaved();
  };

  return (
    <SettingsSection title={gt`Connection`}>
      {/* Locked while saving, so an edit made mid-request is not overwritten by the saved value. */}
      <fieldset disabled={saving} className="min-w-0 divide-y divide-border/50">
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
            void save({ ...changed, ...Object.fromEntries(cleared.map((key) => [key, ""])) });
          }}
        />
      </fieldset>
      {hasSaved ? (
        <SettingsRow
          title={gt`Disconnect`}
          description={gt`Clears everything saved here for ${{ label: definition.label }}.`}
          control={
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={saving}
              onClick={() =>
                void save(Object.fromEntries(Object.keys(saved ?? {}).map((key) => [key, ""])))
              }
            >
              <T>Disconnect</T>
            </Button>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
