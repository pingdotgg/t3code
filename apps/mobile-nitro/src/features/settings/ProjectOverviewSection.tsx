import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import type { DetailRoutes } from "../../routes.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Atom from "effect/reactivity/Atom";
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
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { openUrl } from "../../platform/native.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, FieldRow, TextBlock, ToggleRow } from "./controls.tsx";

const NO_CONFIGURED_COORDINATOR = Atom.make(null);

export function ProjectOverviewSection({ member }: { member: EnvironmentProject }) {
  const m = useMessages();
  const ref = { environmentId: member.environmentId, projectId: member.id };
  const [overview] = useState(() =>
    createProjectOverview(appAtomRegistry, projectEnvironment, ref),
  );
  const { busy, saving, error, file, draft, editorVersion } = useAtomValue(overview.state);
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
  const configured = useAtomValue(
    current
      ? environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(member.environmentId, current.threadId),
        )
      : NO_CONFIGURED_COORDINATOR,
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
    openAppLink({ kind: "thread", environmentId: environmentId ?? member.environmentId, threadId });
  return (
    <>
      <GroupedSection
        title={m(msg("Project coordinator"))}
        footer={`${label} · ${member.workspaceRoot}`}
      >
        {current ? (
          <ActionRow
            icon="bubble.left"
            title={m(msg("Open coordinator"))}
            onPress={() => open(current.threadId)}
          />
        ) : null}
        {canEdit ? (
          <>
            <ActionRow
              icon="link"
              title={
                selectedThread ? coordinatorChoiceLabel(selectedThread) : m(msg("Choose a thread"))
              }
              onPress={() => setChoosing(!choosing)}
            />
            {choosing ? (
              <>
                <FieldRow
                  placeholder={m(msg("Search threads"))}
                  defaultValue={search}
                  onChange={(value) => {
                    setSearch(value);
                    setVisibleCount(20);
                  }}
                />
                {!choices.length ? (
                  <TextBlock
                    lines={[m(msg("Start a conversation in this project, then link it here."))]}
                  />
                ) : null}
                {choices.slice(0, visibleCount).map((thread) => (
                  <ActionRow
                    key={thread.id}
                    icon="bubble.left"
                    title={coordinatorChoiceLabel(thread)}
                    onPress={() => {
                      setForm({ ...form, selected: thread.id });
                      setSearch("");
                      setVisibleCount(20);
                      setChoosing(false);
                    }}
                  />
                ))}
                {choices.length > visibleCount ? (
                  <ActionRow
                    icon="arrow.down"
                    title={m(msg("Load more"))}
                    onPress={() => setVisibleCount(visibleCount + 20)}
                  />
                ) : null}
              </>
            ) : null}
            {selected ? (
              <>
                <FieldRow
                  label={m(msg("Rollover threshold (tokens)"))}
                  key={form.source}
                  defaultValue={threshold}
                  onChange={(threshold) => setForm({ ...form, threshold })}
                />
                <ToggleRow
                  title={m(msg("Also roll over when the prompt cache expires"))}
                  value={expiry}
                  onChange={(expiry) => setForm({ ...form, expiry })}
                />
                <ActionRow
                  icon="checkmark"
                  title={m(msg("Save coordinator"))}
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
              <ActionRow
                icon="link.badge.minus"
                title={m(msg("Unlink"))}
                disabled={busy || dirty}
                onPress={() => void overview.configure(null)}
              />
            ) : null}
          </>
        ) : null}
      </GroupedSection>
      {current ? <ProjectWorkers key={workerOverviewKey(member)} member={member} /> : null}
      <GroupedSection title={m(msg("Shared project memory"))}>
        <TextBlock
          lines={[
            m(
              msg(
                "The coordinator and its workers receive standing instructions and the first 200 lines or 16 KiB of MEMORY.md. Topics load on demand.",
              ),
            ),
          ]}
        />
        {memoryFiles(file).map((name) => (
          <ActionRow
            key={name}
            icon="doc.text"
            title={name === "INSTRUCTIONS.md" ? m(msg("Standing instructions")) : name}
            disabled={busy || dirty}
            onPress={() => void overview.open(name)}
          />
        ))}
        {canEdit ? (
          <>
            <FieldRow
              verbatim
              placeholder={m(msg("Topic filename"))}
              defaultValue={topic}
              onChange={setTopic}
            />
            <ActionRow
              icon="plus"
              title={m(msg("Open or create topic"))}
              disabled={busy || dirty || !topic.trim()}
              onPress={() => void overview.open(topic.trim())}
            />
          </>
        ) : null}
        {file ? (
          <>
            <FieldRow
              key={`${file.name}:${editorVersion}`}
              label={file.name}
              verbatim
              multiline
              defaultValue={draft}
              disabled={file.truncated || (busy && !saving) || !canEdit}
              onChange={overview.edit}
            />
            {file.truncated || file.storagePath ? (
              <TextBlock
                lines={[
                  file.truncated
                    ? m(
                        msg(
                          "This preview is read-only. Shorten MEMORY.md on disk to 200 lines and 16 KiB or less, then reload.",
                        ),
                      )
                    : null,
                  memoryLocation(file, label),
                ]}
              />
            ) : null}
            <ActionRow
              icon="arrow.clockwise"
              title={dirty ? m(msg("Discard changes")) : m(msg("Reload"))}
              disabled={busy}
              onPress={() => (dirty ? overview.discard() : void overview.open(file.name))}
            />
            <ActionRow
              icon="checkmark"
              title={m(msg("Save"))}
              disabled={file.truncated || busy || !canEdit || !dirty}
              onPress={() => void overview.save()}
            />
          </>
        ) : null}
        {error ? <TextBlock tone="danger" lines={[error]} /> : null}
      </GroupedSection>
    </>
  );
}

