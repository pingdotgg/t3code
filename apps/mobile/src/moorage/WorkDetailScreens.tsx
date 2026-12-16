/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { WorkRow } from "@t3tools/client-runtime/moorage-sample-work";
import { useState, type ReactNode } from "react";
import { Alert, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../components/ui/AppBar";
import { AppText as Text, AppTextInput as TextInput } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { ScreenContent } from "../components/ui/ScreenContent";
import { useAdaptiveWorkspaceLayout } from "../features/layout/adaptive-workspace-context";
import { useAndroidWorkspaceBack } from "../features/layout/workspace/useAndroidWorkspaceNavigation";
import { NativeScrollView } from "../native/NativeScrollViewMarker";
import { useProducts } from "./products";
import { StateDot, WorkRowView } from "./WorkRows";
import { findProject } from "./work";
import { addItemNote, decideItem, markItemDone, useMayChangeWork, useWholeRow } from "./workServer";

const KIND = { story: "Story", bug: "Bug", feature: "Feature", epic: "Epic" };
const DONE_FROM: ReadonlyArray<WorkRow["state"]> = ["landed", "on_dev", "released"];

/** Shows what a change said when it was not kept. */
const told = (problem: string | null) => {
  if (problem !== null) Alert.alert("Not saved", problem);
  return problem === null;
};

/** Accept needs the person's words; Reject may have them. */
function Decide({ row }: { readonly row: WorkRow }) {
  const [words, setWords] = useState("");
  const [sending, setSending] = useState(false);
  const decide = async (decision: "accept" | "reject") => {
    if (decision === "accept" && words.trim() === "")
      return Alert.alert("Accept", "Write in your words why you accept it.");
    setSending(true);
    if (told(await decideItem(row, decision, words))) setWords("");
    setSending(false);
  };
  return (
    <View className="gap-3">
      <TextInput
        accessibilityLabel="Your words"
        placeholder="In your words, why yes or why not"
        value={words}
        onChangeText={setWords}
        className="rounded-lg border border-border px-3 py-2 text-base text-foreground"
      />
      <View className="flex-row gap-3">
        <View className="flex-1">
          <Button
            label="Accept"
            tone="primary"
            fullWidth
            disabled={sending}
            onPress={() => void decide("accept")}
          />
        </View>
        <View className="flex-1">
          <Button
            label="Reject"
            fullWidth
            disabled={sending}
            onPress={() => void decide("reject")}
          />
        </View>
      </View>
    </View>
  );
}

function NoteSection({ row }: { readonly row: WorkRow }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  return (
    <Section label="Add a note">
      <TextInput
        accessibilityLabel="A note"
        placeholder="A note on its history"
        multiline
        value={text}
        onChangeText={setText}
        className="min-h-16 rounded-lg border border-border px-3 py-2 text-base text-foreground"
      />
      {text.trim() === "" ? null : (
        <Button
          label="Add note"
          disabled={sending}
          onPress={() => {
            setSending(true);
            void addItemNote(row, text).then((problem) => {
              if (told(problem)) setText("");
              setSending(false);
            });
          }}
        />
      )}
    </Section>
  );
}
const PRIORITY = { p0: "Urgent", p1: "High", p2: "Medium", p3: "Low" };

const notBuilt = (title: string) =>
  Alert.alert(title, "Prototype: this doesn't start anything yet.");

function Page({
  title,
  subtitle,
  action,
  children,
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly action: ReactNode;
  readonly children: ReactNode;
}) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const insets = useSafeAreaInsets();
  const goBack = useAndroidWorkspaceBack();
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={title}
        subtitle={subtitle}
        onBack={layout.usesSplitView ? undefined : goBack}
      />
      <ScreenContent>
        <NativeScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: 24 }}
        >
          {children}
        </NativeScrollView>
        {action ? (
          <View
            className="border-t border-border-subtle px-4 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            {action}
          </View>
        ) : null}
      </ScreenContent>
    </View>
  );
}

function Section({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <View className="gap-1.5 px-5 pt-5">
      <Text className="text-xs font-t3-medium text-foreground-muted">{label}</Text>
      {children}
    </View>
  );
}

function Lines({
  label,
  lines,
}: {
  readonly label: string;
  readonly lines: ReadonlyArray<string>;
}) {
  if (lines.length === 0) return null;
  return (
    <Section label={label}>
      {lines.map((line, index) => (
        <View key={line} className="flex-row gap-2.5 pb-1">
          <Text className="w-5 text-right text-sm tabular-nums text-foreground-muted">
            {index + 1}
          </Text>
          <Text selectable className="min-w-0 flex-1 text-base leading-6 text-foreground">
            {line}
          </Text>
        </View>
      ))}
    </Section>
  );
}

/** A Project that is not on the server's list, or not yet read from it. */
function Gone({ title, loading }: { readonly title: string; readonly loading: boolean }) {
  return (
    <Page title={title} subtitle="" action={null}>
      {loading ? null : (
        <Text className="p-5 text-foreground-muted">This Project was removed.</Text>
      )}
    </Page>
  );
}

