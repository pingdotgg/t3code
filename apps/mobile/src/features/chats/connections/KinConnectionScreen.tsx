import { kinAccessAtom } from "@t3tools/client-runtime/kin/kinAccess";
import { kinFailureText } from "@t3tools/client-runtime/kin/kinAnswers";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  KIN_ACCOUNT_PAGE as ACCOUNT,
  KIN_CONNECTIONS_COPY as COPY,
  KIN_MY_MAILBOX_COPY as MINE,
  kinConnectionProvider,
  kinTakesMailbox,
  kinAcceptAll,
  kinCallRow,
  kinConnectionChange,
  kinConnectionStatus,
  kinIsMailConnection,
  kinSuggestedModes,
  kinToolRows,
  kinToolMark,
  kinToolModeLabel,
  type KinToolRow,
} from "@t3tools/client-runtime/kin/kinConnections";
import { KIN_MAIL_RULES_IDLE } from "@t3tools/client-runtime/kin/kinMailRules";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  KinConnectionCallsInput,
  KinConnectionId,
  KinConnectionToolMode,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../../lib/clock";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { useAtomCommand } from "../../../state/use-atom-command";
import { kinClient } from "../state/kinClient";
import { kinSignInInApp, kinSignInReturn, useKinConnectionActions } from "./kinConnectionSignIn";
import {
  decodeConnectionId,
  decodeConnectionsTarget,
  KinConnectionsMissing,
  type KinConnectionParams,
  type KinConnectionsTarget,
} from "./kinConnectionTarget";
import { KinWorkToggleRow } from "../components/KinWorkPieces";
import { KinMailRulesSection } from "./KinMailRules";
import { KinLoadFailed } from "../components/KinLoadFailed";

/** One connection as its record: how it stands, its tools inline, recent use, and its controls. */
export function KinConnectionScreen({ route }: StaticScreenProps<KinConnectionParams>) {
  const target = decodeConnectionsTarget(route.params);
  const connectionId = decodeConnectionId(route.params);
  return target === null || connectionId === null ? (
    <KinConnectionsMissing title={COPY.title} />
  ) : (
    <ConnectionRecord params={route.params} target={target} connectionId={connectionId} />
  );
}

