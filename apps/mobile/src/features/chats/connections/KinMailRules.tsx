import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { kinFailureText } from "@t3tools/client-runtime/kin/kinAnswers";
import { kinListSend } from "@t3tools/client-runtime/kin/kinLists";
import {
  KIN_MAIL_RULES as COPY,
  KIN_MAIL_RULES_IDLE,
  KIN_MAIL_RULE_HISTORY_IDLE,
  kinMailRuleActions,
  kinMailRuleHistoryRows,
  kinMailRulePageView,
  kinMailRulePermissions,
  kinMailRulePreviewView,
  kinMailRuleResumeSend,
  kinMailRuleRowView,
  kinMailRuleRunNowAnswer,
  kinMailRuleSetLimitSend,
  kinMailRulesRead,
  type KinMailRuleLead,
  type KinMailRuleLineView,
  kinMailRuleList,
  KIN_MAIL_RULE_LIST as LIST,
} from "@t3tools/client-runtime/kin/kinMailRules";
import type {
  EnvironmentId,
  KinAgentId,
  KinConnectionId,
  KinLeadsListResult,
  KinMailRule,
  KinOrgId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../../lib/clock";
import { uuidv4 } from "../../../lib/uuid";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsRow } from "../../settings/components/SettingsRow";
import { KinFoldSection, KinWorkLoading } from "../components/KinWorkPieces";
import { kinClient, retryKinAccess } from "../state/kinClient";
import { kinHostConnected } from "../state/useKinHost";
import { kinMailRulePhoneLines, kinPhoneBreakable } from "./kinMailRuleText";
import {
  decodeConnectionId,
  decodeConnectionsTarget,
  KinConnectionsMissing,
  type KinConnectionsParams,
} from "./kinConnectionTarget";

type Target = { readonly environmentId: EnvironmentId; readonly orgId: KinOrgId };
export type KinMailRuleParams = KinConnectionsParams & {
  readonly connectionId: string;
  readonly ruleId: string;
  /** Opened from a mailbox's Removed group: read from the removed list, and read-only. */
  readonly removed?: boolean;
};

const HISTORY_FIRST = 20;
const NO_LEADS: Atom.Atom<AsyncResult.AsyncResult<KinLeadsListResult, unknown>> = Atom.make(
  AsyncResult.initial(),
);

const breakable = kinPhoneBreakable;

function useMailRulePermissions(environmentId: EnvironmentId) {
  const list = useAtomValue(kinClient.mailRulesList.permissionStateAtom(environmentId));
  const can = kinMailRulePermissions({
    list,
    pause: useAtomValue(kinClient.mailRulePause.permissionAtom(environmentId)),
    resume: useAtomValue(kinClient.mailRuleResume.permissionAtom(environmentId)),
    remove: useAtomValue(kinClient.mailRuleRemove.permissionAtom(environmentId)),
    history: useAtomValue(kinClient.mailRuleHistoryRead.permissionAtom(environmentId)),
    preview: useAtomValue(kinClient.mailRulePreview.permissionAtom(environmentId)),
    runNow: useAtomValue(kinClient.mailRuleRunNow.permissionAtom(environmentId)),
    setLimit: useAtomValue(kinClient.mailRuleSetLimit.permissionAtom(environmentId)),
  });
  return { list, can };
}

function useMailRuleLeads(target: Target, ready: boolean): ReadonlyArray<KinMailRuleLead> {
  const result = useAtomValue(ready ? kinClient.agents(target) : NO_LEADS);
  return Option.getOrNull(AsyncResult.value(result))?.leads ?? [];
}

/**
 * One company's rules, or one mailbox's, with the block's state. `removed` reads the ones removed
 * in the last 30 days instead, and only while `wanted`.
 */
function useMailRules(
  target: Target,
  connectionId: string | undefined,
  options: { readonly removed?: boolean; readonly wanted?: boolean } = {},
) {
  const { list, can } = useMailRulePermissions(target.environmentId);
  const removed = options.removed === true ? { removed: true as const } : {};
  const listAtom = kinClient.mailRules({
    environmentId: target.environmentId,
    input:
      connectionId === undefined
        ? { orgId: target.orgId, ...removed }
        : { orgId: target.orgId, connectionId, ...removed },
  });
  const result = useAtomValue(
    can.ready && options.wanted !== false ? listAtom : KIN_MAIL_RULES_IDLE,
  );
  const reload = useAtomRefresh(listAtom);
  const leads = useMailRuleLeads(target, can.ready);
  return { block: kinMailRulesRead(list, result), can, reload, leads };
}

