import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import { MAX_PROJECT_INSTRUCTIONS_LENGTH } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { reportProjectFailure } from "../../hooks/useProjectGroupUpdate";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function ProjectInstructionsEditor({
  environmentId,
  projectId,
  instructions,
}: ScopedProjectRef & { instructions: string }) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const value = draft ?? instructions;
  const save = async () => {
    if (saving || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return;
    setSaving(true);
    const result = await update({
      environmentId,
      input: {
        patch: { setProjectInstructions: { projectId, instructions: value.trim() || null } },
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      reportProjectFailure(gt`Could not save settings`, result, m);
      return;
    }
    setDraft(null);
  };
  return (
    <div className="flex w-full flex-col items-start gap-2">
      <label className="flex w-full flex-col gap-1 text-sm">
        {gt`Project instructions`}
        <Textarea
          aria-label={gt`Project instructions`}
          rows={3}
          maxLength={MAX_PROJECT_INSTRUCTIONS_LENGTH}
          value={value}
          readOnly={!canWrite || saving}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
      </label>
      {canWrite && value.trim() !== instructions ? (
        <Button size="sm" variant="outline" onClick={() => void save()} disabled={saving}>
          {gt`Save instructions`}
        </Button>
      ) : null}
    </div>
  );
}
