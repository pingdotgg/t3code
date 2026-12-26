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
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";

export function StorageAnalysis({
  environmentId,
  mount,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly mount: string;
  readonly onBack: () => void;
}) {
  const gt = useGT();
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
    useEnvironments().presentationById.get(environmentId)?.entry.target.label ?? environmentId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The host scan belongs to this selected folder and must end when it leaves the screen.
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
  const manage = (entry: HostStorageEntry, action: HostStorageManageInput["action"]) => {
    const controller = active.current;
    const revision = entry.revision;
    if (!revision || busy || !canManage || !controller || controller.signal.aborted) return;
    const submit = (destination?: string) => {
      if (controller.signal.aborted || !appAtomRegistry.get(permission)) return;
      if (destination !== undefined && !destination.trim()) {
        Dialog.alert(
          gt`Could not update item`,
          action === "move" ? gt`Enter a destination folder.` : gt`Enter a name.`,
        );
        return;
      }
      setBusy(true);
      const input = {
        mount,
        path: entry.path,
        revision,
        action,
        ...(destination === undefined ? {} : { destination }),
      };
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.manageStorage,
        { environmentId, input },
        { reportFailure: false },
      ).then((response) => {
        if (controller.signal.aborted) return;
        setBusy(false);
        if (response._tag === "Failure")
          Dialog.alert(
            gt`Could not update item`,
            isUnknownRequestTag(response.cause)
              ? gt`Update the client and server to compatible versions.`
              : atomCommandFailureMessage(response, m),
          );
        open(path);
      });
    };
    if (action === "trash") {
      void Dialog.confirm({
        title: gt`Move to Trash?`,
        message: gt`Move ${{ path: entry.path }} to Trash on ${{ host }}? Empty the Trash on that host to free disk space.`,
        confirmText: gt`Move to Trash`,
        destructive: true,
        onConfirm: () => submit(),
      });
    } else {
      const rename = action === "rename";
      void Dialog.prompt({
        title: rename ? gt`Rename ${{ name: entry.name }}` : gt`Move ${{ name: entry.name }}`,
        message: rename
          ? gt`Enter a new name for this item on ${{ host }}.`
          : gt`Enter the full path to an existing folder on the same disk on ${{ host }}.`,
        initialValue: rename ? entry.name : path,
        confirmText: rename ? gt`Rename` : gt`Move`,
        onConfirm: submit,
      });
    }
  };
  return (
    <>
      <ListSection
        problem={
          result?._tag === "Failure"
            ? isUnknownRequestTag(result.cause)
              ? gt`Update the client and server to compatible versions.`
              : atomCommandFailureMessage(result, m)
            : undefined
        }
      >
        <ListActionRow
          label={gt`All disks`}
          icon="internaldrive"
          disabled={busy}
          onPress={onBack}
        />
        <View className="gap-1.5 px-4 py-3">
          <Text selectable className="font-t3-medium text-foreground">
            {path}
          </Text>
          {folder ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {formatBytes(folder.totalBytes)}
            </Text>
          ) : null}
          {folder?.partial ? (
            <Text
              textRole="footnote"
              className="text-foreground-muted"
            >{gt`Partial results. Some files could not be measured.`}</Text>
          ) : null}
        </View>
        <ListActionRow
          label={gt`Copy path`}
          icon="doc.on.doc"
          onPress={() => void Clipboard.setStringAsync(path)}
        />
        {folder?.parent ? (
          <ListActionRow
            label={gt`Parent folder`}
            icon="folder"
            disabled={busy}
            onPress={() => open(folder.parent!)}
          />
        ) : null}
        <ListActionRow
          label={result ? gt`Rescan` : gt`Analyzing storage…`}
          icon="arrow.clockwise"
          loading={result === null || busy}
          onPress={() => open(path)}
        />
      </ListSection>
      {folder ? (
        <ListSection title={gt`Files and folders`}>
          {folder.entries.length === 0 ? (
            <Text className="p-4 text-foreground-muted">{gt`No entries found`}</Text>
          ) : null}
          {folder.entries.slice(0, limit).map((entry) => {
            const size =
              folder.partial && entry.bytes === 0 ? gt`Unknown` : formatBytes(entry.bytes);
            const optionsLabel = gt`Manage ${{ name: entry.name }}`;
            return (
              <View key={entry.path} className="flex-row items-center pr-3">
                <View className="flex-1">
                  {entry.directory ? (
                    <ListRow
                      icon="folder"
                      label={entry.name}
                      detail={size}
                      disabled={busy}
                      onPress={() => open(entry.path)}
                    />
                  ) : (
                    <ListActionRow
                      icon="doc.on.doc"
                      label={entry.name}
                      detail={size}
                      description={gt`Copy path`}
                      onPress={() => void Clipboard.setStringAsync(entry.path)}
                    />
                  )}
                </View>
                {canManage && entry.revision && !busy ? (
                  <Menu
                    accessible
                    accessibilityRole="button"
                    accessibilityLabel={optionsLabel}
                    title={entry.name}
                    actions={[
                      { id: "copy", title: gt`Copy path`, image: "doc.on.doc" },
                      { id: "rename", title: gt`Rename`, image: "pencil" },
                      { id: "move", title: gt`Move`, image: "folder" },
                      {
                        id: "trash",
                        title: gt`Move to Trash`,
                        image: "trash",
                        attributes: { destructive: true },
                      },
                    ]}
                    onPressAction={({ nativeEvent: { event } }) => {
                      if (event === "copy") void Clipboard.setStringAsync(entry.path);
                      if (event === "rename" || event === "move" || event === "trash")
                        manage(entry, event);
                    }}
                  >
                    <ControlPill icon="ellipsis" accessibilityLabel={optionsLabel} />
                  </Menu>
                ) : null}
              </View>
            );
          })}
          {folder.entries.length > limit ? (
            <ListActionRow label={gt`Show more`} onPress={() => setLimit(limit + 50)} />
          ) : null}
        </ListSection>
      ) : null}
    </>
  );
}
