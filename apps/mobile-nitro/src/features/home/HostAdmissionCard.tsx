import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hostAdmissionSummary } from "@t3tools/client-runtime/host-admission-presentation";
import type { ServerConfig } from "@t3tools/contracts";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const MAX_LISTED_THREADS = 5;

function waitingAdmissions(configs: ReadonlyMap<EnvironmentId, ServerConfig>) {
  return [...configs].flatMap(([environmentId, config]) =>
    config.hostAdmission !== undefined && config.hostAdmission.waitingTurns > 0
      ? [{ environmentId, config, admission: config.hostAdmission }]
      : [],
  );
}

/** What the card shows, as a string: the list row changes, and re-measures, only when it does. */
export function hostAdmissionSignature(configs: ReadonlyMap<EnvironmentId, ServerConfig>): string {
  return waitingAdmissions(configs)
    .map(
      ({ environmentId, admission }) =>
        `${environmentId}:${admission.waitingTurns}:${admission.runningTurns}:${admission.maxRunningTurns}:${admission.waitingThreadIds.slice(0, MAX_LISTED_THREADS).join(",")}`,
    )
    .join("\n");
}

/** apps/mobile's HostAdmissionCard: new turns wait here while the host is full or busy, so name them. */
export function HostAdmissionCard(props: { readonly sidebarPane: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const waiting = waitingAdmissions(configs);
  if (waiting.length === 0) return null;
  const muted = props.sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  return (
    <View
      layout={{
        gap: 8,
        paddingLeft: props.sidebarPane ? 8 : 16,
        paddingRight: props.sidebarPane ? 8 : 16,
        paddingBottom: 8,
      }}
    >
      {waiting.map(({ environmentId, config, admission }) => {
        const summary = hostAdmissionSummary(admission, m);
        const listed = admission.waitingThreadIds.slice(0, MAX_LISTED_THREADS);
        const hidden = admission.waitingThreadIds.length - listed.length;
        return (
          <View
            key={environmentId}
            layout={{
              gap: 8,
              borderWidth: 1,
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 12,
              paddingBottom: 12,
            }}
            style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
          >
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="clock" size={14} color={muted} />
              <Text
                fontSize={13}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={2}
                layout={{ flex: 1, minWidth: 0 }}
              >
                {configs.size > 1
                  ? m(msg`${{ environment: config.environment.label }}: ${{ status: summary }}`)
                  : summary}
              </Text>
            </View>
            {listed.map((threadId) => (
              <HostAdmissionThreadRow
                key={threadId}
                environmentId={environmentId}
                threadId={threadId}
              />
            ))}
            {hidden > 0 ? (
              <Text fontSize={12} color={muted}>
                {m(
                  msg`${plural({ count: hidden }, { other: part`and ${{ count: hidden }} more` })}`,
                )}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function HostAdmissionThreadRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const thread = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(
      scopeThreadRef(props.environmentId, props.threadId),
    ),
  );
  return (
    <Pressable
      onPress={() =>
        openAppLink({
          kind: "thread",
          environmentId: props.environmentId,
          threadId: props.threadId,
        })
      }
    >
      <Text fontSize={13} color={theme.foreground} numberOfLines={1} iosRenderer="core-text">
        {thread?.title ?? m(msg("Thread"))}
      </Text>
    </Pressable>
  );
}
