import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { IssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import { msg } from "gt-i18n";
import { useEffect, useState, type ReactNode } from "react";
import type { ScreenProps } from "./controls.ts";
import { type autoFixSelection, selectionOptions } from "./selection.ts";

type Props = Pick<ScreenProps, "ui" | "m" | "registry" | "commands"> & {
  action: ReturnType<typeof autoFixSelection>;
  alert: (title: string, message: string) => void;
  children: ReactNode;
};

export function AutoFixSelected(props: Props) {
  const {
    action,
    children,
    m,
    ui: { Button },
  } = props;
  const [open, setOpen] = useState(false);
  if (!action || !open)
    return (
      <>
        {action ? (
          <Button fullWidth label={m(msg("Auto-Fix"))} onPress={() => setOpen(true)} />
        ) : null}
        {children}
      </>
    );
  return (
    <Confirmation
      key={JSON.stringify(action.project)}
      {...props}
      action={action}
      close={() => setOpen(false)}
    />
  );
}

function Confirmation({
  action: { project, count, start },
  commands: { listRules },
  registry,
  m,
  alert,
  close,
  ui: { Section, Picker, Toggle, Actions, Button, Note },
}: Props & { action: NonNullable<Props["action"]>; close: () => void }) {
  const [options, setOptions] = useState(() => selectionOptions(null));
  const [rules, setRules] = useState<readonly IssueAutoFixRule[]>([]);
  const [error, setError] = useState<string | null>(null);
  const { workflow, rule } = options;
  const updateWorkflow = (patch: Partial<typeof workflow>) =>
    setOptions((current) => ({ ...current, workflow: { ...current.workflow, ...patch } }));
  const { environmentId, projectId, scope } = project ?? {};
  // Fetch presets only while reviewing a selection from one project.
  useEffect(() => {
    if (!environmentId || !projectId || !registry.get(listRules.permissionAtom(environmentId)))
      return;
    const controller = new AbortController();
    const { signal } = controller;
    void runAtomCommand(
      registry,
      listRules,
      { environmentId, input: { projectId } },
      { signal },
    ).then((result) => {
      if (signal.aborted) return;
      if (result._tag === "Failure") setError(atomCommandFailureMessage(result, m));
      else
        setRules(
          result.value.rules.filter(
            (item) =>
              item.projectId === projectId &&
              (item.scope === null || item.scope === scope) &&
              (!item.allowedEnvironmentIds.length ||
                item.allowedEnvironmentIds.includes(environmentId)),
          ),
        );
    });
    return () => controller.abort();
  }, [registry, listRules, environmentId, projectId, scope, m]);
  const defaults = m(msg("Project defaults"));
  return (
    <>
      <Section separated>
        {rules.length ? (
          <Picker
            label={m(msg("Saved rule"))}
            value={rule?.name ?? defaults}
            options={[
              { id: "", title: defaults, selected: !rule },
              ...rules.map(({ id, name }) => ({ id, title: name, selected: id === rule?.id })),
            ]}
            onSelect={(id) =>
              setOptions(selectionOptions(rules.find((item) => item.id === id) ?? null))
            }
          />
        ) : null}
        <Toggle
          title={m(msg("Auto-merge on CI pass"))}
          value={workflow.autoMergeOnCiPass}
          onChange={(autoMergeOnCiPass) => updateWorkflow({ autoMergeOnCiPass })}
        />
        <Toggle
          title={m(msg("Delete worktree after merge"))}
          value={workflow.deleteWorktreeOnMerge}
          onChange={(deleteWorktreeOnMerge) => updateWorkflow({ deleteWorktreeOnMerge })}
        />
      </Section>
      {error ? <Note tone="danger">{error}</Note> : null}
      <Actions>
        <Button tone="text" label={m(msg("Cancel"))} onPress={close} />
        <Button
          tone="primary"
          label={m(msg`Start Auto-Fix (${{ count }})`)}
          onPress={() => {
            close();
            void start(options).then((message) => alert(m(msg("Issue Auto-Fix")), message));
          }}
        />
      </Actions>
    </>
  );
}
