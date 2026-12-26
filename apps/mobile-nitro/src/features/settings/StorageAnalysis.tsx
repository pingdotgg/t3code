import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostStorageAnalyzeInput,
  HostStorageAnalysis,
  HostStorageEntry,
  HostStorageManageInput,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useEffect, useRef, useState } from "react";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert, confirmAlert, copyText, prompt } from "../../ui/uikit.ts";
import { TextBlock } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";

export function StorageAnalysis({
  environmentId,
  mount,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly mount: string;
  readonly onBack: () => void;
}) {
  const m = useMessages();
  const [request, setRequest] = useState<HostStorageAnalyzeInput>({
    mount,
  });
  const [result, setResult] = useState<AtomCommandResult<HostStorageAnalysis, unknown> | null>(
    null,
  );
  const [limit, setLimit] = useState(50);
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const permission = serverEnvironment.manageStorage.permissionAtom(environmentId);
  const canManage = useAtomValue(permission);
  const host =
    useAtomValue(
      environmentPresentations.presentationsAtom,
      (hosts) => hosts.get(environmentId)?.entry.target.label,
    ) ?? environmentId;
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    if (appAtomRegistry.get(serverEnvironment.analyzeStorage.permissionAtom(environmentId))) {
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.analyzeStorage,
        { environmentId, input: request },
        { signal: controller.signal, reportFailure: false },
      ).then((response) => {
        if (!controller.signal.aborted) setResult(response);
      });
    }
    return () => controller.abort();
  }, [environmentId, request]);
  const folder = result?._tag === "Success" ? result.value : null;
  const path = folder?.path ?? request.path ?? mount;
  const open = (next: string) => {
    active.current?.abort();
    setResult(null);
    setLimit(50);
    setRequest({ mount, path: next });
  };
  const manage = async (entry: HostStorageEntry, action: HostStorageManageInput["action"]) => {
    const controller = active.current;
    const revision = entry.revision;
    if (!revision || busy || !canManage || !controller || controller.signal.aborted) return;
    let destination: string | undefined;
    if (action === "trash") {
      const confirmed = await confirmAlert({
        title: m(msg("Move to Trash?")),
        message: m(
          msg`Move ${{ path: entry.path }} to Trash on ${{ host }}? Empty the Trash on that host to free disk space.`,
        ),
        confirmTitle: m(msg("Move to Trash")),
        destructive: true,
      });
      if (!confirmed) return;
    } else {
      const rename = action === "rename";
      destination = await prompt({
        title: rename
          ? m(msg`Rename ${{ name: entry.name }}`)
          : m(msg`Move ${{ name: entry.name }}`),
        message: rename
          ? m(msg`Enter a new name for this item on ${{ host }}.`)
          : m(msg`Enter the full path to an existing folder on the same disk on ${{ host }}.`),
        initialValue: rename ? entry.name : path,
        confirmText: rename ? m(msg("Rename")) : m(msg("Move")),
      });
      if (destination === undefined) return;
      if (!destination.trim()) {
        alert(
          m(msg("Could not update item")),
          rename ? m(msg("Enter a name.")) : m(msg("Enter a destination folder.")),
        );
        return;
      }
    }
    if (controller.signal.aborted || !appAtomRegistry.get(permission)) return;
    setBusy(true);
    const input = {
      mount,
      path: entry.path,
      revision,
      action,
      ...(destination === undefined ? {} : { destination }),
    };
    const response = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.manageStorage,
      { environmentId, input },
      { reportFailure: false },
    );
    if (controller.signal.aborted) return;
    setBusy(false);
    if (response._tag === "Failure")
      alert(
        m(msg("Could not update item")),
        isUnknownRequestTag(response.cause)
          ? m(msg("Update the client and server to compatible versions."))
          : atomCommandFailureMessage(response, m),
      );
    open(path);
  };
  return (
    <View layout={{ gap: 16 }}>
      <GroupedSection
        problem={
          result?._tag === "Failure"
            ? isUnknownRequestTag(result.cause)
              ? m(msg("Update the client and server to compatible versions."))
              : atomCommandFailureMessage(result, m)
            : undefined
        }
      >
        <GroupedRow
          title={m(msg("All disks"))}
          icon="internaldrive"
          disabled={busy}
          onPress={onBack}
        />
        <TextBlock
          title={path}
          lines={[
            folder ? formatBytes(folder.totalBytes) : null,
            folder?.partial ? m(msg("Partial results. Some files could not be measured.")) : null,
          ]}
        />
        <GroupedRow title={m(msg("Copy path"))} icon="doc.on.doc" onPress={() => copyText(path)} />
        {folder?.parent ? (
          <GroupedRow
            title={m(msg("Parent folder"))}
            icon="folder"
            disabled={busy}
            onPress={() => open(folder.parent!)}
          />
        ) : null}
        <GroupedRow
          title={result ? m(msg("Rescan")) : m(msg("Analyzing storage…"))}
          icon="arrow.clockwise"
          disabled={result === null || busy}
          onPress={() => open(path)}
        />
      </GroupedSection>
      {folder ? (
        <GroupedSection title={m(msg("Files and folders"))}>
          {folder.entries.length === 0 ? <TextBlock lines={[m(msg("No entries found"))]} /> : null}
          {folder.entries.slice(0, limit).map((entry) => (
            <View
              key={entry.path}
              layout={{ flexDirection: "row", alignItems: "center", paddingRight: 8 }}
            >
              <View layout={{ flex: 1 }}>
                <GroupedRow
                  icon={entry.directory ? "folder" : "doc.on.doc"}
                  title={entry.name}
                  detail={
                    folder.partial && entry.bytes === 0
                      ? m(msg("Unknown"))
                      : formatBytes(entry.bytes)
                  }
                  {...(!entry.directory ? { subtitle: m(msg("Copy path")) } : {})}
                  chevron={entry.directory}
                  disabled={busy}
                  onPress={() => (entry.directory ? open(entry.path) : copyText(entry.path))}
                />
              </View>
              {canManage && entry.revision ? (
                <EllipsisMenu
                  accessibilityTitle={m(msg`Manage ${{ name: entry.name }}`)}
                  disabled={busy}
                  items={[
                    { id: "copy", title: m(msg("Copy path")), systemImage: "doc.on.doc" },
                    { id: "rename", title: m(msg("Rename")), systemImage: "pencil" },
                    { id: "move", title: m(msg("Move")), systemImage: "folder" },
                    {
                      id: "trash",
                      title: m(msg("Move to Trash")),
                      systemImage: "trash",
                      destructive: true,
                    },
                  ]}
                  onSelect={(id) => {
                    if (id === "copy") copyText(entry.path);
                    if (id === "rename" || id === "move" || id === "trash") void manage(entry, id);
                  }}
                />
              ) : null}
            </View>
          ))}
          {folder.entries.length > limit ? (
            <GroupedRow title={m(msg("Show more"))} onPress={() => setLimit(limit + 50)} />
          ) : null}
        </GroupedSection>
      ) : null}
    </View>
  );
}