function ProjectWorkerRow({
  title,
  summary,
  identity,
  pullRequest,
  onPress,
  link,
}: {
  title: string;
  summary: string;
  identity: string;
  pullRequest: string | undefined;
  link: { candidates: boolean; busy: boolean; onPress: () => void } | undefined;
  onPress: () => void;
}) {
  const m = useMessages();
  return (
    <>
      <ActionRow icon="bubble.left" title={title} onPress={onPress} />
      <TextBlock lines={[identity, summary]} />
      {link ? (
        <ActionRow
          icon={link.candidates ? "plus" : "minus"}
          title={link.candidates ? m(msg("Link worker")) : m(msg("Unlink worker"))}
          disabled={link.busy}
          onPress={link.onPress}
        />
      ) : null}
      {pullRequest ? (
        <ActionRow
          icon="arrow.up.right"
          title={m(msg("Pull request"))}
          onPress={() => openUrl(pullRequest)}
        />
      ) : null}
    </>
  );
}

export function CoordinatorOverviewScreen() {
  const { environmentId, projectId } = useRoute().params as DetailRoutes["CoordinatorOverview"];
  const member = useAtomValue(projectAtomOrNone(environmentId, projectId));
  const theme = useTheme();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    supportsProjectCoordinator,
  );
  const m = useMessages();
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Project overview")) }} />
      <ScrollPage paddingHorizontal={8} paddingBottom={24}>
        {supported && member?.coordinator ? (
          <ProjectWorkers member={member} key={workerOverviewKey(member)} />
        ) : null}
      </ScrollPage>
    </View>
  );
}
function ProjectWorkers({ member }: { member: EnvironmentProject }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const open = async (worker: Parameters<typeof readProjectWorkerTarget>[1]) => {
    const target = await readProjectWorkerTarget(
      member.environmentId,
      worker,
      appAtomRegistry.get(environmentPresentations.presentationsAtom),
      appAtomRegistry,
      peerLinkEnvironment,
    );
    if (target.kind === "linked") navigation.push("LinkedThread", target);
    else openAppLink(target);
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
  useEffect(overview.watch, [overview]);
  return (
    <>
      <GroupedSection>
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Refresh"))}
          disabled={busy}
          onPress={() => void overview.refresh()}
        />
        {canEdit ? (
          <ActionRow
            icon={candidates ? "xmark" : "plus"}
            title={candidates ? m(msg("Cancel")) : m(msg("Link existing thread"))}
            disabled={busy}
            onPress={() => void overview.showCandidates(!candidates)}
          />
        ) : null}
        {error ? <TextBlock tone="danger" lines={[error]} /> : null}
      </GroupedSection>
      {workers
        ? workerGroups(workers, candidates).map(({ state, label, rows }) => (
            <GroupedSection key={state} title={`${m(label)} · ${rows.length}`}>
              {rows.map((row) => (
                <ProjectWorkerRow
                  key={`${row.environmentId}:${row.threadId}`}
                  title={row.title}
                  identity={workerIdentity(row, member)}
                  summary={row.summary}
                  pullRequest={row.pullRequest}
                  onPress={() => void open(row)}
                  link={
                    canEdit
                      ? {
                          candidates,
                          busy,
                          onPress: () =>
                            void overview.setLinked(projectEnvironment.update, row, candidates),
                        }
                      : undefined
                  }
                />
              ))}
            </GroupedSection>
          ))
        : null}
      {nextCursor ? (
        <GroupedSection>
          <ActionRow
            icon="chevron.down"
            title={m(msg("Load more"))}
            disabled={busy}
            onPress={() => void overview.refresh(true)}
          />
        </GroupedSection>
      ) : null}
    </>
  );
}
