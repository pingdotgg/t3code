import { issueAutoFixDevices } from "@t3tools/contracts/issueAutoFix";
import { useAtomValue } from "@effect/atom-react";
import {
  effectiveProviderFallbackPolicy,
  sameModelTarget,
} from "@t3tools/client-runtime/providerFallback";
import {
  runAtomCommand,
  atomCommandFailureMessage,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueAutoFixListRulesInput,
  IssueAutoFixRule,
  IssueAutoFixRun,
  IssueAutoFixRunStatus,
  IssueAutoFixMatchesResult,
  IssueAutoFixTestMatchResult,
} from "@t3tools/contracts/issueAutoFix";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { msg, type M } from "gt-i18n";
import { useEffect, useState } from "react";
import type { EditorParams, ScreenProps, TestParams } from "./controls.ts";
import { queueSummary } from "./selection.ts";

type Props = ScreenProps & {
  focused: boolean;
  edit: (params: EditorParams) => void;
  test: (params: TestParams) => void;
  thread: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    title: string,
    subtitle: string,
  ) => void;
  pullRequest: (environmentId: EnvironmentId, pr: PullRequestRef, title: string) => void;
  confirmDelete: (name: string, remove: () => void) => void;
  alert: (title: string, message: string) => void;
};
const statuses: Record<IssueAutoFixRunStatus, string> = {
  queued: msg("Queued"),
  launching: msg("Launching"),
  linking: msg("Linking"),
  running: msg("Running"),
  pr_open: msg("PR open"),
  ci_watching: msg("Watching CI"),
  duplicate: msg("Duplicate"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  completed: msg("Completed"),
  merged: msg("Merged"),
  closed: msg("Closed"),
};
const issueKey = (key: string) => (/^\d+$/.test(key) ? "#" + key : key);
const active = (run: IssueAutoFixRun) =>
  ["queued", "launching", "linking", "running", "pr_open", "ci_watching"].includes(run.status);

function summary(
  { matcher, workflow, debounceSeconds, modelPolicy, scope }: IssueAutoFixRule,
  m: M,
) {
  return [
    scope,
    matcher.titlePrefixes.length
      ? m(msg`Prefixes: ${{ prefixes: matcher.titlePrefixes.join(", ") }}`)
      : null,
    matcher.titleRegex ? m(msg`Title regex: ${{ pattern: matcher.titleRegex }}`) : null,
    matcher.bodyRegex ? m(msg`Body regex: ${{ pattern: matcher.bodyRegex }}`) : null,
    matcher.requiredLabels.length
      ? m(msg`Required: ${{ labels: matcher.requiredLabels.join(", ") }}`)
      : null,
    matcher.excludedLabels.length
      ? m(msg`Excluded: ${{ labels: matcher.excludedLabels.join(", ") }}`)
      : null,
    matcher.authors.length ? m(msg`Authors: ${{ authors: matcher.authors.join(", ") }}`) : null,
    m(msg`Debounce: ${{ seconds: debounceSeconds }}s`),
    modelPolicy.useProviderFallbackTiers
      ? m(msg("Fallback tiers on"))
      : m(msg("Fallback tiers off")),
    modelPolicy.fallbackModelSelection?.model,
    workflow.goalMode && m(msg("Goal mode")),
    workflow.yoloMode && m(msg("YOLO mode")),
    workflow.yoloMode || workflow.autoMergeOnCiPass
      ? m(msg("Auto-merge on"))
      : m(msg("Auto-merge off")),
    workflow.yoloMode || workflow.deleteWorktreeOnMerge
      ? m(msg("Delete worktree after merge"))
      : m(msg("Keep worktree after merge")),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function Management(props: Props) {
  const {
    targets,
    ui: { Page, Note },
    m,
  } = props;
  const [selected, select] = useState<EnvironmentId | null>(
    () =>
      targets.find((t) => t.serverConfig.environment.capabilities.issueAutoFix)?.environmentId ??
      null,
  );
  const target = targets.find((t) => t.environmentId === selected) ?? targets[0];
  if (!target)
    return (
      <Page>
        <Note>{m(msg("Connect an environment to manage Issue Auto-Fix."))}</Note>
      </Page>
    );
  return <EnvironmentRules key={target.environmentId} {...props} target={target} select={select} />;
}

type AutomationData = {
  rules: readonly IssueAutoFixRule[];
  runs: readonly IssueAutoFixRun[];
};

export function watchAutomation(
  registry: ScreenProps["registry"],
  commands: {
    listRules: Pick<ScreenProps["commands"]["listRules"], "label" | "run">;
    listRuns: Pick<ScreenProps["commands"]["listRuns"], "label" | "run">;
  },
  request: { environmentId: EnvironmentId; input: typeof IssueAutoFixListRulesInput.Type },
  m: M,
  onData: (data: AutomationData) => void,
  onError: (message: string | null) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const load = async () => {
    const [rules, runs] = await Promise.all([
      runAtomCommand(registry, commands.listRules, request, { signal }),
      runAtomCommand(
        registry,
        commands.listRuns,
        { environmentId: request.environmentId, input: { limit: 100 } },
        { signal },
      ),
    ]);
    if (signal.aborted) return;
    if (rules._tag === "Failure") onError(atomCommandFailureMessage(rules, m));
    else if (runs._tag === "Failure") onError(atomCommandFailureMessage(runs, m));
    else {
      onData({ rules: rules.value.rules, runs: runs.value.runs });
      onError(null);
    }
    const busy = runs._tag === "Success" && runs.value.runs.some(active);
    timer = setTimeout(() => void load(), busy ? 15_000 : 60_000);
  };
  void load();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

function EnvironmentRules(
  props: Props & {
    target: ScreenProps["targets"][number];
    select: (environmentId: EnvironmentId) => void;
  },
) {
  const {
    commands,
    registry,
    focused,
    target,
    targets,
    m,
    projects,
    ui: { Page, Section, Card, Actions, Button, Toggle, Picker, Note, Title, Badge },
  } = props;
  const { environmentId } = target;
  const supported = target.serverConfig.environment.capabilities.issueAutoFix === true;
  const read = useAtomValue(commands.listRules.permissionAtom(environmentId));
  const operate = useAtomValue(commands.upsertRule.permissionAtom(environmentId));
  const [data, setData] = useState<AutomationData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [request, setRequest] = useState({ environmentId, input: {} });
  const refresh = () => setRequest((current) => ({ ...current }));
  const [limit, setLimit] = useState(10);
  // Restart both reads on refresh and cancel the previous poll when the screen loses focus.
  useEffect(() => {
    if (!read || !focused || !supported) return;
    return watchAutomation(registry, commands, request, m, setData, setError);
  }, [read, focused, supported, registry, commands, request, m]);
  const act = async <T,>(
    request: Promise<AtomCommandResult<T, unknown>>,
    success?: (value: T) => void,
  ) => {
    setBusy(true);
    const result = await request;
    setBusy(false);
    if (result._tag === "Failure")
      props.alert(m(msg("Issue Auto-Fix")), atomCommandFailureMessage(result, m));
    else success?.(result.value);
    refresh();
  };
  const projectTitle = (id: string) =>
    projects.find((p) => p.environmentId === environmentId && p.id === id)?.title ?? id;
  const runs = data?.runs ?? [];
  const ordered = [...runs.filter(active), ...runs.filter((run) => !active(run))];
  return (
    <Page>
      <Section>
        <Picker
          label={m(msg("Environment"))}
          value={target.label}
          options={targets.map((t) => ({
            id: t.environmentId,
            title: t.label,
            selected: t.environmentId === environmentId,
          }))}
          onSelect={(id) => {
            const t = targets.find((t) => t.environmentId === id);
            if (t) props.select(t.environmentId);
          }}
        />
      </Section>
      {!supported ? (
        <Note>{m(msg("Update this environment to use Issue Auto-Fix."))}</Note>
      ) : !read ? (
        <Note>{m(msg("Read access is required to view rules and runs."))}</Note>
      ) : (
        <>
          <Actions>
            {operate ? (
              <Button
                label={m(msg("New rule"))}
                tone="primary"
                disabled={busy}
                onPress={() => props.edit({ environmentId, rule: null })}
              />
            ) : null}
            <Button label={m(msg("Refresh"))} disabled={busy} onPress={refresh} />
          </Actions>
          {error ? <Note tone="danger">{error}</Note> : null}
          {!data && !error ? <Note>{m(msg("Loading rules and runs…"))}</Note> : null}
          {data?.rules.length === 0 ? (
            <Note>{m(msg("No rules yet. Create one to watch for new issues."))}</Note>
          ) : null}
          {data?.rules.map((rule) => {
            const ids = issueAutoFixDevices(rule, environmentId);
            const enabledHere = !ids.length || ids.includes(environmentId);
            const input = { ruleId: rule.id };
            return (
              <Section key={"rule:" + rule.id} title={projectTitle(rule.projectId)}>
                <Toggle
                  title={rule.name}
                  value={rule.enabled}
                  disabled={!operate || busy}
                  onChange={(enabled) =>
                    void act(
                      runAtomCommand(registry, commands.setRuleEnabled, {
                        environmentId,
                        input: { ...input, enabled },
                      }),
                    )
                  }
                />
                <Card>
                  <Badge>
                    {ids.length
                      ? ids
                          .map((id) => targets.find((t) => t.environmentId === id)?.label ?? id)
                          .join(", ")
                      : m(msg("All environments"))}
                  </Badge>
                  <Note>{summary(rule, m)}</Note>
                  <Actions>
                    <Button
                      label={m(msg("Test"))}
                      disabled={busy}
                      onPress={() => props.test({ environmentId, ...input })}
                    />
                    {operate ? (
                      <Button
                        label={m(msg("Run now"))}
                        disabled={busy || !rule.enabled || !enabledHere}
                        onPress={() =>
                          void act(
                            runAtomCommand(registry, commands.triggerRuleNow, {
                              environmentId,
                              input,
                            }),
                            (result) => props.alert(rule.name, queueSummary(result.runs, m)),
                          )
                        }
                      />
                    ) : null}
                    {operate ? (
                      <Button
                        tone="text"
                        label={m(msg("Edit"))}
                        disabled={busy}
                        onPress={() => props.edit({ environmentId, rule })}
                      />
                    ) : null}
                    {operate ? (
                      <Button
                        tone="danger"
                        label={m(msg("Delete"))}
                        disabled={busy}
                        onPress={() =>
                          props.confirmDelete(
                            rule.name,
                            () =>
                              void act(
                                runAtomCommand(registry, commands.deleteRule, {
                                  environmentId,
                                  input,
                                }),
                              ),
                          )
                        }
                      />
                    ) : null}
                  </Actions>
                </Card>
              </Section>
            );
          })}
          {data ? <Title>{m(msg("Recent runs"))}</Title> : null}
          {data && !runs.length ? <Note>{m(msg("No recent runs."))}</Note> : null}
          {ordered.slice(0, limit).map((run) => {
            const { threadId, pullRequest, modelSelection } = run;
            const rule = data?.rules.find((item) => item.id === run.ruleId);
            const policy = effectiveProviderFallbackPolicy(
              target.serverConfig.settings,
              rule?.modelPolicy.deviceId,
            );
            const tier =
              policy.enabled && (rule?.modelPolicy.useProviderFallbackTiers ?? run.ruleId === null)
                ? policy.order.findIndex((model) => sameModelTarget(model, modelSelection))
                : -1;
            const input = { runId: run.id };
            const cancel = active(run);
            return (
              <Section key={"run:" + run.id} title={projectTitle(run.projectId)}>
                <Card>
                  <Badge>{m(statuses[run.status])}</Badge>
                  <Title
                    onPress={
                      threadId
                        ? () =>
                            props.thread(
                              environmentId,
                              threadId,
                              run.title,
                              projectTitle(run.projectId),
                            )
                        : undefined
                    }
                  >
                    {[run.issue.scope, issueKey(run.issue.key), run.title].join(" · ")}
                  </Title>
                  {modelSelection ? (
                    <Note>
                      {[
                        modelSelection.instanceId,
                        modelSelection.model,
                        tier >= 0 ? m(msg`Current tier ${{ tier: tier + 1 }}`) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Note>
                  ) : null}
                  {run.duplicateOfIssueKey ? (
                    <Note>
                      {m(msg`Duplicate of ${{ issue: issueKey(run.duplicateOfIssueKey) }}`)}
                    </Note>
                  ) : null}
                  {run.error ? <Note tone="danger">{run.error}</Note> : null}
                  <Actions>
                    {pullRequest ? (
                      <Button
                        label={m(msg`PR #${{ number: pullRequest.number }}`)}
                        onPress={() => props.pullRequest(environmentId, pullRequest, run.title)}
                      />
                    ) : null}
                    {operate ? (
                      <Button
                        label={cancel ? m(msg("Cancel")) : m(msg("Retry"))}
                        disabled={busy}
                        onPress={() =>
                          void act(
                            runAtomCommand(
                              registry,
                              cancel ? commands.cancelRun : commands.retryRun,
                              { environmentId, input },
                            ),
                          )
                        }
                      />
                    ) : null}
                  </Actions>
                </Card>
              </Section>
            );
          })}
          {ordered.length > limit ? (
            <Button
              label={m(msg("Show more runs"))}
              onPress={() => setLimit((value) => value + 10)}
            />
          ) : null}
        </>
      )}
    </Page>
  );
}

function matchLabel(match: IssueAutoFixTestMatchResult, m: M) {
  if (!match.matched) return m(msg("Unmatched · Filters did not match"));
  if (match.duplicateOfIssueKey)
    return m(msg`Duplicate of ${{ issue: issueKey(match.duplicateOfIssueKey) }}`);
  if (match.duplicateOfThreadId) return m(msg("Duplicate · Open thread"));
  if (match.cooldown) return m(msg("Unmatched · Cooldown"));
  return m(msg("Matched"));
}

export function TestMatches({
  ui: { Page, Section, Card, Title, Badge, Note, Button },
  commands,
  registry,
  m,
  environmentId,
  ruleId,
}: ScreenProps & TestParams) {
  const read = useAtomValue(commands.testMatch.permissionAtom(environmentId));
  const [result, setResult] = useState<typeof IssueAutoFixMatchesResult.Type | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(20);
  // Test against current open issues and interrupt the read when leaving the preview.
  useEffect(() => {
    if (!read) return;
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      commands.testMatch,
      { environmentId, input: { ruleId } },
      { signal: controller.signal },
    ).then((response) => {
      if (controller.signal.aborted) return;
      if (response._tag === "Failure") setError(atomCommandFailureMessage(response, m));
      else setResult(response.value);
    });
    return () => controller.abort();
  }, [registry, commands, environmentId, ruleId, m, read]);
  if (!read)
    return (
      <Page>
        <Note>{m(msg("Read access is required to test a rule."))}</Note>
      </Page>
    );
  return (
    <Page>
      {error ? (
        <Note tone="danger">{error}</Note>
      ) : !result ? (
        <Note>{m(msg("Testing open issues…"))}</Note>
      ) : null}
      {result && !result.environmentAllowed ? (
        <Note tone="danger">
          {m(msg("This host is excluded or waiting for a higher priority device."))}
        </Note>
      ) : null}
      {result?.matches.length === 0 ? <Note>{m(msg("No open issues."))}</Note> : null}
      {result?.matches.slice(0, limit).map((match) => (
        <Section key={JSON.stringify(match.issue)}>
          <Card>
            <Badge>{matchLabel(match, m)}</Badge>
            <Title>{[match.issue.scope, issueKey(match.issue.key), match.title].join(" · ")}</Title>
          </Card>
        </Section>
      ))}
      {result && result.matches.length > limit ? (
        <Button
          label={m(msg("Show more issues"))}
          onPress={() => setLimit((value) => value + 20)}
        />
      ) : null}
    </Page>
  );
}
