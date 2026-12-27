import { LaunchOptions } from "./LaunchOptions.tsx";
import { useAtomValue } from "@effect/atom-react";
import { providerFallbackDeviceKeyAtom } from "@t3tools/client-runtime/providerFallback";
import { runAtomCommand, atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useState } from "react";
import type { EditorParams, ScreenProps } from "./controls.ts";
import { ruleDraft, ruleForm, type Draft } from "./form.ts";

export function RuleEditor({
  ui,
  m,
  registry,
  commands,
  targets,
  projects,
  environmentId,
  rule,
  close,
}: ScreenProps & EditorParams & { close: () => void }) {
  const { Page, Section, Field, Toggle, Picker, Note, Button } = ui;
  const deviceId = useAtomValue(providerFallbackDeviceKeyAtom(environmentId));
  const permitted = useAtomValue(commands.upsertRule.permissionAtom(environmentId));
  const choices = projects.filter(
    (p) =>
      p.environmentId === environmentId &&
      (!p.archivedAt || p.id === rule?.projectId) &&
      !p.isScratch,
  );
  const [draft, setDraft] = useState(() =>
    ruleDraft(rule, choices.length === 1 ? choices[0]!.id : null, deviceId),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { matcher, dedupe, modelPolicy, workflow, allowedEnvironmentIds } = draft;
  const { input, problem, regex } = ruleForm(draft);
  const host = targets.find(
    (t) =>
      t.environmentId === environmentId && t.serverConfig.environment.capabilities.issueAutoFix,
  );
  const targetIds = [
    ...new Set([...targets.map((t) => t.environmentId), ...allowedEnvironmentIds]),
  ];
  const project = choices.find((p) => p.id === draft.projectId);
  const update = (patch: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };
  const match = (patch: Partial<Draft["matcher"]>) => update({ matcher: { ...matcher, ...patch } });
  const duplicate = (patch: Partial<Draft["dedupe"]>) =>
    update({ dedupe: { ...dedupe, ...patch } });
  const policy = (patch: Partial<Draft["modelPolicy"]>) =>
    update({ modelPolicy: { ...modelPolicy, ...patch } });
  const flow = (patch: Partial<Draft["workflow"]>) =>
    update({ workflow: { ...workflow, ...patch } });
  const save = async () => {
    if (!input || !permitted || !project || saving || !host) return;
    setSaving(true);
    const result = await runAtomCommand(registry, commands.upsertRule, { environmentId, input });
    if (result._tag === "Success") close();
    else {
      setSaving(false);
      setError(atomCommandFailureMessage(result, m));
    }
  };
  function picker<T extends string>(
    label: string,
    value: T,
    labels: Record<T, string>,
    select: (selected: T) => void,
  ) {
    const ids = Object.keys(labels) as T[];
    return (
      <Picker
        label={label}
        value={labels[value]}
        options={ids.map((id) => ({ id, title: labels[id], selected: id === value }))}
        onSelect={(key) => {
          const id = ids.find((item) => item === key);
          if (id) select(id);
        }}
      />
    );
  }
  return (
    <Page>
      <Section
        title={m(msg("Basics"))}
        separated
        footer={m(msg("An enabled rule with no filters can start a fix for every open issue."))}
      >
        <Field label={m(msg("Name"))} value={draft.name} onChange={(name) => update({ name })} />
        <Picker
          label={m(msg("Project"))}
          value={project?.title ?? rule?.projectId ?? m(msg("Choose a project"))}
          options={
            rule
              ? []
              : choices.map((p) => ({
                  id: p.id,
                  title: p.title,
                  selected: p.id === draft.projectId,
                }))
          }
          onSelect={(id) => update({ projectId: choices.find((p) => p.id === id)?.id ?? null })}
        />
        <Field
          label={m(msg("Issue scope (optional)"))}
          value={draft.scope}
          onChange={(scope) => update({ scope })}
        />
        <Toggle
          title={m(msg("Enabled"))}
          value={draft.enabled}
          onChange={(enabled) => update({ enabled })}
        />
        <Field
          kind="integer"
          label={m(msg("Debounce in seconds (5–600)"))}
          value={draft.debounceSeconds}
          onChange={(debounceSeconds) => update({ debounceSeconds })}
        />
        <Field
          kind="integer"
          label={m(msg("Poll interval in seconds (10–3600)"))}
          value={draft.pollIntervalSeconds}
          onChange={(pollIntervalSeconds) => update({ pollIntervalSeconds })}
        />
      </Section>
      <LaunchOptions
        ui={ui}
        m={m}
        options={draft}
        update={update}
        environmentId={environmentId}
        projectId={draft.projectId}
        devices={targets}
      />
      {allowedEnvironmentIds.length > 0 &&
        !draft.defaultEnvironmentId &&
        !draft.fallbackEnvironmentIds.length && (
          <Section title={m(msg("Allowed devices"))} separated>
            {targetIds.map((id) => (
              <Toggle
                key={id}
                title={targets.find((t) => t.environmentId === id)?.label ?? id}
                value={allowedEnvironmentIds.includes(id)}
                onChange={(on) =>
                  update({
                    allowedEnvironmentIds: on
                      ? [...allowedEnvironmentIds, id]
                      : allowedEnvironmentIds.filter((item) => item !== id),
                  })
                }
              />
            ))}
          </Section>
        )}
      <Section
        title={m(msg("Match issues"))}
        separated
        problem={problem && regex ? m(problem) : undefined}
        footer={m(
          msg(
            "Separate prefixes, labels and authors with commas. Regular expressions use RE2 syntax.",
          ),
        )}
      >
        <Field
          label={m(msg("Title prefixes"))}
          value={matcher.titlePrefixes}
          onChange={(titlePrefixes) => match({ titlePrefixes })}
        />
        <Toggle
          title={m(msg("Case sensitive"))}
          value={matcher.caseSensitive}
          onChange={(caseSensitive) => match({ caseSensitive })}
        />
        <Field
          label={m(msg("Title regex"))}
          value={matcher.titleRegex}
          onChange={(titleRegex) => match({ titleRegex })}
        />
        <Field
          label={m(msg("Body regex"))}
          value={matcher.bodyRegex}
          onChange={(bodyRegex) => match({ bodyRegex })}
        />
        <Field
          label={m(msg("Required labels"))}
          value={matcher.requiredLabels}
          onChange={(requiredLabels) => match({ requiredLabels })}
        />
        <Field
          label={m(msg("Excluded labels"))}
          value={matcher.excludedLabels}
          onChange={(excludedLabels) => match({ excludedLabels })}
        />
        <Field
          label={m(msg("Allowed authors"))}
          value={matcher.authors}
          onChange={(authors) => match({ authors })}
        />
        <Toggle
          title={m(msg("Exclude pull requests"))}
          value={matcher.excludePullRequests}
          onChange={(excludePullRequests) => match({ excludePullRequests })}
        />
      </Section>
      <Section title={m(msg("Deduplication"))} separated>
        <Toggle
          title={m(msg("Check open threads"))}
          value={dedupe.checkOpenThreads}
          onChange={(checkOpenThreads) => duplicate({ checkOpenThreads })}
        />
        <Toggle
          title={m(msg("Check open issues"))}
          value={dedupe.checkOpenIssues}
          onChange={(checkOpenIssues) => duplicate({ checkOpenIssues })}
        />
        <Field
          kind="decimal"
          label={m(msg("Similarity threshold (0.3–1.0)"))}
          value={dedupe.similarityThreshold}
          onChange={(similarityThreshold) => duplicate({ similarityThreshold })}
        />
        <Toggle
          title={m(msg("Comment on duplicates"))}
          value={dedupe.commentOnDuplicate}
          onChange={(commentOnDuplicate) => duplicate({ commentOnDuplicate })}
        />
        <Field
          kind="integer"
          label={m(msg("Cooldown in minutes (0–10080)"))}
          value={dedupe.cooldownMinutes}
          onChange={(cooldownMinutes) => duplicate({ cooldownMinutes })}
        />
        <Field
          kind="integer"
          label={m(msg("Max concurrent runs (1–10)"))}
          value={dedupe.maxConcurrentRuns}
          onChange={(maxConcurrentRuns) => duplicate({ maxConcurrentRuns })}
        />
      </Section>
      {!workflow.yoloMode && (
        <Section title={m(msg("Runtime"))} separated>
          {picker(
            m(msg("Runtime mode")),
            modelPolicy.runtimeMode,
            {
              "approval-required": m(msg("Approval required")),
              "auto-accept-edits": m(msg("Auto-accept edits")),
              auto: m(msg("Auto")),
              "full-access": m(msg("Full access")),
            },
            (runtimeMode) => policy({ runtimeMode }),
          )}
          {picker(
            m(msg("Interaction mode")),
            modelPolicy.interactionMode,
            { default: m(msg("Default")), plan: m(msg("Plan")) },
            (interactionMode) => policy({ interactionMode }),
          )}
        </Section>
      )}
      <Section title={m(msg("Workflow"))} separated>
        <Field
          label={m(msg("Base branch"))}
          value={workflow.baseBranch}
          onChange={(baseBranch) => flow({ baseBranch })}
        />
        <Field
          label={m(msg("Branch prefix"))}
          value={workflow.branchPrefix}
          onChange={(branchPrefix) => flow({ branchPrefix })}
        />
        <Toggle
          title={m(msg("Open pull request"))}
          value={workflow.openPr}
          onChange={(openPr) => flow({ openPr })}
        />
        <Toggle
          title={m(msg("Enable PR Auto-Fix CI"))}
          value={workflow.enablePrAutoFixCi}
          onChange={(enablePrAutoFixCi) => flow({ enablePrAutoFixCi })}
        />
        <Toggle
          title={m(msg("Auto-merge on CI pass"))}
          value={workflow.yoloMode || workflow.autoMergeOnCiPass}
          disabled={workflow.yoloMode || !workflow.openPr}
          onChange={(autoMergeOnCiPass) => flow({ autoMergeOnCiPass })}
        />
        {picker(
          m(msg("Merge method")),
          workflow.mergeMethod,
          { squash: m(msg("Squash")), merge: m(msg("Merge")), rebase: m(msg("Rebase")) },
          (mergeMethod) => flow({ mergeMethod }),
        )}
        <Toggle
          title={m(msg("Delete branch on merge"))}
          value={workflow.deleteBranchOnMerge}
          onChange={(deleteBranchOnMerge) => flow({ deleteBranchOnMerge })}
        />
        <Toggle
          title={m(msg("Delete worktree after merge"))}
          value={workflow.yoloMode || workflow.deleteWorktreeOnMerge}
          disabled={workflow.yoloMode || !workflow.openPr}
          onChange={(deleteWorktreeOnMerge) => flow({ deleteWorktreeOnMerge })}
        />
        <Toggle
          title={m(msg("Close issue on merge"))}
          value={workflow.yoloMode || workflow.closeIssueOnMerge}
          disabled={workflow.yoloMode || !workflow.openPr}
          onChange={(closeIssueOnMerge) => flow({ closeIssueOnMerge })}
        />
        <Field
          kind="multiline"
          label={m(msg("Extra instructions"))}
          value={workflow.extraInstructions}
          onChange={(extraInstructions) => flow({ extraInstructions })}
        />
      </Section>
      {!permitted || !host ? (
        <Note tone="danger">{m(msg("Reconnect with permission to manage rules."))}</Note>
      ) : !choices.length ? (
        <Note tone="danger">{m(msg("Add a project to this environment first."))}</Note>
      ) : problem ? (
        <Note tone="danger">{m(problem)}</Note>
      ) : error ? (
        <Note tone="danger">{error}</Note>
      ) : null}
      <Button
        fullWidth
        tone="primary"
        label={saving ? m(msg("Saving…")) : m(msg("Save rule"))}
        disabled={!input || !permitted || !project || !host || saving}
        onPress={() => void save()}
      />
    </Page>
  );
}
