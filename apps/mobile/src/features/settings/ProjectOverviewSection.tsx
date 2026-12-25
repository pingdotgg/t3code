import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";
import { useAtomValue } from "@effect/atom-react";
import {
  coordinatorChoices,
  readProjectWorkerTarget,
  workerIdentity,
  workerOverviewKey,
  supportsProjectCoordinator,
  coordinatorChoiceLabel,
  coordinatorForm,
  createProjectWorkers,
  coordinatorThreshold,
  createProjectOverview,
  memoryFiles,
  memoryLocation,
  workerGroups,
} from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { environmentPresentations } from "../../state/presentation";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { projectEnvironment } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function ProjectOverviewSection({ member }: { member: EnvironmentProject }) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const ref = { environmentId: member.environmentId, projectId: member.id };
  const [overview] = useState(() =>
    createProjectOverview(appAtomRegistry, projectEnvironment, ref),
  );
  const { busy, saving, error, file, draft } = useAtomValue(overview.state);
  const canEdit = useAtomValue(projectEnvironment.writeMemory.permissionAtom(member.environmentId));
  const label = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      presentations.get(member.environmentId)?.entry.target.label ?? member.environmentId,
  );
  const current = member.coordinator;
  const [form, setForm] = useState(() => coordinatorForm(current));
  if (form.source !== JSON.stringify(current)) setForm(coordinatorForm(current));
  const { threshold, expiry, selected } = form;
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(20);
  const [choosing, setChoosing] = useState(false);
  const configured = useQuietThreadShell(
    current ? scopeThreadRef(member.environmentId, current.threadId) : null,
  );
  const choices = coordinatorChoices(
    ref,
    useAtomValue(environmentThreadShells.threadShellsAtom),
    search,
    configured,
  );
  const selectedThread = choices.find((thread) => thread.id === selected);
  const [topic, setTopic] = useState("");
  const tokenThreshold = coordinatorThreshold(threshold);
  const dirty = file !== null && draft !== file.content;
  const open = (threadId: ThreadId, environmentId?: EnvironmentId) =>
    selectDetail({
      name: "Thread",
      params: { environmentId: environmentId ?? member.environmentId, threadId },
    });
  return (
    <SettingsSection title={gt`Project coordinator`}>
      <View className="gap-3 p-4">
        <Text>{`${label} · ${member.workspaceRoot}`}</Text>
        {current ? (
          <Button label={gt`Open coordinator`} onPress={() => open(current.threadId)} />
        ) : null}
        {canEdit ? (
          <>
            <Button
              label={selectedThread ? coordinatorChoiceLabel(selectedThread) : gt`Choose a thread`}
              onPress={() => setChoosing(!choosing)}
            />
            {choosing ? (
              <>
                <AppTextInput
                  placeholder={gt`Search threads`}
                  value={search}
                  onChangeText={(value) => {
                    setSearch(value);
                    setVisibleCount(20);
                  }}
                />
                {!choices.length ? (
                  <Text>{gt`Start a conversation in this project, then link it here.`}</Text>
                ) : null}
                {choices.slice(0, visibleCount).map((thread) => (
                  <Button
                    key={thread.id}
                    tone="text"
                    label={coordinatorChoiceLabel(thread)}
                    onPress={() => {
                      setForm({ ...form, selected: thread.id });
                      setSearch("");
                      setVisibleCount(20);
                      setChoosing(false);
                    }}
                  />
                ))}
                {choices.length > visibleCount ? (
                  <Button
                    label={gt`Load more`}
                    onPress={() => setVisibleCount(visibleCount + 20)}
                  />
                ) : null}
              </>
            ) : null}
            {selected ? (
              <>
                <Text>{gt`Rollover threshold (tokens)`}</Text>
                <AppTextInput
                  value={threshold}
                  keyboardType="number-pad"
                  onChangeText={(threshold) => setForm({ ...form, threshold })}
                />
                <SettingsSwitchRow
                  icon="clock"
                  label={gt`Also roll over when the prompt cache expires`}
                  value={expiry}
                  onValueChange={(expiry) => setForm({ ...form, expiry })}
                />
                <Button
                  label={gt`Save coordinator`}
                  disabled={busy || dirty || !tokenThreshold}
                  onPress={() =>
                    tokenThreshold &&
                    void overview.configure({
                      threadId: selected,
                      tokenThreshold,
                      rolloverOnCacheExpiry: expiry,
                    })
                  }
                />
              </>
            ) : null}
            {current ? (
              <Button
                label={gt`Unlink`}
                disabled={busy || dirty}
                onPress={() => void overview.configure(null)}
              />
            ) : null}
          </>
        ) : null}
        {current ? <ProjectWorkers key={workerOverviewKey(member)} member={member} /> : null}
        <Text className="font-t3-medium">{gt`Shared project memory`}</Text>
        <Text>{gt`The coordinator and its workers receive standing instructions and the first 200 lines or 16 KiB of MEMORY.md. Topics load on demand.`}</Text>
        {memoryFiles(file).map((name) => (
          <Button
            key={name}
            label={name === "INSTRUCTIONS.md" ? gt`Standing instructions` : name}
            disabled={busy || dirty}
            onPress={() => void overview.open(name)}
          />
        ))}
        {canEdit ? (
          <>
            <AppTextInput
              placeholder={gt`Topic filename`}
              autoCapitalize="none"
              autoCorrect={false}
              value={topic}
              onChangeText={setTopic}
            />
            <Button
              label={gt`Open or create topic`}
              disabled={busy || dirty || !topic.trim()}
              onPress={() => void overview.open(topic.trim())}
            />
          </>
        ) : null}
        {file ? (
          <>
            <Text>{file.name}</Text>
            <AppTextInput
              className="min-h-36"
              multiline
              value={draft}
              editable={!file.truncated && (!busy || saving) && canEdit}
              onChangeText={overview.edit}
            />
            {file.truncated ? (
              <Text>{gt`This preview is read-only. Shorten MEMORY.md on disk to 200 lines and 16 KiB or less, then reload.`}</Text>
            ) : null}
            {file.storagePath ? (
              <Text selectable className="text-xs text-muted-foreground">
                {memoryLocation(file, label)}
              </Text>
            ) : null}
            <Button
              label={dirty ? gt`Discard changes` : gt`Reload`}
              disabled={busy}
              onPress={() => (dirty ? overview.discard() : void overview.open(file.name))}
            />
            <Button
              label={gt`Save`}
              tone="primary"
              disabled={file.truncated || busy || !canEdit || !dirty}
              onPress={() => void overview.save()}
            />
          </>
        ) : null}
        {error ? (
          <Text selectable className="text-destructive">
            {error}
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}

export function CoordinatorOverviewSheet({ route }: StaticScreenProps<ScopedProjectRef>) {
  const member = useProject(route.params);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(route.params.environmentId),
    supportsProjectCoordinator,
  );
  const navigation = useNavigation();
  const gt = useGT();
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Project overview`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="p-4 pb-10"
        >
          {supported && member?.coordinator ? (
            <ProjectWorkers member={member} key={workerOverviewKey(member)} />
          ) : null}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
function ProjectWorkers({ member }: { member: EnvironmentProject }) {
  const m = useMessages();
  const gt = useGT();
  const openLinked = useOpenLinkedThreadRead();
  const openThread = useOpenLinkedThread();
  const open = async (worker: Parameters<typeof readProjectWorkerTarget>[1]) => {
    const target = await readProjectWorkerTarget(
      member.environmentId,
      worker,
      appAtomRegistry.get(environmentPresentations.presentationsAtom),
      appAtomRegistry,
      peerLinkEnvironment,
    );
    if (target.kind === "linked") openLinked(target, target, target.title);
    else openThread({ environmentId: target.environmentId, threadId: target.threadId });
  };
  const [overview] = useState(() =>
    createProjectWorkers(
      appAtomRegistry,
      projectEnvironment.workers,
      environmentThreadShells.threadShellsAtom,
      member,
    ),
  );
  const canEdit = useAtomValue(projectEnvironment.writeMemory.permissionAtom(member.environmentId));
  const { busy, error, workers, nextCursor, candidates } = useAtomValue(overview.state);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to project overview store changes while mounted
  useEffect(overview.watch, [overview]);
  return (
    <View className="gap-3">
      <Button label={gt`Refresh`} disabled={busy} onPress={() => void overview.refresh()} />
      {canEdit ? (
        <Button
          label={candidates ? gt`Cancel` : gt`Link existing thread`}
          disabled={busy}
          onPress={() => void overview.showCandidates(!candidates)}
        />
      ) : null}
      {workers
        ? workerGroups(workers, candidates).map(({ state, label, rows }) => (
            <View key={state} className="gap-2">
              <Text>
                {m(label)} · {rows.length}
              </Text>
              {rows.map((row) => (
                <View key={`${row.environmentId}:${row.threadId}`}>
                  <Button label={row.title} tone="text" onPress={() => void open(row)} />
                  <Text className="text-xs text-muted-foreground">
                    {workerIdentity(row, member)}
                  </Text>
                  <Text>{row.summary}</Text>
                  {canEdit ? (
                    <Button
                      tone="text"
                      disabled={busy}
                      label={candidates ? gt`Link worker` : gt`Unlink worker`}
                      onPress={() =>
                        void overview.setLinked(projectEnvironment.update, row, candidates)
                      }
                    />
                  ) : null}
                  {row.pullRequest ? (
                    <Button
                      label={gt`Pull request`}
                      onPress={() => void tryOpenExternalUrl(row.pullRequest!)}
                    />
                  ) : null}
                </View>
              ))}
            </View>
          ))
        : null}
      {nextCursor ? (
        <Button label={gt`Load more`} disabled={busy} onPress={() => void overview.refresh(true)} />
      ) : null}
      {error ? <Text className="text-destructive">{error}</Text> : null}
    </View>
  );
}
