import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import { Atom } from "effect/reactivity";
import { isAgentMcpServerOff, isT3McpServer } from "@t3tools/shared/agentTools";
import { T, useGT } from "gt-react";
import { useContext, useEffect, useState, type KeyboardEvent } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import { McpSignInDialog, type McpSignInState } from "./McpSignInDialog";

interface McpSignInTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly server: string;
  readonly noticeAt: number;
}

interface McpSignInFlow {
  readonly target: McpSignInTarget;
  /** The timeline view that started it; only that view shows the dialog. */
  readonly owner: string;
  /** Identifies one attempt, so a result that lands after a close or a restart changes nothing. */
  readonly attempt: object;
  readonly signIn: McpSignInState;
}

// Outside the notice row, which a later notice can fold into a group mid sign-in.
const mcpSignInFlowAtom = Atom.make<McpSignInFlow | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mcp-sign-in:flow"),
);

const stopRowToggle = (event: KeyboardEvent<HTMLElement>) => event.stopPropagation();

/** Names one server's sign-in in one thread, so the dialog can find what replaced its trigger. */
export function mcpSignInNoticeKey(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly server: string;
  readonly noticeAt: number;
}): string {
  return JSON.stringify([target.environmentId, target.threadId, target.server, target.noticeAt]);
}

/** Marks a summary row standing in for these notices, so a closing dialog can return focus to it. */
export function mcpSignInGroupAttribute(keys: ReadonlyArray<string>) {
  return { "data-mcp-sign-in-group": JSON.stringify(keys) };
}

// The trigger may be gone by the time the dialog closes: a later notice can regroup its row.
function mcpSignInReturnFocus(key: string): HTMLElement | null {
  for (const element of document.querySelectorAll<HTMLElement>("[data-mcp-sign-in]")) {
    if (element.dataset.mcpSignIn === key) return element;
  }
  for (const element of document.querySelectorAll<HTMLElement>("[data-mcp-sign-in-group]")) {
    const keys = JSON.parse(element.dataset.mcpSignInGroup ?? "[]") as ReadonlyArray<string>;
    if (keys.includes(key)) return element;
  }
  return null;
}

function useMcpSignInFlow() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, { reportFailure: false });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, { reportFailure: false });
  const isCurrent = (attempt: object) => registry.get(mcpSignInFlowAtom)?.attempt === attempt;
  const close = () => registry.set(mcpSignInFlowAtom, null);
  const done = (server: string) => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const begin = async (target: McpSignInTarget, owner: string) => {
    const attempt = {};
    const set = (signIn: McpSignInState) =>
      registry.set(mcpSignInFlowAtom, { target, owner, attempt, signIn });
    set({ phase: "starting" });
    const { environmentId, threadId, providerThreadId, server } = target;
    const result = await start({ environmentId, input: { threadId, providerThreadId, server } });
    if (!isCurrent(attempt)) return;
    if (result._tag === "Failure") {
      set({ phase: "failed", url: null, message: formatEnvironmentQueryError(result.cause) });
    } else if (result.value.authorizationUrl === null) {
      done(server);
    } else {
      set({ phase: "ready", url: result.value.authorizationUrl });
    }
  };
  const finish = async (flow: McpSignInFlow, url: string, callbackUrl: string) => {
    const { target, attempt } = flow;
    if (!isCurrent(attempt)) return;
    const set = (signIn: McpSignInState) => registry.set(mcpSignInFlowAtom, { ...flow, signIn });
    set({ phase: "finishing", url });
    const { environmentId, threadId, providerThreadId, server } = target;
    const result = await complete({
      environmentId,
      input: { threadId, providerThreadId, server, callbackUrl },
    });
    if (!isCurrent(attempt)) return;
    if (result._tag === "Failure") {
      set({ phase: "failed", url, message: formatEnvironmentQueryError(result.cause) });
    } else {
      done(server);
    }
  };
  return { begin, finish, close };
}

/**
 * Signs an MCP server in from the notice that says it needs one. "Turn off" keeps the agent's
 * own server out of T3's sessions on this environment without editing its config; a server T3
 * gives agents offers "Don't ask again", which stops the notice until it is signed in.
 */
