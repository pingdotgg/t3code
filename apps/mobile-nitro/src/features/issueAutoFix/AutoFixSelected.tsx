import type { AutoFixLaunchOptions } from "@t3tools/client-runtime/issueAutoFix";
import { issueAutoFixDevices } from "@t3tools/contracts/issueAutoFix";
import { LaunchOptions } from "./LaunchOptions.tsx";
import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { IssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import { msg } from "gt-i18n";
import { useEffect, useState, type ReactNode } from "react";
import type { ScreenProps } from "./controls.ts";
import { type autoFixSelection, selectionOptions } from "./selection.ts";

type Props = Pick<ScreenProps, "ui" | "m" | "registry" | "commands"> & {
  devices: readonly Pick<ScreenProps["targets"][number], "environmentId" | "label">[];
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
  action: { project, count, start, first, target },
  devices,
  commands: { listRules },
  registry,
  m,
  alert,
  close,
  ui,
}: Props & { action: NonNullable<Props["action"]>; close: () => void }) {
  const { Section, Picker, Toggle, Actions, Button, Note, Confirmation: Container } = ui;
  const [launch, setLaunch] = useState(() => selectionOptions(null));
  const [rules, setRules] = useState<readonly IssueAutoFixRule[]>([]);
  const [error, setError] = useState<string | null>(null);
  const { rule, workflow } = launch;
  const chosen = target(launch);
  const update = (patch: Partial<AutoFixLaunchOptions>) => setLaunch({ ...launch, ...patch });
  const updateWorkflow = (patch: Partial<typeof workflow>) =>
    update({ workflow: { ...workflow, ...patch } });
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
              (!issueAutoFixDevices(item, environmentId).length ||
                issueAutoFixDevices(item, environmentId).includes(environmentId)),
          ),
        );
    });
    return () => controller.abort();
  }, [registry, listRules, environmentId, projectId, scope, m]);
  const defaults = m(msg("Project defaults"));
  return (
    <Container title={m(msg("Auto-Fix selected"))} close={close}>
      {rules.length ? (
        <Section separated>
          <Picker
            label={m(msg("Saved rule"))}
            value={rule?.name ?? defaults}
            options={[
              { id: "", title: defaults, selected: !rule },
              ...rules.map(({ id, name }) => ({ id, title: name, selected: id === rule?.id })),
            ]}
            onSelect={(id) => {
              const selected = rules.find((item) => item.id === id);
              setLaunch(selectionOptions(selected ?? null));
            }}
          />
        </Section>
      ) : null}
      <LaunchOptions
        quick
        ui={ui}
        m={m}
        options={launch}
        update={update}
        {...(chosen ?? first)}
        devices={devices}
      />
      {!chosen && (
        <Note tone="danger">
          {m(msg("Choose a device with the same repository and permission to start fixes."))}
        </Note>
      )}
      <Section separated>
        <Toggle
          title={m(msg("Open pull request"))}
          value={workflow.openPr}
          onChange={(openPr) => updateWorkflow({ openPr })}
        />
        <Toggle
          title={m(msg("Auto-merge on CI pass"))}
          value={workflow.yoloMode || workflow.autoMergeOnCiPass}
          disabled={workflow.yoloMode || !workflow.openPr}
          onChange={(autoMergeOnCiPass) => updateWorkflow({ autoMergeOnCiPass })}
        />
        <Toggle
          title={m(msg("Delete worktree after merge"))}
          value={workflow.yoloMode || workflow.deleteWorktreeOnMerge}
          disabled={workflow.yoloMode || !workflow.openPr}
          onChange={(deleteWorktreeOnMerge) => updateWorkflow({ deleteWorktreeOnMerge })}
        />
      </Section>
      {error ? <Note tone="danger">{error}</Note> : null}
      <Actions>
        <Button tone="text" label={m(msg("Cancel"))} onPress={close} />
        <Button
          tone="primary"
          disabled={!chosen}
          label={m(msg`Start Auto-Fix (${{ count }})`)}
          onPress={() => {
            close();
            void start(launch).then((message) => alert(m(msg("Issue Auto-Fix")), message));
          }}
        />
      </Actions>
    </Container>
  );
}
