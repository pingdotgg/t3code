import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationReadScope,
  type DiscoveredLocalServer,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadServersMenu(
  target: ScopedThreadRef,
  enabled: boolean,
): AppBarMenuItem | null {
  const gt = useGT();
  const messages = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(target.environmentId));
  const { presentation } = useEnvironmentPresentation(target.environmentId);
  const canRead = useEnvironmentScope(target.environmentId, AuthOrchestrationReadScope);
  const canStop = useAtomValue(
    previewEnvironment.stopLocalServer.permissionAtom(target.environmentId),
  );
  const available =
    enabled &&
    config?.environment.capabilities.localServerStop === true &&
    presentation?.connection.phase === "connected";
  const query = useEnvironmentQuery(
    available && canRead
      ? previewEnvironment.discoveredServers({ environmentId: target.environmentId, input: {} })
      : null,
  );
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, { reportFailure: false });
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const servers = (query.data?.servers ?? []).filter(
    (server) =>
      server.terminal?.threadId === target.threadId || server.agent?.threadId === target.threadId,
  );

  const stop = async (server: DiscoveredLocalServer) => {
    if (!available || !canStop || server.pid === null || stoppingKey !== null) return;
    setStoppingKey(`${server.pid}:${server.port}`);
    const result = await stopServer({
      environmentId: target.environmentId,
      input: { pid: server.pid, port: server.port },
    });
    setStoppingKey(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt("Could not stop server"),
        thrownErrorMessage(error, messages) ?? String(error),
      );
    }
  };

  if (servers.length === 0) return null;
  return {
    id: "thread-servers",
    title: gt("Servers", { $context: "thread details section: running dev servers" }),
    inline: true,
    items: servers.map((server) => ({
      id: `stop-server-${server.pid}:${server.port}`,
      title: gt("Stop localhost:{port}", { port: server.port }),
      subtitle: server.processName ?? undefined,
      icon: "stop.fill",
      destructive: true,
      disabled: !canStop || server.pid === null || stoppingKey !== null,
      onPress: () => void stop(server),
    })),
  };
}
