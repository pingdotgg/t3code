import { useAtomValue } from "@effect/atom-react";
import {
  describeMinecraftModInstall,
  minecraftModsBlocker,
} from "@t3tools/client-runtime/minecraftMods";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type InstalledMinecraftMod,
  type MinecraftModFolder,
  minecraftModFolderLabel,
  type MinecraftModInstallInput,
} from "@t3tools/contracts";
import type { DocumentPickerAsset } from "expo-document-picker";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { pickModFile, uploadModFile } from "../../lib/modFile";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

export function SettingsMinecraftModsRouteScreen() {
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const [chosenId, setChosenId] = useState<EnvironmentId | null>(null);
  const environment =
    environments.find((candidate) => candidate.environmentId === chosenId) ??
    environments.find((candidate) => candidate.connection.phase === "connected") ??
    environments[0];

  return (
    <SettingsScreen title="Minecraft mods">
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {environments.length > 1 ? (
          <SettingsSection title="Machine">
            {environments.map(({ environmentId, label }, index) => (
              <ListChoiceRow
                key={environmentId}
                label={label}
                selected={environmentId === environment?.environmentId}
                separated={index > 0}
                onPress={() => setChosenId(environmentId)}
              />
            ))}
          </SettingsSection>
        ) : null}
        {environment ? (
          <MachineMods key={environment.environmentId} environment={environment} />
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            Connect a machine to install mods.
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

type Outcome = { readonly failed: boolean; readonly text: string };

const failureText = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The mod could not be installed.";

function MachineMods({ environment }: { readonly environment: EnvironmentPresentation }) {
  const { environmentId, label } = environment;
  const capabilities = environment.serverConfig?.environment.capabilities;
  const connected = environment.connection.phase === "connected";
  const supported = capabilities ? capabilities.minecraftMods === true : null;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canInstall = useAtomValue(
    serverEnvironment.installMinecraftMod.permissionAtom(environmentId),
  );
  const canRemove = useAtomValue(
    serverEnvironment.removeMinecraftMod.permissionAtom(environmentId),
  );
  const mods = useEnvironmentQuery(
    connected && supported && canRead
      ? serverEnvironment.minecraftMods({ environmentId, input: {} })
      : null,
  );
  const install = useAtomCommand(serverEnvironment.installMinecraftMod, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.removeMinecraftMod, { reportFailure: false });

  const [source, setSource] = useState("");
  const [file, setFile] = useState<DocumentPickerAsset | null>(null);
  const [folderId, setFolderId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const folders = mods.data?.folders ?? [];
  const target = folders.find((folder) => folder.id === folderId);
  const blocker = minecraftModsBlocker({ machine: label, connected, supported, mods: mods.data });

  const run = async (action: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setOutcome(null);
    try {
      setOutcome({ failed: false, text: await action() });
    } catch (error) {
      setOutcome({ failed: true, text: failureText(error) });
    }
    mods.refresh();
    setBusy(false);
  };

  const installMod = (chosenFile: DocumentPickerAsset | null) =>
    run(async () => {
      const mod: MinecraftModInstallInput["mod"] = chosenFile
        ? { attachmentId: await uploadModFile(environmentId, chosenFile) }
        : { source: source.trim() };
      const result = await install({
        environmentId,
        input: { mod, ...(target ? { folderId: target.id } : {}) },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      setSource("");
      setFile(null);
      return describeMinecraftModInstall(result.value);
    });

  const chooseFile = async () => {
    try {
      const chosen = await pickModFile();
      if (chosen === null) return;
      setFile(chosen);
      await installMod(chosen);
    } catch (error) {
      setOutcome({ failed: true, text: failureText(error) });
    }
  };

  const confirmRemove = (folder: MinecraftModFolder, mod: InstalledMinecraftMod) =>
    Dialog.confirm({
      title: `Remove ${mod.name}?`,
      message: `This deletes its file from ${minecraftModFolderLabel(folder)} in Lunar.`,
      confirmText: "Remove",
      destructive: true,
      onConfirm: () =>
        void run(async () => {
          const result = await remove({
            environmentId,
            input: { folderId: folder.id, fileName: mod.fileName },
          });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          return `Removed ${mod.name} from ${minecraftModFolderLabel(folder)}.`;
        }),
    });

  if (blocker !== null || mods.error !== null) {
    return (
      <View className="gap-4">
        <Text className="px-2 text-base text-foreground-muted">{blocker ?? mods.error}</Text>
        {connected && supported ? (
          <Button
            label="Check again"
            size="compact"
            loading={mods.isPending}
            onPress={mods.refresh}
          />
        ) : null}
      </View>
    );
  }
  if (!canRead || mods.data === null) {
    return (
      <Text className="px-2 text-base text-foreground-muted">
        {canRead ? "Loading mods…" : `This connection cannot see the mods on ${label}.`}
      </Text>
    );
  }

  return (
    <>
      <SettingsSection
        title="Install a mod in Lunar Client"
        footer={
          canInstall
            ? "Use a Modrinth or GitHub link, a mod’s Modrinth name, or a .jar file."
            : `This connection can see mods on ${label} but cannot change them.`
        }
      >
        <View className="gap-3 px-4 py-3">
          <AppTextInput
            accessibilityLabel="Mod link or name"
            placeholder="https://modrinth.com/mod/…"
            value={file?.name ?? source}
            onChangeText={setSource}
            editable={file === null && !busy && canInstall}
            maxLength={4096}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
          />
          <View className="flex-row flex-wrap items-center gap-2">
            <Button
              label="Install"
              tone="primary"
              size="compact"
              loading={busy}
              disabled={!canInstall || (file === null && source.trim() === "")}
              onPress={() => void installMod(file)}
            />
            {file ? (
              <Button
                label="Clear file"
                size="compact"
                disabled={busy}
                onPress={() => setFile(null)}
              />
            ) : (
              <Button
                label="Choose file"
                size="compact"
                disabled={busy || !canInstall}
                onPress={() => void chooseFile()}
              />
            )}
          </View>
        </View>
      </SettingsSection>
      {outcome ? (
        <Notice message={outcome.text} tone={outcome.failed ? "danger" : "default"} />
      ) : null}
      {folders.length > 1 ? (
        <SettingsSection title="Install to">
          <ListChoiceRow
            label="Every version the mod supports"
            selected={target === undefined}
            disabled={busy}
            onPress={() => setFolderId(null)}
          />
          {folders.map((folder) => (
            <ListChoiceRow
              key={folder.id}
              label={minecraftModFolderLabel(folder)}
              description={folder.profile}
              selected={folder.id === target?.id}
              separated
              disabled={busy}
              onPress={() => setFolderId(folder.id)}
            />
          ))}
        </SettingsSection>
      ) : null}
      {folders.map((folder) => (
        <SettingsSection
          key={folder.id}
          title={`${minecraftModFolderLabel(folder)} · ${folder.profile}`}
          footer={
            folder.mods.length === 0 ? undefined : canRemove ? "Tap a mod to remove it." : undefined
          }
        >
          {folder.mods.length === 0 ? (
            <Text className="px-4 py-3 text-base text-foreground-muted">No mods added yet.</Text>
          ) : (
            folder.mods.map((mod) => (
              <ListActionRow
                key={mod.fileName}
                label={mod.name}
                description={mod.version ?? undefined}
                disabled={busy || !canRemove}
                onPress={() => confirmRemove(folder, mod)}
              />
            ))
          )}
        </SettingsSection>
      ))}
    </>
  );
}