export function WorkItemScreen({
  route,
}: StaticScreenProps<{
  readonly slug: string;
  readonly number: number;
}>) {
  const { products, loading } = useProducts();
  const project = findProject(products, route.params.slug);
  const listed = project?.items.find((entry) => entry.number === Number(route.params.number));
  const { row, loading: reading } = useWholeRow(listed);
  const mayChange = useMayChangeWork();
  if (!project) return <Gone title={String(route.params.number)} loading={loading} />;
  if (!row)
    return (
      <Page title={String(route.params.number)} subtitle={project.name} action={null}>
        {loading ? null : <Text className="p-5 text-foreground-muted">This item was removed.</Text>}
      </Page>
    );
  const detail = row.detail;
  const facts = [
    ["Area", row.area || "None"],
    ["Priority", PRIORITY[row.priority]],
    ["Size", row.size?.toUpperCase() ?? "None"],
  ] as const;
  return (
    <Page
      title={`${KIND[row.kind]} ${row.number}`}
      subtitle={`${project.product} / ${project.name}`}
      action={
        !mayChange ? null : row.state === "proposed" ? (
          <Decide row={row} />
        ) : DONE_FROM.includes(row.state) ? (
          <Button
            label="Mark done"
            icon="checkmark"
            tone="primary"
            fullWidth
            onPress={() => void markItemDone(row).then(told)}
          />
        ) : row.kind === "feature" || row.kind === "epic" ? null : row.state === "accepted" ? (
          <Button
            label="Start"
            icon="play.fill"
            tone="primary"
            fullWidth
            onPress={() => notBuilt("Start")}
          />
        ) : null
      }
    >
      <View className="gap-3 px-5 pt-5">
        <View className="flex-row items-center gap-2">
          <StateDot state={row.state} size={10} />
          <Text className="text-sm font-t3-medium text-foreground-muted">{row.stateLabel}</Text>
        </View>
        <Text selectable className="text-xl leading-7 font-t3-bold text-foreground">
          {row.title}
        </Text>
        <View className="flex-row gap-6 pt-1">
          {facts.map(([label, value]) => (
            <View key={label} className="gap-0.5">
              <Text className="text-xs text-foreground-muted">{label}</Text>
              <Text className="text-sm font-t3-medium text-foreground">{value}</Text>
            </View>
          ))}
        </View>
      </View>
      {detail?.purpose ? (
        <Section label="Purpose">
          <Text selectable className="text-base leading-6 text-foreground">
            {detail.purpose}
          </Text>
        </Section>
      ) : null}
      {detail?.problem ? (
        <Section label="Problem">
          <Text selectable className="text-base leading-6 text-foreground">
            {detail.problem}
          </Text>
        </Section>
      ) : null}
      <Lines label="Acceptance" lines={detail?.acceptance ?? []} />
      <Lines label="Requirements" lines={detail?.requirements ?? []} />
      {detail || reading ? null : (
        <Text className="px-5 pt-5 text-sm text-foreground-muted">
          Nothing is written about it yet.
        </Text>
      )}
      {mayChange && row.item ? <NoteSection row={row} /> : null}
    </Page>
  );
}

const GROUPS: ReadonlyArray<{ label: string; states: ReadonlyArray<WorkRow["state"]> }> = [
  { label: "Building", states: ["in_progress"] },
  { label: "Ready", states: ["accepted"] },
  { label: "Proposed", states: ["proposed"] },
  { label: "Merged", states: ["landed"] },
  { label: "On dev", states: ["on_dev"] },
  { label: "Released", states: ["released"] },
  { label: "Done", states: ["done"] },
  { label: "Rejected", states: ["rejected"] },
];

export function MilestoneScreen({
  route,
}: StaticScreenProps<{
  readonly slug: string;
  readonly milestone: string;
}>) {
  const navigation = useNavigation();
  const [expanded, setExpanded] = useState(false);
  const { products, loading } = useProducts();
  const project = findProject(products, route.params.slug);
  const milestone = project?.milestones.find((entry) => entry.key === route.params.milestone);
  const members = project?.items.filter((row) => milestone?.numbers.includes(row.number)) ?? [];
  const proposed = members.filter((row) => row.state === "proposed").length;
  const groups = GROUPS.map((group) => ({
    ...group,
    rows: members.filter((row) => group.states.includes(row.state)),
  })).filter((group) => group.rows.length > 0);
  if (!project) return <Gone title="Milestone" loading={loading} />;
  const openItem = (row: WorkRow) =>
    navigation.dispatch(StackActions.push("WorkItem", { slug: project.slug, number: row.number }));
  return (
    <Page
      title="Milestone"
      subtitle={`${project.product} / ${project.name}`}
      action={
        <Button
          label={proposed > 0 ? `Accept ${proposed} and run` : "Run"}
          icon="play.fill"
          tone="primary"
          fullWidth
          onPress={() => notBuilt("Run")}
        />
      }
    >
      <View className="gap-2 px-5 pt-5 pb-2">
        <Text selectable className="text-xl leading-7 font-t3-bold text-foreground">
          {milestone?.title ?? "Milestone"}
        </Text>
        {milestone?.outcome ? (
          <>
            <Text
              className="text-base leading-6 text-foreground-muted"
              numberOfLines={expanded ? undefined : 3}
            >
              {milestone.outcome}
            </Text>
            {milestone.outcome.length > 140 ? (
              <Pressable
                accessibilityRole="button"
                hitSlop={8}
                onPress={() => setExpanded(!expanded)}
              >
                <Text className="text-sm font-t3-medium text-primary-text">
                  {expanded ? "Show less" : "Show more"}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : null}
      </View>
      {groups.map((group) => (
        <View key={group.label} className="pt-3">
          <Text className="px-5 pb-1 text-xs font-t3-medium text-foreground-muted">
            {group.label} · {group.rows.length}
          </Text>
          {group.rows.map((row) => (
            <WorkRowView key={row.number} row={row} onPress={() => openItem(row)} />
          ))}
        </View>
      ))}
    </Page>
  );
}
