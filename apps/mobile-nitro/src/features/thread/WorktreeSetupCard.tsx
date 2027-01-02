import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type HeldWorktreeSetup,
  resolveVisibleWorktreeSetup,
  worktreeSetupAgentStarted,
} from "@t3tools/client-runtime/worktree-setup";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  WORKTREE_SETUP_STAGE_ORDER,
  type WorktreeSetupSnapshot,
  type WorktreeSetupStage,
} from "@t3tools/contracts/worktreeSetup";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { T3UIKit } from "app-t3uikit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useVisibleElapsedClock } from "../../lib/useSecondClock.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { TABULAR_FONT } from "../../ui/fonts.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { Shimmer } from "../../ui/Shimmer.tsx";
import { useTheme } from "../../ui/theme.ts";
import { resolveWorktreeSetupSnapshot, worktreeSetupCardMode } from "./worktreeSetupState.ts";

export interface WorktreeSetupCardProps {
  readonly environmentId: EnvironmentId;
  readonly snapshot: WorktreeSetupSnapshot;
  readonly turnStarted: boolean;
  readonly onCancel: () => void;
  readonly onWorkLocally: (() => void) | null;
}

const NO_SETUP = Atom.make(AsyncResult.initial<WorktreeSetupSnapshot | null>());

/** Subscribes to live worktree setup progress and holds the newest snapshot across handoff. */
export function useWorktreeSetup(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly preparing: boolean;
  readonly hasWorktree: boolean;
  readonly retryablePreparation: boolean;
  readonly runs: Parameters<typeof resolveVisibleWorktreeSetup>[0]["runs"];
  readonly userMessages: Parameters<typeof resolveVisibleWorktreeSetup>[0]["userMessages"];
}) {
  const key = JSON.stringify([input.environmentId, input.threadId]);
  const [held, setHeld] = useState<{
    readonly key: string;
    readonly hold: HeldWorktreeSetup;
  } | null>(null);
  const current = held?.key === key ? held.hold : null;
  const live = current?.snapshot ?? null;
  const query = useAtomValue(
    input.environmentId &&
      input.threadId &&
      (input.preparing ||
        live?.phase === "running" ||
        input.retryablePreparation ||
        (!live && input.hasWorktree))
      ? vcsEnvironment.worktreeSetup({
          environmentId: input.environmentId,
          input: { threadId: input.threadId },
        })
      : NO_SETUP,
  );
  const latest = AsyncResult.isSuccess(query) ? query.value : undefined;
  const next = resolveWorktreeSetupSnapshot(input.threadId, latest, current);
  if (next !== current) setHeld(next ? { key, hold: next } : null);
  const snapshot = next?.snapshot ?? null;
  return {
    snapshot,
    visible: resolveVisibleWorktreeSetup({
      live: snapshot,
      recorded: null,
      runs: input.runs,
      userMessages: input.userMessages,
    }),
  };
}