export function McpSignInAction({
  environmentId,
  threadId,
  providerThreadId,
  server,
  noticeAt,
  owner,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly server: string;
  /** When the environment raised the notice, in epoch milliseconds. */
  readonly noticeAt: number;
  /** The timeline view showing the notice, which hosts its dialog. */
  readonly owner: string;
}) {
  const gt = useGT();
  const allowed = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const signedIn = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  const canDismiss = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const dismissedServers = settings?.dismissedMcpSignIns;
  // A server T3 gives agents is switched in Settings → Tools; the agent's own one is turned off.
  // Codex config overrides split keys on every dot, so a dotted name cannot be turned off there.
  const ownServer = settings != null && !isT3McpServer(settings, server) && !server.includes(".");
  const turnedOff = settings != null && isAgentMcpServerOff(settings, server);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const { begin } = useMcpSignInFlow();
  if (!allowed) return null;

  return signedIn ? (
    <span className="shrink-0 text-sm text-success-foreground">
      <T>Signed in</T>
    </span>
  ) : turnedOff ? (
    <span className="shrink-0 text-sm text-muted-foreground">
      <T context="an MCP server agents no longer load">Turned off</T>
    </span>
  ) : (
    <>
      <InlineButton
        data-mcp-sign-in={mcpSignInNoticeKey({ environmentId, threadId, server, noticeAt })}
        aria-label={gt`Sign in to ${{ server }}`}
        onClick={(event) => {
          event.stopPropagation();
          void begin({ environmentId, threadId, providerThreadId, server, noticeAt }, owner);
        }}
        onKeyDown={stopRowToggle}
      >
        <T>Sign in</T>
      </InlineButton>
      {canDismiss && settings != null && ownServer ? (
        <InlineButton
          aria-label={gt`Turn off ${{ server }} for agents in T3 Code`}
          onClick={(event) => {
            event.stopPropagation();
            void writeAgentMcpServerOff(
              environmentId,
              settings.disabledAgentMcpServers,
              { server, off: true },
              (disabledAgentMcpServers) =>
                updateSettings({
                  environmentId,
                  input: { patch: { disabledAgentMcpServers } },
                }),
            );
          }}
          onKeyDown={stopRowToggle}
        >
          <T context="stops agents loading an MCP server">Turn off</T>
        </InlineButton>
      ) : canDismiss && dismissedServers !== undefined && !dismissedServers.includes(server) ? (
        <InlineButton
          aria-label={gt`Don't ask to sign in to ${{ server }} again`}
          onClick={(event) => {
            event.stopPropagation();
            void updateSettings({
              environmentId,
              input: { patch: { dismissedMcpSignIns: [...dismissedServers, server] } },
            });
          }}
          onKeyDown={stopRowToggle}
        >
          <T>Don't ask again</T>
        </InlineButton>
      ) : null}
    </>
  );
}

/** Shows the dialog for sign-ins started from this timeline view, above its virtualized rows. */
export function McpSignInDialogHost({ owner }: { readonly owner: string }) {
  const registry = useContext(RegistryContext);
  const flow = useAtomValue(mcpSignInFlowAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends this view's sign-in in the shared atom when the view leaves its thread
  useEffect(
    () => () => {
      if (registry.get(mcpSignInFlowAtom)?.owner === owner) registry.set(mcpSignInFlowAtom, null);
    },
    [registry, owner],
  );
  return flow === null || flow.owner !== owner ? null : (
    <HostedMcpSignInDialog key={mcpSignInNoticeKey(flow.target)} flow={flow} />
  );
}

function HostedMcpSignInDialog({ flow }: { readonly flow: McpSignInFlow }) {
  const { target } = flow;
  // The notice drops its Sign in button without the grant, so the dialog hides until it returns.
  const allowed = useAtomValue(
    threadEnvironment.mcpSignInStart.permissionAtom(target.environmentId),
  );
  const { begin, finish, close } = useMcpSignInFlow();
  const [callbackUrl, setCallbackUrl] = useState("");

  return (
    <McpSignInDialog
      server={target.server}
      signIn={flow.signIn}
      open={allowed}
      callbackUrl={callbackUrl}
      onCallbackUrlChange={setCallbackUrl}
      onFinish={(url) => void finish(flow, url, callbackUrl.trim())}
      onRetry={() => {
        setCallbackUrl("");
        void begin(target, flow.owner);
      }}
      onClose={close}
      finalFocus={() => mcpSignInReturnFocus(mcpSignInNoticeKey(target))}
    />
  );
}