function ConnectionRecord(props: {
  readonly params: KinConnectionParams;
  readonly target: KinConnectionsTarget;
  readonly connectionId: KinConnectionId;
}) {
  const navigation = useNavigation();
  const { environmentId, orgId } = props.target;
  const ref = { orgId, connectionId: props.connectionId };
  const detailAtom = kinClient.connection({ environmentId, input: ref });
  const result = useAtomValue(detailAtom);
  const reload = useAtomRefresh(detailAtom);
  const detail = Option.getOrNull(AsyncResult.value(result));
  const nowMs = useNowMinuteMs();
  const setModes = useAtomCommand(kinClient.connectionSetToolModes, { reportFailure: false });
  const accept = useAtomCommand(kinClient.connectionAccept, { reportFailure: false });
  const refresh = useAtomCommand(kinClient.connectionRefresh, { reportFailure: false });
  const update = useAtomCommand(kinClient.connectionUpdate, { reportFailure: false });
  const setReach = useAtomCommand(kinClient.connectionSetReach, { reportFailure: false });
  const actions = useKinConnectionActions(environmentId, orgId, reload);
  const move = useAtomCommand(kinClient.mailboxMove, { reportFailure: false });
  const canMove = useAtomValue(kinClient.mailboxMove.permissionAtom(environmentId));
  const takes = kinTakesMailbox(useAtomValue(kinAccessAtom(connectionAtomRuntime, environmentId)));
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [earlierCalls, setEarlierCalls] = useState(0);

  const run = async (
    key: string,
    doing: string,
    sent: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busy !== null) return;
    setBusy(key);
    setProblem(null);
    const failed = await kinConnectionChange(sent(), doing);
    setBusy(null);
    reload();
    setProblem(failed);
  };

  const rulesListed =
    useAtomValue(kinClient.mailRulesList.permissionStateAtom(environmentId)) === "granted";
  const rules = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(
        rulesListed && detail !== null && kinIsMailConnection(detail.connection)
          ? kinClient.mailRules({ environmentId, input: ref })
          : KIN_MAIL_RULES_IDLE,
      ),
    ),
  );

  if (detail === null)
    return (
      <View collapsable={false} className="flex-1 bg-screen">
        <AppBar title={COPY.title} onBack={() => navigation.goBack()} />
        <ScreenContent surface="screen">
          <View className="p-4">
            {/* A removed one says it is gone, with no Retry; Back is the list. */}
            {AsyncResult.isFailure(result) ? (
              <KinLoadFailed
                title="Couldn't load this connection"
                cause={result}
                onRetry={reload}
              />
            ) : (
              <AppActivityIndicator />
            )}
          </View>
        </ScreenContent>
      </View>
    );

  const { connection } = detail;
  const status = kinConnectionStatus(connection);
  // A stopped sign-in says what it stopped and that the account's settings and rules are kept.
  const stopped =
    kinIsMailConnection(connection) && connection.state === "needs_sign_in" && !connection.paused;
  const rows = kinToolRows(detail.tools);
  const suggested = kinSuggestedModes(rows);
  const changed = rows.filter((row) => row.state === "changed");
  const markTool = (row: KinToolRow, mode: KinConnectionToolMode) => {
    if (busy !== null || mode === row.mode) return;
    void run(`tool:${row.name}`, "change that tool", () =>
      setModes({ environmentId, input: { ...ref, modes: kinToolMark(row, mode) } }),
    );
  };
  const askSignInAgain = () => {
    const provider = kinConnectionProvider(connection);
    Dialog.confirm({
      title: ACCOUNT.againTitle(connection.accountLabel ?? connection.label),
      message: ACCOUNT.againDetail(
        kinIsMailConnection(connection) ? (rules?.rules.length ?? null) : null,
      ),
      confirmText: ACCOUNT.againAction(provider ?? COPY.signIn),
      onConfirm: () => void signInAgain(),
    });
  };
  const signInAgain = async () => {
    if (busy !== null) return;
    setBusy("signIn");
    setProblem(null);
    const started = await actions.signInAgain(props.connectionId, kinSignInReturn());
    const response = started.ok ? await kinSignInInApp(started.value.authorizationUrl) : null;
    const done = response === null ? null : await actions.signInFinish(response);
    setBusy(null);
    reload();
    if (!started.ok) setProblem(started.problem);
    else if (done !== null && !done.ok) setProblem(done.problem);
  };
  const confirmRemove = () =>
    Dialog.alert(COPY.removeTitle(connection.label), COPY.removeDetail, [
      { text: "Cancel", style: "cancel" },
      {
        text: COPY.removeConfirm,
        style: "destructive",
        onPress: () =>
          void actions.remove(props.connectionId).then((outcome) => {
            if (outcome.ok) navigation.goBack();
            else setProblem(outcome.problem);
          }),
      },
    ]);

  // iOS cuts an alert title after two lines, so a long address goes in the message.
  const confirmTake = () =>
    Dialog.alert(
      `${MINE.makeMine}?`,
      `${connection.accountLabel ?? connection.label}\n\n${MINE.makeMineDetail}`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: MINE.makeMineAction,
          onPress: () =>
            void move({
              environmentId,
              input: { orgId, connectionId: props.connectionId, to: "mine" },
            }).then((done) => {
              if (AsyncResult.isSuccess(done)) navigation.goBack();
              else setProblem(kinFailureText(done, MINE.moving));
            }),
        },
      ],
    );

  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar title={connection.label} onBack={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 20 }}
        >
          <ListSection>
            <View accessible className="bg-grouped-card">
              {stopped ? (
                <ListRowLayout
                  icon="exclamationmark.triangle"
                  label={ACCOUNT.stoppedTitle}
                  description={ACCOUNT.stoppedDetail}
                />
              ) : (
                <ListRowLayout
                  icon="link"
                  label={status.label}
                  description={status.detail}
                  detail={connection.urlHost}
                />
              )}
            </View>
          </ListSection>
          {problem === null ? null : <ErrorBanner message={problem} />}

          {connection.kind === "builtin" ? (
            <ListSection title={COPY.accountTitle} footer={COPY.noteHint}>
              <ListActionRow
                tone="accent"
                label={connection.note ?? COPY.noteAdd}
                description={connection.note == null ? COPY.noteNone : COPY.noteEdit}
                onPress={() =>
                  navigation.navigate("KinConnectionEdit", { ...props.params, edit: "note" })
                }
              />
              {(connection.sendAs ?? []).map((one) => (
                <View key={one.address} accessible className="bg-grouped-card">
                  <ListRowLayout
                    label={one.name === null ? one.address : `${one.name} <${one.address}>`}
                    description={
                      one.isDefault ? `${COPY.sendsFrom} · ${COPY.defaultAddress}` : COPY.sendsFrom
                    }
                  />
                </View>
              ))}
            </ListSection>
          ) : null}

          {kinIsMailConnection(connection) ? (
            <KinMailRulesSection
              environmentId={environmentId}
              orgId={orgId}
              connectionId={props.connectionId}
            />
          ) : null}

          <ListSection title={COPY.toolsTitle} footer={COPY.toolsDetail}>
            {changed.length > 1 ? (
              <ListActionRow
                tone="accent"
                label={COPY.acceptAll}
                loading={busy === "accept"}
                disabled={busy !== null}
                onPress={() =>
                  void run("accept", "allow the changes", () =>
                    accept({ environmentId, input: kinAcceptAll(ref, connection, rows) }),
                  )
                }
              />
            ) : null}
            {suggested.length > 0 ? (
              <ListActionRow
                tone="accent"
                label={`${COPY.suggested} (${suggested.length})`}
                loading={busy === "suggested"}
                disabled={busy !== null}
                onPress={() =>
                  void run("suggested", "turn those on", () =>
                    setModes({ environmentId, input: { ...ref, modes: suggested } }),
                  )
                }
              />
            ) : null}
            {rows.length === 0 ? (
              <View className="bg-grouped-card">
                <ListRowLayout label={COPY.noTools} />
              </View>
            ) : (
              rows.map((row) => (
                <View key={row.name}>
                  <View className="gap-1 bg-grouped-card pb-3">
                    <ListRowLayout label={row.title} description={toolLine(row)} />
                    <View className="px-4">
                      <SegmentedControl
                        options={row.modes.map((mode) => ({
                          value: mode,
                          label: kinToolModeLabel(mode),
                          accessibilityLabel: `${row.title}: ${kinToolModeLabel(mode)}`,
                        }))}
                        selected={row.mode}
                        onSelect={(mode) => markTool(row, mode)}
                        size="compact"
                        variant="card"
                      />
                    </View>
                  </View>
                  {row.change === null ? null : (
                    <>
                      <View className="gap-2 bg-grouped-card px-4 pb-3">
                        <Text textRole="footnote" className="text-foreground-muted">
                          {COPY.changedDetail}
                        </Text>
                        <Text textRole="footnote" className="text-foreground-muted">
                          Before: {row.change.before ?? "No description."}
                        </Text>
                        <Text textRole="footnote" className="text-foreground">
                          Now: {row.change.after ?? "No description."}
                        </Text>
                        {row.change.inputsChanged ? (
                          <Text textRole="footnote" className="text-foreground">
                            {COPY.inputsChanged}
                          </Text>
                        ) : null}
                        {row.change.labelsChanged ? (
                          <Text textRole="footnote" className="text-foreground">
                            {COPY.describedChanged}
                          </Text>
                        ) : null}
                      </View>
                      <ListActionRow
                        tone="accent"
                        label={COPY.accept}
                        loading={busy === `accept:${row.name}`}
                        disabled={busy !== null}
                        onPress={() =>
                          void run(`accept:${row.name}`, "allow the new version", () =>
                            accept({
                              environmentId,
                              input: { ...ref, tools: [{ tool: row.name, digest: row.digest }] },
                            }),
                          )
                        }
                      />
                    </>
                  )}
                </View>
              ))
            )}
            <ListActionRow
              tone="accent"
              label={busy === "refresh" ? COPY.refreshing : COPY.refresh}
              loading={busy === "refresh"}
              disabled={busy !== null}
              onPress={() =>
                void run("refresh", "check for changes", () =>
                  refresh({ environmentId, input: ref }),
                )
              }
            />
          </ListSection>

          <ListSection title={COPY.callsTitle}>
            <CallsPage
              environmentId={environmentId}
              input={ref}
              before={null}
              earlier={earlierCalls}
              onEarlier={() => setEarlierCalls(earlierCalls + 1)}
              nowMs={nowMs}
              rows={rows}
            />
          </ListSection>

          <ListSection footer={COPY.reachDetail}>
            <KinWorkToggleRow
              label={COPY.reachTitle}
              value={connection.reach === "closed"}
              disabled={busy !== null}
              onValueChange={(closed) =>
                void run("reach", "change that", () =>
                  setReach({ environmentId, input: { ...ref, reach: closed ? "closed" : "open" } }),
                )
              }
            />
          </ListSection>

          <ListSection
            {...(canMove && !takes && kinIsMailConnection(connection)
              ? { footer: MINE.takeAsCoOwner }
              : {})}
          >
            <ListActionRow
              tone="accent"
              label={kinIsMailConnection(connection) ? ACCOUNT.nameTitle : COPY.rename}
              onPress={() =>
                navigation.navigate("KinConnectionEdit", { ...props.params, edit: "rename" })
              }
            />
            {connection.auth === "oauth" ? (
              <ListActionRow
                tone="accent"
                label={COPY.signInAgain}
                loading={busy === "signIn"}
                disabled={busy !== null}
                onPress={askSignInAgain}
              />
            ) : null}
            {connection.auth === "key" ? (
              <ListActionRow
                tone="accent"
                label={COPY.replaceKey}
                onPress={() =>
                  navigation.navigate("KinConnectionEdit", { ...props.params, edit: "key" })
                }
              />
            ) : null}
            <ListActionRow
              tone="accent"
              label={connection.paused ? COPY.resume : COPY.pause}
              loading={busy === "pause"}
              disabled={busy !== null}
              onPress={() =>
                void run("pause", connection.paused ? "resume it" : "pause it", () =>
                  update({ environmentId, input: { ...ref, paused: !connection.paused } }),
                )
              }
            />
            {canMove && takes && kinIsMailConnection(connection) ? (
              <ListActionRow
                tone="accent"
                label={MINE.makeMine}
                disabled={busy !== null}
                onPress={confirmTake}
              />
            ) : null}
            <ListActionRow
              tone="danger"
              label={COPY.remove}
              disabled={busy !== null}
              onPress={confirmRemove}
            />
          </ListSection>
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