function Elapsed({
  environmentId,
  startedAt,
  endedAt,
  live,
  visible = true,
}: {
  environmentId: EnvironmentId;
  startedAt: string | null;
  endedAt: string | null;
  live: boolean;
  /** False on a covered screen. The details sheet closes instead, so it leaves this out. */
  visible?: boolean | undefined;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const start = Date.parse(startedAt ?? "");
  const running = live && !endedAt;
  const now = useVisibleElapsedClock(
    environmentId,
    running && Number.isFinite(start) ? start : null,
    visible,
  );
  const duration = (running ? now : Date.parse(endedAt ?? "")) - start;
  if (!Number.isFinite(duration)) return null;
  return (
    <Text font={TABULAR_FONT} fontSize={11} color={theme.secondary}>
      {running ? formatLiveDuration(duration, m, locale) : formatDuration(Math.max(0, duration), m)}
    </Text>
  );
}

const stageLabels = {
  "check-project": msg("Check project and base branch"),
  fetch: msg("Fetch base branch"),
  checkout: msg("Check out files"),
  submodules: msg("Init submodules"),
  "setup-script": msg("Run setup script"),
  agent: msg("Start agent"),
} as const satisfies Record<WorktreeSetupStage["id"], string>;

const statusLabels = {
  pending: msg({ context: "setup stage status" })`pending`,
  running: msg({ context: "setup stage status" })`running`,
  done: msg({ context: "setup stage status" })`done`,
  skipped: msg({ context: "setup stage status" })`skipped`,
  failed: msg({ context: "setup stage status" })`failed`,
  warning: msg({ context: "setup stage status" })`warning`,
} as const satisfies Record<WorktreeSetupStage["status"], string | Msg>;

const stageIcons: Record<WorktreeSetupStage["status"], string> = {
  pending: "circle",
  running: "clock",
  done: "checkmark",
  skipped: "minus",
  failed: "xmark",
  warning: "exclamationmark.triangle",
};

/** True once the agent has the turn; the turn's fold row then carries the setup instead of the card. */
export function worktreeSetupHandedOff(props: WorktreeSetupCardProps): boolean {
  return props.turnStarted && worktreeSetupAgentStarted(props.snapshot);
}

// Native details sheet for worktree setup, surviving card-to-chip transitions.
const detailsAtom = Atom.make<(WorktreeSetupCardProps & { readonly session: number }) | null>(
  null,
).pipe(Atom.keepAlive);
let detailsSheet: ViewController | undefined;
let detailsNative: T3UIKit | undefined;
let detailsSessions = 0;
const uikit = () => (detailsNative ??= new T3UIKit());

export function syncWorktreeSetupDetails(props: WorktreeSetupCardProps | null) {
  const current = appAtomRegistry.get(detailsAtom);
  if (current === null) return;
  if (props === null) {
    appAtomRegistry.set(detailsAtom, null);
    uikit().dismissSheet();
    return;
  }
  if (props.snapshot !== current.snapshot || props.turnStarted !== current.turnStarted) {
    appAtomRegistry.set(detailsAtom, { ...props, session: current.session });
  }
}

export function openWorktreeSetupDetails(props: WorktreeSetupCardProps) {
  const session = ++detailsSessions;
  appAtomRegistry.set(detailsAtom, { ...props, session });
  if (detailsSheet === undefined) {
    detailsSheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <WorktreeSetupDetailsHost />
      </RegistryContext.Provider>,
      detailsSheet,
    );
  }
  uikit().presentSheet(
    detailsSheet,
    mNow(msg("Worktree setup")),
    "",
    true,
    () => {},
    () => {
      if (appAtomRegistry.get(detailsAtom)?.session === session) {
        appAtomRegistry.set(detailsAtom, null);
      }
    },
  );
}

function closeWorktreeSetupDetails(session: number) {
  if (appAtomRegistry.get(detailsAtom)?.session !== session) return;
  appAtomRegistry.set(detailsAtom, null);
  uikit().dismissSheet();
}

function WorktreeSetupDetailsHost() {
  const state = useAtomValue(detailsAtom);
  if (state === null) return null;
  return <SetupDetailsSheet {...state} onClose={() => closeWorktreeSetupDetails(state.session)} />;
}

export function WorktreeSetupCard(
  props: WorktreeSetupCardProps & { readonly chipCarried: boolean },
) {
  const mode = worktreeSetupCardMode(
    props.snapshot,
    worktreeSetupHandedOff(props),
    props.chipCarried,
  );
  if (mode === "summary") return <WorktreeSetupSummaryRow {...props} />;
  return mode === "card" ? <WorktreeSetupHeaderCard {...props} /> : null;
}

function WorktreeSetupHeaderCard(props: WorktreeSetupCardProps) {
  const focused = useIsFocused();
  const { snapshot } = props;
  const theme = useTheme();
  const m = useMessages();
  const running = snapshot.phase === "running";
  const failed =
    snapshot.phase === "failed" || snapshot.stages.some((stage) => stage.status === "failed");
  const label = running
    ? m(msg("Setting up worktree…"))
    : snapshot.phase === "cancelled"
      ? m(msg("Worktree setup cancelled"))
      : snapshot.phase === "failed"
        ? m(msg("Worktree setup failed"))
        : failed
          ? m(msg("Setup script failed"))
          : m(msg("Worktree ready"));

  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}>
      <View
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        <SetupLabel
          label={label}
          color={failed ? theme.danger : running ? theme.muted : theme.secondary}
          running={running}
        />
        <Elapsed
          environmentId={props.environmentId}
          startedAt={snapshot.startedAt}
          endedAt={snapshot.endedAt}
          live={running}
          visible={focused}
        />
        <Pressable
          onPress={() => openWorktreeSetupDetails(props)}
          layout={{
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingLeft: 8,
            paddingRight: 4,
          }}
        >
          {failed ? <Icon name="exclamationmark.circle" size={12} color={theme.danger} /> : null}
          <Text fontSize={11} color={theme.secondary}>
            {m(msg("Details"))}
          </Text>
          <Icon name="chevron.right" size={10} color={theme.iconMuted} />
        </Pressable>
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
      <View layout={{ paddingTop: 4, paddingBottom: 8 }}>
        {snapshot.stages
          .filter((stage) => stage.id !== "agent")
          .map((stage) => (
            <StageRow
              key={stage.id}
              environmentId={props.environmentId}
              stage={stage}
              scriptName={snapshot.setupScript?.name ?? null}
              setupEndedAt={snapshot.endedAt}
              visible={focused}
              compact
            />
          ))}
      </View>
    </View>
  );
}

