import { useAtomValue } from "@effect/atom-react";
import {
  createProviderLibrary,
  memoryGroups,
  memoryDetail,
} from "@t3tools/client-runtime/aiMemory";
import {
  providers,
  providerNames,
  sessionDetail,
  sessionGroups,
  type SessionFilter,
} from "@t3tools/client-runtime/sessionImport";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useState, useSyncExternalStore } from "react";
import { msg, useMessages } from "gt-react-native";
import { View } from "react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { ListSection as Section } from "../../components/ui/ListSection";
import { ListRow } from "../../components/ui/ListRow";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
const Row = ListRow;
function Preview({ text }: { text: string }) {
  const styles = useMarkdownPreviewStyles();
  return (
    <View className="p-4">
      <SelectableMarkdownText markdown={text} textStyle={styles.nativeTextStyle} />
    </View>
  );
}
interface Props {
  environmentId: EnvironmentId;
  onOpen: (threadId: ThreadId) => void;
}
export function ProviderLibrary(props: Props) {
  const m = useMessages();
  const [mode, setMode] = useState<"sessions" | "memory">("sessions");
  return (
    <View className="gap-4">
      <SegmentedControl
        role="tab"
        options={[
          { value: "sessions", label: m(msg("Import CLI Session")) },
          { value: "memory", label: m(msg("AI Memory")) },
        ]}
        selected={mode}
        onSelect={setMode}
      />
      <LibraryBody key={mode} {...props} mode={mode} />
    </View>
  );
}

function LibraryBody({ environmentId, onOpen, mode }: Props & { mode: "sessions" | "memory" }) {
  const m = useMessages();
  const [library] = useState(() =>
    createProviderLibrary(appAtomRegistry, environmentId, serverEnvironment, mode, m),
  );
  const {
    sessions,
    entries,
    busy,
    error,
    document: doc,
    draft,
    projects,
  } = useSyncExternalStore(library.subscribe, library.getSnapshot);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SessionFilter>("all");
  const [selecting, setSelecting] = useState(false);
  const [project, setProject] = useState<ProjectId | null>(null);
  const [limit, setLimit] = useState(30);
  const canImport = useAtomValue(
    serverEnvironment.sessionImportImport.permissionAtom(environmentId),
  );
  const canWrite = useAtomValue(serverEnvironment.aiMemoryWrite.permissionAtom(environmentId));
  const canDelete = useAtomValue(serverEnvironment.aiMemoryDelete.permissionAtom(environmentId));
  const isSessions = mode === "sessions";
  const groups = sessionGroups(sessions, filter, search);
  const files = memoryGroups(entries, search);
  const message = error ?? (busy ? m(msg("Loading…")) : null);
  const count =
    groups.reduce((n, g) => n + g.sessions.length, 0) +
    files.reduce((n, g) => n + g.files.length, 0);
  const status = message ?? (!count ? m(msg("No matches on this host.")) : null);
  if (doc) {
    const remove = () => {
      const title = m(msg("Delete memory file?"));
      const message = m(msg`Permanently delete ${{ path: doc.entry.filePath }} from this host?`);
      const confirmText = m(msg("Delete file"));
      void Dialog.confirm({
        title,
        message,
        confirmText,
        destructive: true,
        onConfirm: () => void library.remove(doc),
      });
    };
    return (
      <View className="gap-4">
        {status && <Text className="text-foreground-muted">{status}</Text>}
        <Section title={doc.entry.title}>
          {draft !== null ? (
            <>
              <Row
                label={m(msg("Save"))}
                disabled={busy || draft === doc.content}
                onPress={() => void library.save()}
              />
              <Row label={m(msg("Cancel"))} disabled={busy} onPress={() => library.edit(null)} />
            </>
          ) : (
            <>
              <Row
                label={m(msg("All files"))}
                description={doc.entry.filePath}
                disabled={busy}
                onPress={library.close}
              />
              {canWrite && doc.entry.editable && (
                <Row label={m(msg("Edit"))} onPress={() => library.edit(doc.content)} />
              )}
              {canDelete && doc.entry.editable && <Row label={m(msg("Delete"))} onPress={remove} />}
            </>
          )}
        </Section>
        {draft === null ? (
          <Preview text={doc.content} />
        ) : (
          <Section>
            <AppTextInput
              multiline
              accessibilityLabel={m(msg("Memory content"))}
              className="min-h-48 p-4 text-foreground"
              value={draft}
              onChangeText={library.edit}
              editable={!busy}
            />
          </Section>
        )}
      </View>
    );
  }
  return (
    <View className="gap-4">
      <Section>
        <AppTextInput
          className="p-4 text-foreground"
          placeholder={m(msg("Search"))}
          value={search}
          onChangeText={setSearch}
        />
        <Row label={m(msg("Refresh"))} disabled={busy} onPress={() => void library.refresh()} />
        {isSessions && (
          <Row
            label={m(msg("Destination project"))}
            description={
              projects.find((p) => p.id === project)?.title ?? m(msg("Match project by folder"))
            }
            onPress={() => setSelecting(!selecting)}
          />
        )}
      </Section>
      {selecting && (
        <Section>
          <Row
            label={m(msg("Match project by folder"))}
            selected={project === null}
            onPress={() => {
              setProject(null);
              setSelecting(false);
            }}
          />
          {projects.map((p) => (
            <Row
              key={p.id}
              label={p.title}
              description={p.workspaceRoot}
              selected={project === p.id}
              onPress={() => {
                setProject(p.id);
                setSelecting(false);
              }}
            />
          ))}
        </Section>
      )}
      {isSessions && (
        <SegmentedControl
          role="tab"
          options={providers.map((value) => ({
            value,
            label: value === "all" ? m(msg("All")) : providerNames[value],
          }))}
          selected={filter}
          onSelect={setFilter}
        />
      )}
      {status && <Text className="text-foreground-muted">{status}</Text>}
      {groups.map(({ provider, sessions: rows }) => (
        <Section title={providerNames[provider]} key={provider}>
          {rows.slice(0, limit).map((s) => (
            <Row
              key={s.id}
              label={s.title}
              description={s.cwd + " · " + sessionDetail(s, m)}
              detail={s.alreadyImportedThreadId ? m(msg("Open")) : m(msg("Import"))}
              disabled={busy || (!canImport && !s.alreadyImportedThreadId)}
              onPress={() => void library.importSession(s, project, onOpen)}
            />
          ))}
        </Section>
      ))}
      {files.map(({ scope, files: rows }) => (
        <Section
          key={scope}
          title={scope === "project" ? m(msg("Project memory")) : m(msg("Global memory"))}
        >
          {rows.slice(0, limit).map((e) => (
            <Row
              key={e.id}
              label={e.title}
              detail={m(providerNames[e.source])}
              description={[e.filePath, memoryDetail(e), e.preview].join(" · ")}
              disabled={busy}
              onPress={() => void library.open(e)}
            />
          ))}
        </Section>
      ))}
      {(groups.some((g) => g.sessions.length > limit) ||
        files.some((g) => g.files.length > limit)) && (
        <Section>
          <Row label={m(msg("Show more"))} onPress={() => setLimit(limit + 30)} />
        </Section>
      )}
    </View>
  );
}
