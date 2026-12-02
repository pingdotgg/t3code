import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { McpSignInSheet } from "./McpSignInSheet";

/**
 * An agent's request to sign in to one of its MCP servers, shaped like the other request cards:
 * a card while it waits on the user, one line once it is signed in.
 */
export function McpSignInRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { item } = props.projectedItem;
  const notice = item.type === "system_notice" ? item : undefined;
  const server = notice?.mcpSignIn?.server ?? "";
  const threadId = item.threadId;
  const signedInHere = useAtomValue(
    threadEnvironment.mcpSignedInAtom(props.environmentId, {
      threadId,
      server,
      noticeAt: DateTime.toEpochMillis(item.updatedAt),
    }),
  );
  // After a reload only the server knows the sign-in happened.
  const live = useEnvironmentQuery(
    serverEnvironment.mcpSignInState({
      environmentId: props.environmentId,
      input: { threadId, server },
    }),
  ).data;
  const canSignIn = useAtomValue(
    threadEnvironment.mcpSignInStart.permissionAtom(props.environmentId),
  );
  if (notice === undefined) return null;
  const unavailable = notice.mcpSignIn?.unavailable === true;
  if (!unavailable && (signedInHere || live?.status === "signedIn")) {
    return (
      <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
        <SymbolView name="checkmark" size={13} tintColor={props.iconColor} type="monochrome" />
        <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
          {gt("Signed in to {server}", { server })}
        </Text>
      </View>
    );
  }
  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          {unavailable
            ? gt("Can't sign in to {server}", { server })
            : gt("Sign in to {server}", { server })}
        </Text>
        {notice.message.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            {notice.message}
          </Text>
        ) : null}
      </View>
      {unavailable || !canSignIn ? null : (
        <Button label={gt("Sign in")} onPress={() => setOpen(true)} tone="primary" fullWidth />
      )}
      {open ? (
        <McpSignInSheet
          environmentId={props.environmentId}
          target={{ threadId, server }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}
