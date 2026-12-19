import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { parseVimrc, type VimrcProblemKind } from "~/vim/vimrc";
import { Textarea } from "../ui/textarea";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function VimrcSettings() {
  const gt = useGT();
  const vimrc = useScopedSettings((settings) => settings.vimrc);
  const updateSettings = useUpdateScopedSettings();
  const { problems } = parseVimrc(vimrc);
  const pending = useRef<{ original: string; value: string } | null>(null);
  const commit = useStableCallback(() => {
    const draft = pending.current;
    pending.current = null;
    if (draft?.original === vimrc && draft.value !== vimrc) updateSettings({ vimrc: draft.value });
  });

  const describe = (kind: VimrcProblemKind, subject: string) => {
    switch (kind) {
      case "unknown-option":
        return gt`Unknown option ${{ subject }}`;
      case "invalid-option-value":
        return gt`Invalid value in ${{ subject }}`;
      case "expression-mapping":
        return gt`Expression mappings are not supported`;
      case "incomplete-mapping":
        return gt`A mapping needs keys and what they do`;
      case "no-such-mapping":
        return gt`No mapping for ${{ subject }} to remove`;
      case "unsupported":
        return gt`${{ subject }} is not supported here`;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists an unblurred draft if the user navigates away from Settings while typing
  useEffect(() => commit, [commit]);

  return (
    <SettingsRow
      id="vimrc"
      title={gt`Vim mappings`}
      description={gt`Mappings and options, one per line, as in a vimrc: map commands, unmap, set, and let mapleader.`}
      resetAction={
        vimrc !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset vim mappings to default`}
            onClick={() => {
              pending.current = null;
              updateSettings({ vimrc: "" });
            }}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          aria-label={gt`Vim mappings`}
          rows={6}
          maxLength={20_000}
          spellCheck={false}
          key={vimrc}
          defaultValue={vimrc}
          onChange={(event) => {
            pending.current = { original: vimrc, value: event.target.value };
          }}
          onBlur={commit}
        />
        {problems.length > 0 ? (
          <ul className="mt-2 space-y-0.5 text-xs text-destructive">
            {problems.map((problem) => (
              <li key={`${problem.line}:${problem.subject}`}>
                {gt`Line ${{ line: problem.line }}: ${{ message: describe(problem.kind, problem.subject) }}`}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </SettingsRow>
  );
}
