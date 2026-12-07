import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

interface PathRow {
  readonly key: number;
  readonly path: string;
  readonly fresh: boolean;
}

const savedPaths = (rows: ReadonlyArray<PathRow>) =>
  rows.map((row) => row.path.trim()).filter((path) => path !== "");

const samePaths = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((path, index) => path === b[index]);

/**
 * Edits the files whose text is added to every agent's instructions. Empty rows stay local
 * until filled in; only non-empty paths are saved.
 */
export function AgentInstructionFilesRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["agentInstructionFiles"]);
  const saved = settings.agentInstructionFiles;
  const [rows, setRows] = useState<ReadonlyArray<PathRow>>(() =>
    saved.map((path, key) => ({ key, path, fresh: false })),
  );
  const [nextKey, setNextKey] = useState(saved.length);
  const [savedSource, setSavedSource] = useState(saved);
  // Adopts a saved list that is not the echo of our own edit, such as another scope's.
  if (!samePaths(savedSource, saved)) {
    setSavedSource(saved);
    if (!samePaths(savedPaths(rows), saved)) {
      setRows(saved.map((path, index) => ({ key: nextKey + index, path, fresh: false })));
      setNextKey(nextKey + saved.length);
    }
  }

  const commit = (next: ReadonlyArray<PathRow>) => {
    const paths = savedPaths(next);
    const changed = mixed || !samePaths(paths, savedPaths(rows));
    setRows(next);
    if (changed) updateSettings({ agentInstructionFiles: paths });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["agentInstructionFiles"]}
      {...searchableSetting("agent-instruction-files")}
      description={gt`Added to every agent's instructions at the start of each session.`}
      resetAction={
        mixed || saved.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Reset instruction files to default`}
            onClick={() => commit([])}
          />
        ) : null
      }
    >
      <div className="flex max-w-2xl flex-col gap-1.5 pt-3 pb-3.5">
        {rows.map((row, index) => (
          <div key={row.key} className="flex items-center gap-2">
            <DraftInput
              size="sm"
              className="min-w-0 flex-1"
              value={row.path}
              autoFocus={row.fresh}
              spellCheck={false}
              aria-label={gt`Instruction file ${{ number: index + 1 }}`}
              onCommit={(path) =>
                commit(rows.map((candidate) => (candidate === row ? { ...row, path } : candidate)))
              }
            />
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label={gt`Remove instruction file ${{ number: index + 1 }}`}
              onClick={() => commit(rows.filter((candidate) => candidate !== row))}
            >
              <XIcon />
            </Button>
          </div>
        ))}
        <div>
          <Button
            variant="ghost-muted"
            size="compact"
            onClick={() => {
              setRows([...rows, { key: nextKey, path: "", fresh: true }]);
              setNextKey(nextKey + 1);
            }}
          >
            <PlusIcon />
            <T>Add file</T>
          </Button>
        </div>
      </div>
    </SettingsRow>
  );
}
