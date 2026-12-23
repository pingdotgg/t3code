import { useAtomValue } from "@effect/atom-react";
import { sessionGrantsScope } from "@t3tools/contracts";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AUTH_SCOPE_OPTIONS,
  sessionPermissionsUnavailableMessage,
} from "@t3tools/shared/authScopeOptions";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { environmentSession } from "../../../state/session";

/** What this phone's own session may do on the environment, folded under a row. */
export function SessionPermissions({
  environmentId,
  connected,
  routeContext = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly routeContext?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const failed = sessionResult._tag === "Failure";
  const [open, setOpen] = useState(false);
  return (
    <>
      <ListActionRow
        icon="checkmark.circle"
        label={gt("Your permissions")}
        onPress={() => setOpen((value) => !value)}
      />
      {open ? (
        <View className="gap-2 px-4 py-3">
          {connected && !failed && !sessionResult.waiting && session?.authenticated ? (
            <>
              <Text className="text-sm text-foreground-muted">
                {routeContext ? (
                  <T>
                    Applies to the route marked In use. Other routes may have different permissions
                    and have not been checked.
                  </T>
                ) : (
                  <T>These permissions apply to this client’s current connection.</T>
                )}
              </Text>
              {AUTH_SCOPE_OPTIONS.map(({ scope, title }) => (
                <Text key={scope} className="text-sm text-foreground">
                  {sessionGrantsScope(session, scope)
                    ? gt("{scope}: Allowed", { scope: messages(title) })
                    : gt("{scope}: Not granted", { scope: messages(title) })}
                </Text>
              ))}
            </>
          ) : (
            <Text className="text-sm text-foreground-muted">
              {sessionPermissionsUnavailableMessage(
                {
                  connected,
                  failed,
                  rejected: !failed && !sessionResult.waiting && session?.authenticated === false,
                },
                messages,
              )}
            </Text>
          )}
        </View>
      ) : null}
    </>
  );
}
