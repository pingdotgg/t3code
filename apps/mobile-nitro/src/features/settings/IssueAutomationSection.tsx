import { useAtomValue } from "@effect/atom-react";
import { availableIssueAutomationContainers } from "@t3tools/client-runtime/state/issue-trackers";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  IssueAutomationOption,
  IssueAutomationRule,
  IssueTrackerKind,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { issueTrackerEnvironment, useSourceControlQuery } from "../../state/sourceControl.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption } from "../../ui/uikit.ts";
import { FieldRow, Note, ToggleRow } from "./controls.tsx";

type Container = NonNullable<StandaloneIssueTrackerDescriptor["automationContainer"]>;

export function IssueAutomationSection(props: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerKind;
  readonly container: Container;
  readonly canWrite: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, tracker, container } = props;
  const overview = useSourceControlQuery(
    issueTrackerEnvironment.automation({ environmentId, input: {} }),
  );
  const canSave = useAtomValue(
    issueTrackerEnvironment.saveAutomation.permissionAtom(environmentId),
  );
  const allowed = props.canWrite && canSave;
  const [draft, setDraft] = useState<IssueAutomationRule | null>(null);
  const rules = (overview.data?.rules ?? []).filter((rule) => rule.tracker === tracker);
  const [adding, setAdding] = useState(false);
  const team = container === "team";
  const addLabel = team ? m(msg("Add team")) : m(msg("Add board"));
  const select = (option: IssueAutomationOption, workspace: string) => {
    setDraft({
      id: randomUUID(),
      enabled: true,
      tracker,
      workspace,
      containerId: option.id,
      containerName: option.name,
      mappings: {},
    });
    setAdding(false);
  };
  return (
    <>
      <GroupedSection
        title={team ? m(msg("Teams")) : m(msg("Boards"))}
        footer={m(msg("Wake, snooze, or settle threads when a linked issue's status changes."))}
      >
        <GroupedRow
          title={addLabel}
          icon="plus"
          tint={theme.primary}
          disabled={!allowed || draft !== null || adding}
          onPress={() => setAdding(true)}
        />
        {overview.error !== null ? (
          <GroupedRow
            icon="arrow.clockwise"
            title={m(msg("Retry"))}
            subtitle={overview.error}
            onPress={overview.refresh}
          />
        ) : null}
      </GroupedSection>
      {adding && allowed ? (
        <ContainerPicker
          environmentId={environmentId}
          tracker={tracker}
          team={team}
          rules={rules}
          onSelect={select}
          onCancel={() => setAdding(false)}
        />
      ) : null}
      {draft === null ? null : (
        <RuleEditor
          key={draft.id}
          environmentId={environmentId}
          rule={draft}
          allowed={allowed}
          team={team}
          lastReadFailed={false}
          onDone={() => setDraft(null)}
        />
      )}
      {rules.map((rule) => (
        <RuleEditor
          key={`${rule.id}:${rule.generation ?? ""}`}
          environmentId={environmentId}
          rule={rule}
          allowed={allowed}
          team={team}
          lastReadFailed={
            overview.data?.status.some(
              (status) => status.ruleId === rule.id && status.error !== null,
            ) ?? false
          }
        />
      ))}
    </>
  );
}

function ContainerPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerKind;
  readonly team: boolean;
  readonly rules: ReadonlyArray<IssueAutomationRule>;
  readonly onSelect: (option: IssueAutomationOption, workspace: string) => void;
  readonly onCancel: () => void;
}) {
  const m = useMessages();
  const { environmentId, tracker, team, rules } = props;
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<{ readonly query: string; readonly cursor?: string }>({
    query: "",
  });
  const catalog = useSourceControlQuery(
    issueTrackerEnvironment.automationCatalog({
      environmentId,
      input: {
        tracker,
        ...(page.query ? { query: page.query } : {}),
        ...(page.cursor ? { cursor: page.cursor } : {}),
      },
    }),
  );
  const available = availableIssueAutomationContainers(catalog.data, rules);
  const next = catalog.data?.nextCursor ?? null;
  const changed = search.trim() !== page.query;
  const workspace = catalog.data?.workspace;
  return (
    <GroupedSection title={team ? m(msg("Add team")) : m(msg("Add board"))}>
      <FieldRow
        placeholder={team ? m(msg("Search teams")) : m(msg("Search boards"))}
        defaultValue=""
        onChange={setSearch}
      />
      <GroupedRow
        title={m(msg("Search"))}
        icon="magnifyingglass"
        disabled={!changed}
        onPress={() => setPage({ query: search.trim() })}
      />
      {catalog.error !== null ? (
        <GroupedRow
          title={m(msg("Retry"))}
          icon="arrow.clockwise"
          subtitle={catalog.error}
          onPress={catalog.refresh}
        />
      ) : null}
      {catalog.isPending ? <GroupedRow title={m(msg("Loading…"))} /> : null}
      {!changed && workspace !== undefined
        ? available.map((option) => (
            <GroupedRow
              key={option.id}
              title={option.name}
              onPress={() => props.onSelect(option, workspace)}
            />
          ))
        : null}
      {!changed && next !== null ? (
        <GroupedRow
          title={m(msg("Next page"))}
          onPress={() => setPage({ ...page, cursor: next })}
        />
      ) : null}
      {!changed && page.cursor !== undefined ? (
        <GroupedRow title={m(msg("First page"))} onPress={() => setPage({ query: page.query })} />
      ) : null}
      {!changed &&
      !catalog.isPending &&
      catalog.error === null &&
      available.length === 0 &&
      next === null ? (
        <GroupedRow title={team ? m(msg("No matching teams.")) : m(msg("No matching boards."))} />
      ) : null}
      <GroupedRow title={m(msg("Cancel"))} onPress={props.onCancel} />
    </GroupedSection>
  );
}

