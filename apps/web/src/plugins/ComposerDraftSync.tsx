import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createDraftSyncController } from "@t3tools/client-runtime/state/plugins";
import { PluginDraftKey, type EnvironmentId, type PluginDraftTarget } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { SettingsSection } from "../components/settings/settingsLayout";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { pluginEnvironment } from "../rpc/plugins";
import { useEnvironmentPlugins } from "../state/plugins";
import { environmentSession } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

const keySchema = Schema.NullOr(PluginDraftKey);
const isKey = Schema.is(PluginDraftKey);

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

function useDraftKey(environmentId: EnvironmentId) {
  return useLocalStorage<string | null, string | null>(
    `t3:plugin:draft-key:${environmentId}`,
    null,
    keySchema,
  );
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function DraftSyncEnrollment({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [key, setKey] = useDraftKey(environmentId);
  const [input, setInput] = useState("");
  const canEnroll = useDraftPermission(environmentId);
  if (!canEnroll) return null;
  return (
    <SettingsSection title={gt("Draft sync on this device")}>
      <div className="space-y-3 px-4 py-3">
        <p className="text-body text-muted-foreground">
          <T>Use the same private key on each device to share unsent text for existing threads.</T>
        </p>
        {key === null ? (
          <div className="flex flex-wrap gap-2">
            <Input
              aria-label={gt("Private draft key")}
              autoComplete="off"
              type="password"
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
            <Button
              disabled={!isKey(input.trim())}
              onClick={() => {
                setKey(input.trim());
                setInput("");
              }}
            >
              <T>Use key</T>
            </Button>
            <Button variant="secondary" onClick={() => setKey(newKey())}>
              <T>Create private key</T>
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => void writeTextToClipboard(key)}>
              <T>Copy private key</T>
            </Button>
            <Button variant="secondary" onClick={() => setKey(null)}>
              <T>Disconnect this device</T>
            </Button>
          </div>
        )}
      </div>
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
  const [key] = useDraftKey(props.environmentId);
  const query = useEnvironmentPlugins(props.environmentId);
  const canSync = useDraftPermission(props.environmentId);
  const enabled =
    query.isSuccess &&
    query.data?.installed.some(
      ({ enabled, manifest }) => enabled && manifest.contributes?.composerDraftSync === true,
    );
  if (!key || !enabled || !canSync) return null;
  return (
    <ConnectedDraftSync
      key={`${props.environmentId}:${props.projectId}:${props.threadId}:${key}`}
      {...props}
      draftKey={key}
    />
  );
}

function ConnectedDraftSync(props: DraftSyncProps & { readonly draftKey: string }) {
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
    return () => {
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
      <div className="flex flex-wrap items-center gap-2 px-3 py-2" role="status">
        <T>Draft sync is paused.</T>
        <Button
          size="xs"
          variant="secondary"
          onClick={() => {
            refresh();
            controller.current?.flush();
          }}
        >
          <T>Retry</T>
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-2" role="status">
      <T>Your draft differs from the synced draft.</T>
      <Button size="xs" variant="secondary" onClick={() => controller.current?.choose("local")}>
        <T>Keep this draft</T>
      </Button>
      <Button size="xs" variant="secondary" onClick={() => controller.current?.choose("remote")}>
        <T>Use synced draft</T>
      </Button>
    </div>
  );
}