function RuleRows(props: {
  readonly target: Target;
  readonly rules: ReadonlyArray<KinMailRule>;
  readonly leads: ReadonlyArray<KinMailRuleLead>;
  readonly removed?: boolean;
  /** Every mailbox's rules in one list say whose each is. */
  readonly mailboxName?: (connectionId: string) => string;
}) {
  const navigation = useNavigation();
  const now = useNowMinuteMs();
  return (
    <>
      {props.rules.map((rule) => {
        const row = kinMailRuleRowView(rule, { leads: props.leads, now });
        return (
          <ListRow
            key={rule.ruleId}
            label={breakable(row.title)}
            description={
              props.mailboxName === undefined
                ? kinMailRulePhoneLines(row)
                : `${props.mailboxName(rule.connectionId)}\n${kinMailRulePhoneLines(row)}`
            }
            {...(row.state.tone === "ok" ? {} : { detail: row.state.label })}
            onPress={() =>
              navigation.navigate("KinMailRule", {
                environmentId: props.target.environmentId,
                orgId: props.target.orgId,
                connectionId: rule.connectionId,
                ruleId: rule.ruleId,
                ...(props.removed === true ? { removed: true } : {}),
              })
            }
          />
        );
      })}
    </>
  );
}

/** A company mailbox's Rules on its Connection screen; absent for a teammate or an older host. */
export function KinMailRulesSection(props: Target & { readonly connectionId: string }) {
  const { block, reload, leads } = useMailRules(props, props.connectionId);
  // Removed rules are read only while their group is open, never on every screen load.
  const [showRemoved, setShowRemoved] = useState(false);
  const removed = useMailRules(props, props.connectionId, { removed: true, wanted: showRemoved });
  if (block._tag === "absent") return null;
  const listed = block._tag === "ready" || block._tag === "empty";
  return (
    <>
      <ListSection
        title={COPY.title}
        footer={block._tag === "empty" ? COPY.empty : COPY.description}
      >
        {block._tag === "loading" ? (
          <KinWorkLoading label={COPY.loading} />
        ) : block._tag === "failed" ? (
          <ListActionRow label={block.text} tone="danger" onPress={reload} />
        ) : block._tag === "empty" ? (
          <View className="bg-grouped-card">
            <ListRowLayout label={COPY.emptyTitle} />
          </View>
        ) : (
          <RuleRows target={props} rules={block.rules} leads={leads} />
        )}
        {listed ? (
          <ListActionRow
            tone="accent"
            label={showRemoved ? COPY.removedHide : COPY.removedShow}
            onPress={() => setShowRemoved((shown) => !shown)}
          />
        ) : null}
      </ListSection>
      {listed && showRemoved ? (
        <ListSection title={COPY.removedTitle}>
          {removed.block._tag === "loading" ? (
            <KinWorkLoading label={COPY.removedLoading} />
          ) : removed.block._tag === "ready" ? (
            <RuleRows target={props} rules={removed.block.rules} leads={leads} removed />
          ) : removed.block._tag === "empty" ? (
            <View className="bg-grouped-card">
              <ListRowLayout label={COPY.removedEmpty} />
            </View>
          ) : (
            <ListActionRow label={COPY.removedFailed} tone="danger" onPress={removed.reload} />
          )}
        </ListSection>
      ) : null}
    </>
  );
}

/** Settings → Company → Mail rules: shown to the owner level unless the host predates rules. */
export function KinMailRulesSettingsRow(props: Target) {
  const navigation = useNavigation();
  const { block } = useMailRules(props, undefined);
  if (block._tag === "absent") return null;
  return (
    <SettingsRow
      labelWholeWords
      icon="envelope.badge"
      label={COPY.allTitle}
      onPress={() => navigation.navigate("KinMailRules", props)}
    />
  );
}