const bucketLabels = {
  wake: msg("Wake"),
  snooze: msg("Snooze"),
  settle: msg("Settle"),
};

function RuleEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly rule: IssueAutomationRule;
  readonly allowed: boolean;
  readonly team: boolean;
  readonly lastReadFailed: boolean;
  readonly onDone?: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, rule, onDone } = props;
  const workflow = useSourceControlQuery(
    issueTrackerEnvironment.automationCatalog({
      environmentId,
      input: { tracker: rule.tracker, containerId: rule.containerId },
    }),
  );
  const [mappings, setMappings] = useState(rule.mappings);
  const [enabled, setEnabled] = useState(rule.enabled);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const states = workflow.data?.states ?? [];
  const unsorted = states.filter((state) => mappings[state.id] === undefined);
  const otherWorkspace =
    workflow.data !== null &&
    workflow.data.workspace.toLowerCase() !== rule.workspace.toLowerCase();
  const dirty =
    onDone !== undefined ||
    enabled !== rule.enabled ||
    Object.keys(mappings).length !== Object.keys(rule.mappings).length ||
    Object.entries(mappings).some(([id, action]) => rule.mappings[id] !== action);
  const locked = !props.allowed || busy;
  const submit = async (remove: boolean) => {
    setBusy(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      issueTrackerEnvironment.saveAutomation,
      {
        environmentId,
        input: { id: rule.id, rule: remove ? null : { ...rule, enabled, mappings } },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (!AsyncResult.isFailure(result)) {
      onDone?.();
      return;
    }
    const error = squashAtomCommandFailure(result);
    setFailure(error instanceof Error ? error.message : mNow(msg("The rule could not be saved.")));
  };
  const addStatus = async (action: keyof typeof bucketLabels, label: string) => {
    const selected = await chooseOption(
      m(msg`Add a status to ${{ bucket: label }}`),
      unsorted.map((status) => ({ title: status.name, selected: false })),
    );
    const status = unsorted[selected];
    if (status !== undefined) setMappings((current) => ({ ...current, [status.id]: action }));
  };
  const removeStatus = (id: string) =>
    setMappings((current) =>
      Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)),
    );
  const error =
    failure ??
    workflow.error ??
    (otherWorkspace
      ? m(
          msg(
            "This rule belongs to another workspace. Add the team or board again to use it here.",
          ),
        )
      : props.lastReadFailed
        ? m(msg("The last status check failed. Threads were left as they are."))
        : null);
  return (
    <>
      <GroupedSection title={rule.containerName}>
        <ToggleRow
          title={m(msg("Enable rule"))}
          value={enabled}
          disabled={locked}
          onChange={setEnabled}
        />
        {(["wake", "snooze", "settle"] as const).flatMap((action) => {
          const label = m(bucketLabels[action]);
          return [
            <GroupedRow
              key={action}
              title={label}
              subtitle={m(msg`Add a status to ${{ bucket: label }}`)}
              icon="plus"
              disabled={locked || otherWorkspace || unsorted.length === 0}
              onPress={() => void addStatus(action, label)}
            />,
            ...Object.entries(mappings)
              .filter(([, mapped]) => mapped === action)
              .map(([id]) => {
                const name = states.find((status) => status.id === id)?.name ?? id;
                return (
                  <GroupedRow
                    key={id}
                    title={name}
                    subtitle={m(msg`Remove ${{ status: name }}`)}
                    icon="minus.circle"
                    disabled={locked}
                    onPress={() => removeStatus(id)}
                  />
                );
              }),
          ];
        })}
        {workflow.error !== null ? (
          <GroupedRow title={m(msg("Retry"))} icon="arrow.clockwise" onPress={workflow.refresh} />
        ) : null}
        {dirty ? (
          <GroupedRow
            title={m(msg("Save"))}
            icon="checkmark"
            tint={theme.primary}
            disabled={locked || (enabled && (workflow.data === null || otherWorkspace))}
            onPress={() => void submit(false)}
          />
        ) : null}
        {onDone !== undefined ? (
          <GroupedRow title={m(msg("Cancel"))} disabled={busy} onPress={onDone} />
        ) : dirty ? (
          <GroupedRow
            title={m(msg("Discard"))}
            disabled={busy}
            onPress={() => {
              setMappings(rule.mappings);
              setEnabled(rule.enabled);
              setFailure(null);
            }}
          />
        ) : null}
        {onDone === undefined ? (
          <GroupedRow
            title={props.team ? m(msg("Remove team")) : m(msg("Remove board"))}
            icon="trash"
            tint={theme.danger}
            disabled={locked}
            onPress={() => void submit(true)}
          />
        ) : null}
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </>
  );
}