const toolLine = (row: KinToolRow) =>
  [
    row.state === "changed" ? COPY.changedTitle : null,
    row.alwaysAsk ? COPY.alwaysAsk : null,
    row.change === null ? row.description : null,
    row.openWeb ? COPY.openWeb : null,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ") || undefined;

/**
 * One page of recent use, then the next one chained off this page's own `next`: a refresh that
 * shifts page one moves every later page with it, so nothing falls between two pages.
 */
function CallsPage(props: {
  readonly environmentId: EnvironmentId;
  readonly input: KinConnectionCallsInput;
  readonly before: string | null;
  /** How many pages past this one are open. */
  readonly earlier: number;
  readonly onEarlier: () => void;
  readonly nowMs: number;
  readonly rows: ReadonlyArray<KinToolRow>;
}) {
  const calls = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(
        kinClient.connectionCalls({
          environmentId: props.environmentId,
          input: {
            ...props.input,
            limit: 20,
            ...(props.before === null ? {} : { before: props.before }),
          },
        }),
      ),
    ),
  );
  if (calls === null) return <AppActivityIndicator />;
  if (calls.calls.length === 0 && props.before === null)
    return (
      <View className="bg-grouped-card">
        <ListRowLayout label={COPY.noCalls} />
      </View>
    );
  return (
    <>
      {calls.calls.map((call) => {
        const line = kinCallRow(call, new Date(props.nowMs), props.rows);
        return (
          <View key={line.key} accessible className="bg-grouped-card">
            <ListRowLayout
              icon={line.ok ? "checkmark.circle" : "xmark.circle.fill"}
              label={line.title}
              description={line.detail}
              detail={line.time}
            />
          </View>
        );
      })}
      {calls.next === null ? null : props.earlier > 0 ? (
        <CallsPage {...props} before={calls.next} earlier={props.earlier - 1} />
      ) : (
        <ListActionRow label={COPY.earlierCalls} onPress={props.onEarlier} />
      )}
    </>
  );
}
