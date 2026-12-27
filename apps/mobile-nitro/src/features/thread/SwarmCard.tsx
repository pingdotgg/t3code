// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { useAtomValue } from "@effect/atom-react";
import { swarmPresentation, swarmTaskLabel } from "@t3tools/client-runtime/swarm";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmAction } from "@t3tools/contracts/swarm";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function SwarmCard({ environmentId, threadId }: ScopedThreadRef) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const result = useAtomValue(serverEnvironment.swarmLive({ environmentId, input: { threadId } }));
  const swarm = AsyncResult.getOrElse(result, () => null);
  const allowed = useAtomValue(serverEnvironment.controlSwarm.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toggle, setToggle] = useState<{ id: string; expanded: boolean } | null>(null);
  if (!swarm) return null;
  const view = swarmPresentation(swarm);
  const expanded = toggle?.id === swarm.id ? toggle.expanded : view.controls.length > 0;
  const act = async (action: SwarmAction) => {
    setBusy(true);
    const outcome = await runAtomCommand(appAtomRegistry, serverEnvironment.controlSwarm, {
      environmentId,
      input: { id: swarm.id, action },
    });
    setBusy(false);
    setError(
      outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)
        ? atomCommandFailureMessage(outcome, m)
        : null,
    );
  };
  return (
    <View layout={{ gap: 4, padding: 10 }} style={{ background: theme.subtle, cornerRadius: 14 }}>
      <Pressable
        layout={{ minHeight: 44, justifyContent: "center" }}
        onPress={() => setToggle({ id: swarm.id, expanded: !expanded })}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {expanded ? "▾ " : "▸ "}
          {m(view.heading)} · {swarm.title}
        </Text>
        <Text fontSize={12} color={theme.muted}>
          {m(view.progress)}
        </Text>
      </Pressable>
      {error ? (
        <Text fontSize={13} color={theme.danger}>
          {error}
        </Text>
      ) : null}
      {expanded ? (
        <>
          <ScrollView contentInsetAdjustmentBehavior="never" layout={{ height: 160 }}>
            <ScrollViewContent layout={{ gap: 4 }}>
              <Text fontSize={12} color={theme.muted}>
                {m(view.limits)}
              </Text>
              {view.verifier ? (
                <Text fontSize={12} color={theme.foreground}>
                  {m(view.verifier)}
                </Text>
              ) : null}
              {view.notices.map((notice) => (
                <Text key={m(notice)} fontSize={12} color={theme.foreground}>
                  {m(notice)}
                </Text>
              ))}
              {swarm.tasks.map((task) => {
                const { workerThreadId, verifierThreadId } = task;
                return (
                  <View key={task.id} layout={{ gap: 4, paddingTop: 6 }}>
                    <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                      {task.probe ? m(msg("Probe")) + " · " : ""}
                      {task.title} · {m(swarmTaskLabel(task))}
                    </Text>
                    <Text fontSize={12} color={theme.muted}>
                      {task.target.instanceId} / {task.target.model}
                    </Text>
                    <Text fontSize={13} color={theme.foreground}>
                      {swarm.status === "proposed" ? task.prompt : task.detail}
                    </Text>
                    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                      {workerThreadId ? (
                        <Button
                          compact
                          label={m(msg("Open worker"))}
                          onPress={() =>
                            navigation.push("Thread", {
                              environmentId,
                              threadId: workerThreadId,
                              title: task.title,
                              subtitle: "",
                            })
                          }
                        />
                      ) : null}
                      {verifierThreadId ? (
                        <Button
                          compact
                          label={m(msg("Verifier"))}
                          onPress={() =>
                            navigation.push("Thread", {
                              environmentId,
                              threadId: verifierThreadId,
                              title: task.title,
                              subtitle: "",
                            })
                          }
                        />
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
          {allowed ? (
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {view.controls.map(({ action, label }) => (
                <Button
                  compact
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