/** Chip shown on the live Working fold row while background worktree setup is still running. */
export function WorktreeSetupFoldChip(props: WorktreeSetupCardProps) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      onPress={() => openWorktreeSetupDetails(props)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        flexShrink: 1,
        paddingLeft: 8,
        paddingRight: 8,
        paddingTop: 4,
        paddingBottom: 4,
        borderWidth: 1,
      }}
      style={{ borderColor: theme.border, cornerRadius: 999 }}
    >
      <ActivityIndicator layout={{ width: 12, height: 12 }} />
      <Text
        fontSize={12}
        lineHeight={16}
        color={theme.secondary}
        numberOfLines={1}
        layout={{ flexShrink: 1 }}
        iosRenderer="label"
      >
        {m(msg("Background setup"))}
      </Text>
    </Pressable>
  );
}

function WorktreeSetupSummaryRow(props: WorktreeSetupCardProps) {
  const { snapshot } = props;
  const theme = useTheme();
  const m = useMessages();
  const label =
    snapshot.phase === "failed"
      ? m(msg("Worktree setup failed"))
      : snapshot.phase === "cancelled"
        ? m(msg("Worktree setup cancelled"))
        : m(msg("Worktree ready, setup script failed"));

  return (
    <Pressable
      onPress={() => openWorktreeSetupDetails(props)}
      layout={{
        minHeight: 36,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 20,
        paddingRight: 16,
        paddingBottom: 4,
      }}
    >
      <View layout={{ width: 20, alignItems: "center" }}>
        <Icon name="xmark" size={14} color={theme.danger} />
      </View>
      <Text
        fontSize={14}
        color={theme.danger}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flex: 1 }}
      >
        {label}
      </Text>
      <Elapsed
        environmentId={props.environmentId}
        startedAt={snapshot.startedAt}
        endedAt={snapshot.endedAt}
        live={false}
      />
      <Icon name="chevron.right" size={10} color={theme.iconMuted} />
    </Pressable>
  );
}

const PREPARING_STAGES: ReadonlyArray<WorktreeSetupStage> = WORKTREE_SETUP_STAGE_ORDER.filter(
  (id) => id !== "agent",
).map((id) => ({
  id,
  status: "pending",
  startedAt: null,
  endedAt: null,
  percent: null,
  detail: null,
  tail: [],
}));

/** Holds the card's place until the server publishes the first setup snapshot. */
export function WorktreePreparingHeader() {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}>
      <View
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        <SetupLabel label={m(msg("Setting up worktree…"))} color={theme.muted} running />
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
      <View layout={{ paddingTop: 4, paddingBottom: 8 }}>
        {PREPARING_STAGES.map((stage) => (
          <StageRow
            key={stage.id}
            environmentId={null}
            stage={stage}
            scriptName={null}
            setupEndedAt={null}
            compact
          />
        ))}
      </View>
    </View>
  );
}

function SetupDetailsSheet(props: WorktreeSetupCardProps & { readonly onClose: () => void }) {
  const { snapshot, turnStarted, onCancel, onWorkLocally, onClose } = props;
  const theme = useTheme();
  const m = useMessages();
  const canCancel = snapshot.phase === "running" && !turnStarted;

  return (
    <ScrollPage
      gap={6}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {snapshot.stages
        .filter((stage) => stage.id !== "agent")
        .map((stage) => (
          <View key={stage.id} layout={{ gap: 4 }}>
            <StageRow
              environmentId={props.environmentId}
              stage={stage}
              scriptName={snapshot.setupScript?.name ?? null}
              setupEndedAt={snapshot.endedAt}
            />
            {stage.id === "setup-script" &&
            (stage.status === "running" || stage.status === "failed" || stage.tail.length > 0) ? (
              <OutputTail lines={stage.tail} failed={stage.status === "failed"} />
            ) : null}
          </View>
        ))}
      {snapshot.phase === "failed" && snapshot.error ? (
        <Text fontSize={12} color={theme.danger} layout={{ marginLeft: 32, marginTop: 8 }}>
          {snapshot.error}
        </Text>
      ) : null}
      {canCancel ? (
        <View layout={{ marginTop: 12, gap: 12 }}>
          <View layout={{ height: 1 }} style={{ background: theme.border }} />
          <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 12 }}>
            <Button
              label={m(msg("Cancel setup"))}
              tone="danger"
              compact
              onPress={() => {
                onClose();
                onCancel();
              }}
            />
            {onWorkLocally ? (
              <Button
                label={m(msg("Work locally"))}
                tone="secondary"
                compact
                onPress={() => {
                  onClose();
                  onWorkLocally();
                }}
              />
            ) : null}
          </View>
        </View>
      ) : null}
    </ScrollPage>
  );
}