/** Every company mailbox's rules, one section per mailbox, from Settings on the phone. */
export function KinMailRulesScreen({ route }: StaticScreenProps<KinConnectionsParams>) {
  const target = decodeConnectionsTarget(route.params);
  return target === null ? (
    <KinConnectionsMissing title={COPY.allTitle} />
  ) : (
    <AllRules target={target} />
  );
}

function AllRules(props: { readonly target: Target }) {
  const navigation = useNavigation();
  const { target } = props;
  const { block, reload, leads } = useMailRules(target, undefined);
  const connections = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(
        kinClient.connections({
          environmentId: target.environmentId,
          input: { orgId: target.orgId },
        }),
      ),
    ),
  );
  const mailboxName = (connectionId: string) => {
    const found = connections?.connections.find((one) => one.connectionId === connectionId);
    return found === undefined ? COPY.goneMailbox : (found.accountLabel ?? found.label);
  };
  const [query, setQuery] = useState("");
  const [pausedOpen, setPausedOpen] = useState(false);
  const total = block._tag === "ready" ? block.rules.length : 0;
  const list =
    block._tag === "ready" ? kinMailRuleList(block.rules, { query, leads, mailboxName }) : null;
  const searching = query.trim() !== "";
  const group = (title: string, rules: ReadonlyArray<KinMailRule>) =>
    rules.length === 0 ? null : (
      <ListSection title={`${title} · ${rules.length}`}>
        <RuleRows target={target} rules={rules} leads={leads} mailboxName={mailboxName} />
      </ListSection>
    );
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar
        title={COPY.allTitle}
        onBack={() => navigation.goBack()}
        {...(total < LIST.searchFrom
          ? {}
          : {
              search: {
                value: query,
                onChangeText: setQuery,
                placeholder: LIST.search,
                closeAccessibilityLabel: "Close search",
                clearAccessibilityLabel: "Clear search",
              },
            })}
      />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardDismissMode="on-drag"
          // The search field floats over the foot of the list.
          contentContainerStyle={{ padding: 16, paddingBottom: 96, gap: 20 }}
        >
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {COPY.allDescription}
          </Text>
          {block._tag === "absent" ? (
            <ListSection>
              <View className="bg-grouped-card">
                <ListRowLayout label={COPY.notHere} />
              </View>
            </ListSection>
          ) : block._tag === "loading" ? (
            <KinWorkLoading label={COPY.loading} />
          ) : block._tag === "failed" ? (
            <ListSection>
              <ListActionRow
                label={block.text}
                tone="danger"
                onPress={() => {
                  retryKinAccess(target.environmentId);
                  reload();
                }}
              />
            </ListSection>
          ) : block._tag === "empty" || list === null ? (
            <EmptyState variant="plain" title={COPY.emptyTitle} detail={COPY.empty} />
          ) : (
            <>
              {group(LIST.waiting, list.waiting)}
              {group(LIST.on, list.on)}
              {list.paused.length === 0 ? null : (
                <KinFoldSection
                  title={`${LIST.paused} · ${list.paused.length}`}
                  summary={null}
                  open={pausedOpen || (searching && list.on.length + list.waiting.length === 0)}
                  onOpenChange={setPausedOpen}
                >
                  <RuleRows
                    target={target}
                    rules={list.paused}
                    leads={leads}
                    mailboxName={mailboxName}
                  />
                </KinFoldSection>
              )}
              <Text textRole="footnote" className="px-4 text-foreground-muted">
                {searching
                  ? list.shown === 0
                    ? LIST.noMatch(query.trim())
                    : LIST.matched(list.shown, total)
                  : LIST.end(total)}
              </Text>
            </>
          )}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

type Asked<A> =
  | { readonly _tag: "idle" }
  | { readonly _tag: "busy" }
  | { readonly _tag: "done"; readonly value: A }
  | { readonly _tag: "failed"; readonly text: string };

function LineRows(props: { readonly rows: ReadonlyArray<KinMailRuleLineView> }) {
  return (
    <>
      {props.rows.map((row) => (
        <View key={row.key} accessible className="bg-grouped-card">
          <ListRowLayout
            label={breakable(row.title)}
            {...(row.detail === null ? {} : { description: row.detail })}
          />
        </View>
      ))}
    </>
  );
}

