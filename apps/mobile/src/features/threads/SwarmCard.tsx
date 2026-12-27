// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { useAtomValue } from "@effect/atom-react";
import { swarmPresentation, swarmTaskLabel } from "@t3tools/client-runtime/swarm";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmAction } from "@t3tools/contracts/swarm";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export function SwarmCard({ environmentId, threadId }: ScopedThreadRef) {
  const m = useMessages();
  const gt = useGT();
  const open = useOpenLinkedThread();
  const { data: swarm } = useEnvironmentQuery(
    serverEnvironment.swarmLive({ environmentId, input: { threadId } }),
  );
  const allowed = useAtomValue(serverEnvironment.controlSwarm.permissionAtom(environmentId));
  const control = useAtomCommand(serverEnvironment.controlSwarm, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toggle, setToggle] = useState<{ id: string; expanded: boolean } | null>(null);
  if (!swarm) return null;
  const view = swarmPresentation(swarm);
  const expanded = toggle?.id === swarm.id ? toggle.expanded : view.controls.length > 0;
  const act = async (action: SwarmAction) => {
    setBusy(true);
    const result = await control({ environmentId, input: { id: swarm.id, action } });
    setBusy(false);
    setError(
      result._tag === "Failure" && !isAtomCommandInterrupted(result)
        ? atomCommandFailureMessage(result, m)
        : null,
    );
  };
  return (
    <View className="mx-3 mb-1 gap-1 rounded-2xl bg-subtle px-3 py-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setToggle({ id: swarm.id, expanded: !expanded })}
        className="min-h-11 justify-center"
      >
        <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
          {expanded ? "▾ " : "▸ "}
          {m(view.heading)} · {swarm.title}
        </Text>
        <Text className="text-xs text-foreground-muted">{m(view.progress)}</Text>
      </Pressable>
      {error ? <Text className="text-sm text-danger">{error}</Text> : null}
      {expanded ? (
        <>
          <ScrollView nestedScrollEnabled className="max-h-44" keyboardShouldPersistTaps="handled">
            <Text className="text-xs text-foreground-muted">{m(view.limits)}</Text>
            {view.verifier ? (
              <Text className="text-xs text-foreground">{m(view.verifier)}</Text>
            ) : null}
            {view.notices.map((notice) => (
              <Text key={m(notice)} className="text-xs text-foreground">
                {m(notice)}
              </Text>
            ))}
            {swarm.tasks.map((task) => {
              const { workerThreadId, verifierThreadId } = task;
              return (
                <View key={task.id} className="gap-1 py-2">
                  <Text className="font-t3-medium text-sm text-foreground">
                    {task.probe ? <T>Probe · </T> : null}
                    {task.title} · {m(swarmTaskLabel(task))}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {task.target.instanceId} / {task.target.model}
                  </Text>
                  <Text className="text-sm text-foreground">
                    {swarm.status === "proposed" ? task.prompt : task.detail}
                  </Text>
                  <View className="flex-row flex-wrap gap-1">
                    {workerThreadId ? (
                      <Button
                        size="compact"
                        label={gt`Open worker`}
                        onPress={() => open({ environmentId, threadId: workerThreadId })}
                      />
                    ) : null}
                    {verifierThreadId ? (
                      <Button
                        size="compact"
                        label={gt`Verifier`}
                        onPress={() => open({ environmentId, threadId: verifierThreadId })}
                      />
                    ) : null}
                  </View>
                </View>
              );
            })}
          </ScrollView>
          {allowed ? (
            <View className="flex-row flex-wrap gap-2">
              {view.controls.map(({ action, label }) => (
                <Button
                  size="compact"
                  key={action}
                  disabled={busy}
                  tone={action === "cancel" ? "secondary" : "primary"}
                  label={m(label)}
                  onPress={() => void act(action)}
                />
              ))}
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
