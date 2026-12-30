import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isProjectScriptLaunching } from "@t3tools/client-runtime/state/project-script-launch";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
} from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import type { ProjectScript } from "@t3tools/contracts/project";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { projectScriptMenuLabel } from "@t3tools/shared/projectScriptsCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { previewEnvironment } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { useKnownTerminalSessions } from "../../state/terminal.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { showAlert } from "../../ui/uikit.ts";
import {
  resolvePreferredThreadWorktreePath,
  stagePendingTerminalLaunch,
} from "./terminalLaunchContext.ts";
import {
  basename,
  buildTerminalMenuSessions,
  getTerminalStatusLabel,
  nextOpenTerminalId,
  projectScriptMenuIcon,
  resolveProjectScriptTerminalId,
} from "./terminalMenu.ts";

const NO_SERVERS = Atom.make(AsyncResult.initial<never, never>(false));

/**
 * apps/mobile's thread Terminal menu (threadTerminalMenu): the thread's live shells and a new one
 * first, then the project's scripts, as rows of the thread bar's menu. Empty without terminal
 * access.
 */
export function useThreadTerminalMenu(input: {
  readonly threadRef: ScopedThreadRef;
  readonly navigation: StackNavigationProp<DetailRoutes>;
  readonly onOpenTerminal?: (terminalId?: string) => void;
}): ReadonlyArray<MenuItem> {
  const { threadRef, navigation } = input;
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const canRead = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const thread = useAtomValue(environmentThreadDetails.threadOutlineAtom(threadRef));
  const detailWorktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const project = useAtomValue(
    projectAtomOrNone(environmentId, shell?.projectId ?? thread?.projection.thread.projectId),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings = config?.settings;
  const { sessions } = useKnownTerminalSessions({ environmentId, threadId });
  const workspaceRoot = project?.workspaceRoot ?? null;
  const visible = workspaceRoot !== null && project !== null && (canRead || canOperate);
  const connected = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection.phase === "connected",
  );
  const canDiscover = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canStop = useAtomValue(previewEnvironment.stopLocalServer.permissionAtom(environmentId));
  const available =
    visible &&
    connected &&
    canDiscover &&
    config?.environment.capabilities.localServerStop === true;
  const discovered = useAtomValue(
    available ? previewEnvironment.discoveredServers({ environmentId, input: {} }) : NO_SERVERS,
  );
  const [stopping, setStopping] = useState(false);
  if (!visible) return [];

  const servers = (AsyncResult.getOrElse(discovered, () => null)?.servers ?? []).filter(
    (server) => server.terminal?.threadId === threadId || server.agent?.threadId === threadId,
  );
  const stop = async (server: DiscoveredLocalServer) => {
    if (!available || !canStop || server.pid === null || stopping) return;
    setStopping(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      previewEnvironment.stopLocalServer,
      { environmentId, input: { pid: server.pid, port: server.port } },
      { reportFailure: false },
    );
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      void showAlert(
        mNow(msg("Could not stop server")),
        errorDisplayMessage(error, mNow) ?? String(error),
      );
    }
  };

  const menuSessions = buildTerminalMenuSessions(
    { knownSessions: sessions ?? [], workspaceRoot },
    m,
  );
  const listedIds = menuSessions.map((session) => session.terminalId);
  // Without the session list, a new id must not collide with a terminal it would have shown.
  const uniqueSuffix = () =>
    sessions === null || !readEnvironmentScope(environmentId, AuthTerminalReadScope)
      ? { uniqueSuffix: randomUUID() }
      : {};
  const open = (terminalId?: string) => {
    if (input.onOpenTerminal !== undefined) {
      input.onOpenTerminal(terminalId);
      return;
    }
    navigation.push("ThreadTerminal", {
      environmentId,
      threadId,
      ...(terminalId === undefined ? {} : { terminalId }),
    });
  };

  const runScript = (script: ProjectScript) => {
    if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) return;
    if (isProjectScriptLaunching({ environmentId, threadId, script })) return;
    const terminalId = resolveProjectScriptTerminalId({
      existingTerminalIds: listedIds,
      ...uniqueSuffix(),
      hasRunningTerminal: menuSessions.some(
        (session) => session.status === "running" || session.status === "starting",
      ),
    });
    const worktreePath = resolvePreferredThreadWorktreePath({
      threadShellWorktreePath: shell?.worktreePath ?? null,
      threadDetailWorktreePath: detailWorktreePath ?? null,
    });
    stagePendingTerminalLaunch({
      target: { environmentId, threadId, terminalId },
      launch: {
        cwd: projectScriptCwd({ project: { cwd: workspaceRoot }, worktreePath }),
        worktreePath,
        env: projectScriptRuntimeEnv({ project: { cwd: workspaceRoot }, worktreePath }),
        initialInput: projectScriptTerminalInput(script.command),
        initialScript: script,
        stopOnSettle: script.stopOnSettle ?? false,
      },
    });
    open(terminalId);
  };

  const scripts = settings === undefined ? [] : resolveProjectScripts(settings, project);
  return [
    ...menuSessions.map((session) => ({
      id: `terminal-session:${session.terminalId}`,
      title: session.displayLabel,
      icon: "terminal",
      subtitle: [
        getTerminalStatusLabel(
          { status: session.status, hasRunningSubprocess: session.hasRunningSubprocess },
          m,
        ),
        basename(session.cwd),
      ]
        .filter(Boolean)
        .join(" · "),
      onPress: () => open(session.terminalId),
    })),
    menuSessions.length === 0 && !canOperate
      ? {
          id: "terminal-open",
          title: m(msg("Terminal")),
          icon: "terminal",
          onPress: () => open(),
        }
      : {
          id: "terminal-new",
          title: m(msg("Open new terminal")),
          icon: "plus",
          subtitle: m(msg("Start another shell for this thread")),
          disabled: !canOperate,
          onPress: () => {
            if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) return;
            open(nextOpenTerminalId({ listedTerminalIds: listedIds, ...uniqueSuffix() }));
          },
        },
    ...scripts.map((script) => ({
      id: `terminal-script:${script.id}`,
      title: projectScriptMenuLabel(script, m),
      icon: projectScriptMenuIcon(script.icon),
      subtitle: script.command,
      disabled: !canOperate,
      onPress: () => runScript(script),
    })),
    ...servers.map((server) => ({
      id: `stop-server-${server.pid}:${server.port}`,
      title: m(msg`Stop localhost:${{ port: server.port }}`),
      icon: "stop.fill",
      ...(server.processName ? { subtitle: server.processName } : {}),
      destructive: true,
      disabled: !canStop || server.pid === null || stopping,
      onPress: () => void stop(server),
    })),
  ];
}