/** One rule: its words whole, who set it, its limit, Run now, Preview, its runs and its controls. */
export function KinMailRuleScreen({ route }: StaticScreenProps<KinMailRuleParams>) {
  const target = decodeConnectionsTarget(route.params);
  const connectionId = decodeConnectionId(route.params);
  return target === null || connectionId === null ? (
    <KinConnectionsMissing title={COPY.pageTitle} />
  ) : (
    <RulePage
      target={target}
      connectionId={connectionId}
      ruleId={route.params.ruleId}
      removed={route.params.removed === true}
    />
  );
}

function RulePage(props: {
  readonly target: Target;
  readonly connectionId: KinConnectionId;
  readonly ruleId: string;
  readonly removed: boolean;
}) {
  const navigation = useNavigation();
  const { target, connectionId, ruleId } = props;
  const { environmentId, orgId } = target;
  const { block, can, reload, leads } = useMailRules(target, connectionId, {
    removed: props.removed,
  });
  // Rules aren't pushed: after any answer both lists a rule shows in are read again.
  const reloadAll = useAtomRefresh(kinClient.mailRules({ environmentId, input: { orgId } }));
  const now = useNowMinuteMs();
  const listed =
    block._tag === "ready" ? (block.rules.find((one) => one.ruleId === ruleId) ?? null) : null;
  // The host's answer to a limit change shows at once, until the list read again catches up.
  const [saved, setSaved] = useState<KinMailRule | null>(null);
  const rule =
    listed !== null && saved !== null && saved.ruleId === listed.ruleId
      ? saved.updatedAt >= listed.updatedAt
        ? saved
        : listed
      : listed;
  const actions = rule === null ? null : kinMailRuleActions(rule, can);
  const historyAtom = kinClient.mailRuleHistory({ environmentId, input: { orgId, ruleId } });
  const history = useAtomValue(
    actions?.history === true ? historyAtom : KIN_MAIL_RULE_HISTORY_IDLE,
  );
  const reloadHistory = useAtomRefresh(historyAtom);
  const connection = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(kinClient.connection({ environmentId, input: { orgId, connectionId } })),
    ),
  );
  const pauseCommand = useAtomCommand(kinClient.mailRulePause, { reportFailure: false });
  const removeCommand = useAtomCommand(kinClient.mailRuleRemove, { reportFailure: false });
  const resumeCommand = useAtomCommand(kinClient.mailRuleResume, { reportFailure: false });
  const openChat = useAtomCommand(kinClient.chatWithAgent, { reportFailure: false });
  const previewCommand = useAtomCommand(kinClient.mailRulePreview, { reportFailure: false });
  const runNowCommand = useAtomCommand(kinClient.mailRuleRunNow, { reportFailure: false });
  const setLimitCommand = useAtomCommand(kinClient.mailRuleSetLimit, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [chosen, setChosen] = useState<KinAgentId | null>(null);
  const [preview, setPreview] = useState<Asked<ReturnType<typeof kinMailRulePreviewView>>>({
    _tag: "idle",
  });
  const [ran, setRan] = useState<Asked<string>>({ _tag: "idle" });
  const [allRuns, setAllRuns] = useState(false);
  const online = () => kinHostConnected(environmentId);
  const frame = (children: ReactNode) => (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar title={COPY.pageTitle} onBack={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 20 }}
        >
          {children}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );

  if (block._tag === "loading") return frame(<KinWorkLoading label={COPY.loading} />);
  if (block._tag === "failed")
    return frame(
      <ListSection>
        <ListActionRow label={block.text} tone="danger" onPress={reload} />
      </ListSection>,
    );
  if (block._tag === "absent" || rule === null || actions === null)
    return frame(
      <ListSection>
        <View className="bg-grouped-card">
          <ListRowLayout label={block._tag === "absent" ? COPY.notHere : COPY.gone} />
        </View>
      </ListSection>,
    );

  const mailbox =
    connection === null
      ? COPY.goneMailbox
      : (connection.connection.accountLabel ?? connection.connection.label);
  const view = kinMailRulePageView(rule, { leads, mailbox, now });
  const active = leads.filter((lead) => lead.retired === undefined);
  const mustChoose = view.state.needsLead;
  const lead = mustChoose
    ? (active.find((one) => one.agentId === chosen) ?? null)
    : (active.find((one) => one.agentId === rule.agentId) ?? null);

  const settle = async (
    key: string,
    failed: string,
    send: () => Promise<{ readonly ok: true } | { readonly ok: false; readonly problem: string }>,
  ) => {
    if (busy !== null) return;
    setBusy(key);
    setProblem(null);
    const outcome = await send();
    setBusy(null);
    reload();
    reloadAll();
    if (!outcome.ok) setProblem(outcome.problem || failed);
    return outcome.ok;
  };
  const pause = () =>
    void settle("pause", COPY.pauseFailed, () =>
      kinListSend({
        online,
        send: () => pauseCommand({ environmentId, input: { orgId, ruleId } }),
      }),
    );
  const resume = () => {
    if (lead === null) return;
    const agentId = lead.agentId as KinAgentId;
    Dialog.confirm({
      title: COPY.resumeTitle,
      message: COPY.resumeDetail(lead.name),
      confirmText: COPY.resume,
      onConfirm: () =>
        void settle("resume", COPY.resumeFailed, () =>
          kinMailRuleResumeSend({
            rule,
            agentId,
            newId: uuidv4,
            online,
            openChat: (input) => openChat({ environmentId, input }),
            resume: (input) => resumeCommand({ environmentId, input }),
          }),
        ),
    });
  };
  const remove = () =>
    Dialog.confirm({
      title: COPY.removeTitle,
      message: COPY.removeDetail,
      confirmText: COPY.removeConfirm,
      destructive: true,
      onConfirm: () =>
        void settle("remove", COPY.removeFailed, () =>
          kinListSend({
            online,
            send: () => removeCommand({ environmentId, input: { orgId, ruleId } }),
          }),
        ).then((ok) => {
          if (ok === true) navigation.goBack();
        }),
    });
  // A refused number comes back in the prompt with why, so it can be fixed rather than retyped.
  const changeLimit = (refused?: { readonly text: string; readonly problem: string }) =>
    Dialog.prompt({
      title: COPY.limitTitle,
      message: refused?.problem ?? COPY.limitHint,
      initialValue: refused?.text ?? String(rule.monthlyCap),
      keyboard: "number",
      cancelText: COPY.limitCancel,
      confirmText: COPY.limitSave,
      onConfirm: (text) => {
        let problem: string | null = null;
        void settle("limit", COPY.limitFailed, async () => {
          const outcome = await kinMailRuleSetLimitSend({
            rule,
            text,
            online,
            send: (input) => setLimitCommand({ environmentId, input }),
          });
          if (outcome.ok) setSaved(outcome.rule);
          else problem = outcome.problem;
          // A refusal is said once, in the prompt that comes back, not on the screen behind it.
          return { ok: true } as const;
        }).then(() => {
          if (problem !== null) changeLimit({ text, problem });
        });
      },
    });
  const runPreview = async () => {
    setPreview({ _tag: "busy" });
    const sent = await kinListSend({
      online,
      send: () => previewCommand({ environmentId, input: { orgId, ruleId } }),
    });
    setPreview(
      sent.ok
        ? { _tag: "done", value: kinMailRulePreviewView(sent.value, { now }) }
        : { _tag: "failed", text: sent.problem || COPY.previewFailed },
    );
  };
  const runNow = async () => {
    setRan({ _tag: "busy" });
    const sent = await kinListSend({
      online,
      send: () => runNowCommand({ environmentId, input: { orgId, ruleId } }),
    });
    if (!sent.ok) return setRan({ _tag: "failed", text: sent.problem || COPY.runNowFailed });
    const answer = kinMailRuleRunNowAnswer(sent.value);
    setRan({ _tag: "done", value: answer.text });
    if (answer.ran) reloadHistory();
  };
  const runs =
    history._tag === "Success" ? kinMailRuleHistoryRows(history.value.entries, { now }) : [];
  const shownRuns = allRuns ? runs : runs.slice(0, HISTORY_FIRST);

  return frame(
    <>
      {(view.removed ?? view.state.detail) === null ? null : (
        <ListSection>
          <View accessible className="bg-grouped-card">
            <ListRowLayout
              label={view.state.label}
              description={view.removed ?? view.state.detail ?? ""}
            />
          </View>
        </ListSection>
      )}
      {problem === null ? null : <ErrorBanner message={problem} />}

      <ListSection title={COPY.matchesTitle}>
        {view.facts.map((fact) =>
          fact.label === COPY.facts.limit && actions.setLimit ? (
            <ListRow
              key={fact.label}
              label={breakable(fact.value)}
              description={fact.label}
              detail={busy === "limit" ? COPY.limitSaving : COPY.limitChange}
              disabled={busy !== null}
              onPress={() => changeLimit()}
            />
          ) : (
            <View key={fact.label} accessible className="bg-grouped-card">
              <ListRowLayout label={breakable(fact.value)} description={fact.label} />
            </View>
          ),
        )}
      </ListSection>

      <ListSection title={COPY.pageWhat}>
        <View accessible className="bg-grouped-card px-4 py-3">
          <Text textRole="body" className="text-foreground">
            {breakable(view.what)}
          </Text>
        </View>
      </ListSection>

      {actions.runNow ? (
        <ListSection
          title={COPY.runNowTitle}
          footer={
            ran._tag === "done"
              ? ran.value
              : ran._tag === "failed"
                ? ran.text
                : COPY.runNowDescription
          }
        >
          <ListActionRow
            tone="accent"
            label={ran._tag === "busy" ? COPY.running : COPY.runNow}
            loading={ran._tag === "busy"}
            onPress={() => void runNow()}
          />
        </ListSection>
      ) : null}

      {actions.preview ? (
        <ListSection
          title={COPY.previewTitle}
          footer={
            preview._tag === "failed"
              ? preview.text
              : preview._tag === "done"
                ? (preview.value.note ?? COPY.previewDescription)
                : COPY.previewDescription
          }
        >
          {preview._tag === "done" ? (
            preview.value.empty === null ? (
              <LineRows rows={preview.value.rows} />
            ) : (
              <View className="bg-grouped-card">
                <ListRowLayout label={preview.value.empty} />
              </View>
            )
          ) : null}
          <ListActionRow
            tone="accent"
            label={preview._tag === "busy" ? COPY.previewing : COPY.preview}
            loading={preview._tag === "busy"}
            onPress={() => void runPreview()}
          />
        </ListSection>
      ) : null}

      {actions.history ? (
        <ListSection title={COPY.historyTitle}>
          {history._tag === "Initial" ? (
            <KinWorkLoading label={COPY.loading} />
          ) : history._tag === "Failure" ? (
            <ListActionRow
              label={kinFailureText(history.cause, COPY.historyFailed)}
              tone="danger"
              onPress={reloadHistory}
            />
          ) : runs.length === 0 ? (
            <View className="bg-grouped-card">
              <ListRowLayout label={COPY.historyEmpty} />
            </View>
          ) : (
            <>
              <LineRows rows={shownRuns} />
              {shownRuns.length < runs.length ? (
                <ListActionRow
                  tone="accent"
                  label={COPY.historyShowAll(runs.length)}
                  onPress={() => setAllRuns(true)}
                />
              ) : null}
            </>
          )}
        </ListSection>
      ) : null}

      {actions.resume && mustChoose ? (
        <ListSection
          title={COPY.leadLabel}
          footer={active.length === 0 ? COPY.resumeNoLeads : COPY.resumeChoose}
        >
          {active.map((one) => (
            <ListChoiceRow
              key={one.agentId}
              label={one.name}
              selected={chosen === one.agentId}
              onPress={() => setChosen(one.agentId as KinAgentId)}
            />
          ))}
        </ListSection>
      ) : null}

      {actions.pause || actions.resume || actions.remove ? (
        <ListSection title={COPY.actionsTitle}>
          {actions.pause ? (
            <ListActionRow
              tone="accent"
              label={COPY.pause}
              description={COPY.pauseRow}
              loading={busy === "pause"}
              disabled={busy !== null}
              onPress={pause}
            />
          ) : null}
          {actions.resume ? (
            <ListActionRow
              tone="accent"
              label={COPY.resume}
              description={COPY.resumeRow}
              loading={busy === "resume"}
              disabled={busy !== null || lead === null}
              onPress={resume}
            />
          ) : null}
          {actions.remove ? (
            <ListActionRow
              tone="danger"
              label={COPY.remove}
              loading={busy === "remove"}
              disabled={busy !== null}
              onPress={remove}
            />
          ) : null}
        </ListSection>
      ) : null}
    </>,
  );
}
