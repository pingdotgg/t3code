import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import type { VimrcProblem, VimrcProblemKind } from "~/vim/vimrc";
import { Textarea } from "../ui/textarea";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Checks a vimrc without mutating the live engine, which loads only while vim mode is on. */
async function checkVimrc(source: string): Promise<ReadonlyArray<VimrcProblem>> {
  const { validateVimrc } = await import("~/vim/vimrc");
  return validateVimrc(source);
}

export function VimrcSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const edited = useRef(false);
  const draftRef = useRef(settings.vimrc);
  const [problems, setProblems] = useState<ReadonlyArray<VimrcProblem>>([]);
  const { vimrc } = settings;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the saved vimrc through the lazily loaded vim engine, which alone knows its options
  useEffect(() => {
    let current = true;
    draftRef.current = vimrc;
    edited.current = false;
    void checkVimrc(vimrc)
      .then((next) => {
        if (current) setProblems(next);
      })
      .catch(() => {});
    return () => {
      current = false;
      if (edited.current && draftRef.current !== vimrc) {
        updateSettings({ vimrc: draftRef.current });
        edited.current = false;
      }
    };
  }, [vimrc, updateSettings]);

  return (
    <SettingsRow
      {...setting("vimrc")}
      description={gt`Mappings and options, one per line, as in a vimrc: map commands, unmap, set, and let mapleader.`}
      resetAction={
        vimrc !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset vim mappings to default`}
            onClick={() => updateSettings({ vimrc: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={vimrc}
          aria-label={gt`Vim mappings`}
          rows={6}
          maxLength={20_000}
          spellCheck={false}
          defaultValue={vimrc}
          onChange={(event) => {
            edited.current = true;
            draftRef.current = event.target.value;
          }}
          onBlur={(event) => {
            const value = event.target.value;
            draftRef.current = value;
            if (edited.current && value !== vimrc) updateSettings({ vimrc: value });
            edited.current = false;
          }}
        />
        {problems.length > 0 ? (
          <ul className="mt-2 space-y-0.5 text-xs text-destructive">
            {problems.map((problem) => (
              <li key={`${problem.line}:${problem.kind}:${problem.subject}`}>
                {gt`Line ${{ line: problem.line }}: ${{ message: describe(problem.kind, problem.subject) }}`}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </SettingsRow>
  );
}
