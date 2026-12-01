import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createDraftSyncController } from "@t3tools/client-runtime/state/plugins";
import { PluginDraftKey, type EnvironmentId, type PluginDraftTarget } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { subscribeAppState, isAppActive } from "../../lib/appState";
import { pluginEnvironment, useEnvironmentPlugins } from "../../state/plugins";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { composerDraftsLoadedAtom } from "../../state/use-composer-drafts";
import { SettingsSection } from "../settings/components/SettingsSection";

const isKey = Schema.is(PluginDraftKey);
const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const secureKey = (environmentId: EnvironmentId) =>
  `t3.plugin.draft.${Array.from(environmentId, (char) =>
    char.codePointAt(0)!.toString(16).padStart(6, "0"),
  ).join("")}`;

const draftKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    Effect.promise(async () => {
      const key = await SecureStore.getItemAsync(secureKey(environmentId), deviceOnly).catch(
        () => null,
      );
      return isKey(key) ? key : null;
    }),
  ),
);

function useDraftPermission(environmentId: EnvironmentId) {
  const allowed = useAtomValue(pluginEnvironment.saveDraft.permissionAtom(environmentId));
  const interactive = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    (result) =>
      AsyncResult.isSuccess(result) &&
      (result.value.sessionMethod === "browser-session-cookie" ||
        result.value.sessionMethod === "dpop-access-token"),
  );
  return allowed && interactive;
}

function writeDraftKey(environmentId: EnvironmentId, next: string | null) {
  const storageKey = secureKey(environmentId);
  return next === null
    ? SecureStore.deleteItemAsync(storageKey, deviceOnly)
    : SecureStore.setItemAsync(storageKey, next, deviceOnly);
}

export function DraftSyncEnrollment({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canEnroll = useDraftPermission(environmentId);
  const result = useAtomValue(draftKeyAtom(environmentId));
  const refresh = useAtomRefresh(draftKeyAtom(environmentId));
  const key = AsyncResult.getOrElse(result, () => null);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  async function setKey(next: string | null) {
    if (pending) return;
    setPending(true);
    setError(false);
    const saved = await writeDraftKey(environmentId, next).then(
      () => true,
      () => false,
    );
    if (saved) {
      setInput("");
      refresh();
    } else {
      setError(true);
    }
    setPending(false);
  }

  if (!canEnroll || result._tag !== "Success") return null;
  return (
    <SettingsSection title={gt("Draft sync on this device")}>
      <View className="gap-3 p-4">
        <Text className="text-sm text-foreground-muted">
          {gt("Use the same private key on each device to share unsent text for existing threads.")}
        </Text>
        {key === null ? (
          <>
            <AppTextInput
              accessibilityLabel={gt("Private draft key")}
              placeholder={gt("Private draft key")}
              className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              value={input}
              onChangeText={setInput}
            />
            <Button
              label={gt("Use key")}
              disabled={pending || !isKey(input.trim())}
              onPress={() => setKey(input.trim())}
            />
            <Button
              label={gt("Create private key")}
              disabled={pending}
              onPress={() => setKey(Crypto.randomUUID())}
            />
          </>
        ) : (
          <>
            <Button label={gt("Copy private key")} onPress={() => copyTextWithHaptic(key)} />
            <Button
              label={gt("Disconnect this device")}
              disabled={pending}
              onPress={() => setKey(null)}
            />
          </>
        )}
        {error ? (
          <Text accessibilityRole="alert">{gt("Could not save draft sync settings.")}</Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}

interface DraftSyncProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: PluginDraftTarget["projectId"];
  readonly threadId: PluginDraftTarget["threadId"];
  readonly text: string;
  readonly apply: (text: string) => void;
}

export function ComposerDraftSync(props: DraftSyncProps) {
  const result = useAtomValue(draftKeyAtom(props.environmentId));
  const hydrated = useAtomValue(composerDraftsLoadedAtom);
  const enrollmentKey = AsyncResult.getOrElse(result, () => null);
  const { result: plugins } = useEnvironmentPlugins(props.environmentId);
  const canSync = useDraftPermission(props.environmentId);
  const enabled =
    AsyncResult.isSuccess(plugins) &&
    plugins.value.installed.some(
      ({ enabled, manifest }) => enabled && manifest.contributes?.composerDraftSync === true,
    );
  if (!enrollmentKey || !enabled || !canSync || !hydrated) return null;
  return (
    <ConnectedDraftSync
      key={`${props.environmentId}:${props.projectId}:${props.threadId}:${enrollmentKey}`}
      {...props}
      draftKey={enrollmentKey}
    />
  );
}

function ConnectedDraftSync(props: DraftSyncProps & { readonly draftKey: string }) {
  const gt = useGT();
  const { environmentId, projectId, threadId, draftKey } = props;
  const [conflict, setConflict] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const save = useAtomCommand(pluginEnvironment.saveDraft, {
    reportFailure: false,
    reportDefect: false,
  });
  const subscription = pluginEnvironment.subscribeDraft({
    environmentId,
    input: { key: draftKey, projectId, threadId },
  });
  const refresh = useAtomRefresh(subscription);
  const result = useAtomValue(subscription);
  const remote = AsyncResult.isSuccess(result) ? result.value : null;
  const controller = useRef<ReturnType<typeof createDraftSyncController> | null>(null);
  const apply = useEffectEvent(props.apply);
  const persist = useEffectEvent(async (revision: number, text: string) => {
    const response = await save({
      environmentId,
      input: { key: draftKey, projectId, threadId, revision, text },
    });
    if (controller.current) setSaveFailed(response._tag !== "Success");
    return response._tag === "Success" ? response.value : null;
  });
  const currentText = useEffectEvent(() => props.text);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- connects the local editor to the mounted remote draft
  useEffect(() => {
    const sync = createDraftSyncController(currentText(), {
      apply: (text) => apply(text),
      conflictChanged: setConflict,
      save: (revision, text) => persist(revision, text),
    });
    controller.current = sync;
    const cancel = subscribeAppState(() => {
      if (!isAppActive()) sync.flush();
    });
    return () => {
      cancel();
      sync.close();
      controller.current = null;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards the editor's local draft to the remote sync controller
  useEffect(() => {
    controller.current?.edit(props.text);
  }, [props.text]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies incoming revisions from the environment subscription
  useEffect(() => {
    if (remote) controller.current?.receive(remote);
  }, [remote]);

  if (!conflict && !saveFailed && result._tag !== "Failure") return null;
  if (!conflict) {
    return (
      <View className="gap-2 px-3 py-2">
        <Text accessibilityRole="alert">{gt("Draft sync is paused.")}</Text>
        <Button
          label={gt("Retry")}
          onPress={() => {
            refresh();
            controller.current?.flush();
          }}
        />
      </View>
    );
  }
  return (
    <View className="gap-2 px-3 py-2">
      <Text accessibilityRole="alert">{gt("Your draft differs from the synced draft.")}</Text>
      <Button label={gt("Keep this draft")} onPress={() => controller.current?.choose("local")} />
      <Button label={gt("Use synced draft")} onPress={() => controller.current?.choose("remote")} />
    </View>
  );
}