function StageRow(props: {
  /** Null on a placeholder row, whose stage has no start to time from. */
  readonly environmentId: EnvironmentId | null;
  readonly stage: WorktreeSetupStage;
  readonly scriptName: string | null;
  readonly setupEndedAt: string | null;
  readonly visible?: boolean | undefined;
  readonly compact?: boolean;
}) {
  const { environmentId, stage, scriptName, setupEndedAt, compact = false } = props;
  const theme = useTheme();
  const m = useMessages();
  const label =
    stage.id === "setup-script"
      ? (scriptName ?? m(stageLabels[stage.id]))
      : m(stageLabels[stage.id]);
  const detail =
    stage.status === "pending"
      ? null
      : stage.status === "skipped"
        ? (stage.detail ?? m(statusLabels.skipped))
        : stage.id === "checkout" && stage.status === "running" && stage.percent !== null
          ? `${stage.percent}%`
          : stage.detail;

  return (
    <View
      layout={{
        minHeight: compact ? 32 : 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
      }}
      style={{ opacity: stage.status === "pending" ? 0.45 : 1 }}
    >
      <View layout={{ width: 24, alignItems: "center" }}>
        {stage.status === "running" ? (
          <ActivityIndicator />
        ) : (
          <Icon
            name={stageIcons[stage.status]}
            size={14}
            color={
              stage.status === "failed"
                ? theme.danger
                : stage.status === "warning"
                  ? theme.warningForeground
                  : theme.iconMuted
            }
          />
        )}
      </View>
      <SetupLabel
        label={label}
        color={
          stage.status === "failed"
            ? theme.danger
            : stage.status === "running"
              ? theme.muted
              : theme.secondary
        }
        running={stage.status === "running"}
      />
      {detail ? (
        <Text
          fontSize={11}
          color={theme.secondary}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flexShrink: 1 }}
        >
          {detail}
        </Text>
      ) : null}
      {environmentId !== null && stage.status !== "pending" && stage.status !== "skipped" ? (
        <Elapsed
          environmentId={environmentId}
          startedAt={stage.startedAt}
          endedAt={stage.endedAt ?? setupEndedAt}
          live={stage.status === "running"}
          visible={props.visible}
        />
      ) : null}
    </View>
  );
}

const OUTPUT_TAIL_SLOTS = [0, 1, 2, 3] as const;

function OutputTail(props: { readonly lines: ReadonlyArray<string>; readonly failed: boolean }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        marginLeft: 32,
        marginBottom: 8,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 8,
        paddingBottom: 8,
        borderWidth: 1,
      }}
      style={{
        background: props.failed ? theme.dangerBackground : theme.cardAlt,
        borderColor: props.failed ? theme.dangerBorder : theme.border,
        cornerRadius: 8,
      }}
    >
      {OUTPUT_TAIL_SLOTS.map((slot) => (
        <Text
          key={slot}
          fontSize={11}
          lineHeight={18}
          color={props.failed ? theme.danger : theme.secondary}
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.lines[props.lines.length - OUTPUT_TAIL_SLOTS.length + slot] || "\u00a0"}
        </Text>
      ))}
    </View>
  );
}

const SETUP_LABEL_SLOT = { flex: 1, flexDirection: "row", minWidth: 0 } as const;
const SHRINK = { flexShrink: 1 } as const;

/** A setup label; while running it shimmers like apps/mobile's ShimmeringWorkContent. */
function SetupLabel(props: {
  readonly label: string;
  readonly color: string;
  readonly running: boolean;
}) {
  const theme = useTheme();
  const copy = (color: string) => (
    <Text fontSize={14} color={color} numberOfLines={1} iosRenderer="label" layout={SHRINK}>
      {props.label}
    </Text>
  );
  return (
    <View layout={SETUP_LABEL_SLOT}>
      <Shimmer active={props.running} base={copy(props.color)} highlight={copy(theme.foreground)} />
    </View>
  );
}
