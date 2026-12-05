import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type AgentToolsList,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { withThreadToolOverride } from "@t3tools/shared/agentTools";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useAtomCommand } from "~/state/use-atom-command";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";

type ToolKind = keyof ThreadToolOverrides;

/** The MCP servers and skills this Bot's sessions get, from settings and its own switches. */
export function useBotTools(threadRef: ScopedThreadRef): AgentToolsList | null {
  return useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  ).data;
}

function ToolRow(props: {
  name: string;
  detail: string | undefined;
  /** Says why the agent can't use it, in place of `detail`. */
  warning?: string | undefined;
  action?: ReactNode;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (on: boolean) => void;
}) {
  return (
    <li className="flex min-h-8 items-center gap-3 px-2.5 py-1">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm text-foreground/85">{props.name}</span>
        {props.warning !== undefined ? (
          <span className="text-2xs text-warning-foreground">{props.warning}</span>
        ) : props.detail === undefined ? null : (
          <span className="truncate text-2xs text-muted-foreground">{props.detail}</span>
        )}
      </span>
      {props.action}
      <Switch
        size="sm"
        aria-label={props.name}
        checked={props.checked}
        disabled={props.disabled}
        onCheckedChange={props.onCheckedChange}
      />
    </li>
  );
}

/**
 * Switches for what the Bot may use. The list reads overrides only as of its last fetch, so each
 * switch reads the live shell; workers the Bot starts copy its switches.
 */
export function BotTools(props: { threadRef: ScopedThreadRef; tools: AgentToolsList }) {
  const gt = useGT();
  const overrides = useQuietThreadShell(props.threadRef)?.source.toolOverrides;
  const setOverrides = useOrchestrationCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const [busy, setBusy] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const { mcpServers, skills } = props.tools;
  const toggle = async (kind: ToolKind, name: string, on: boolean, settingsEnabled: boolean) => {
    setBusy(true);
    const result = await setOverrides({
      environmentId: props.threadRef.environmentId,
      input: {
        threadId: props.threadRef.threadId,
        toolOverrides: withThreadToolOverride(overrides, kind, name, on, settingsEnabled),
      },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not change the Bot's tools`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  const isOn = (kind: ToolKind, name: string, settingsEnabled: boolean) => {
    const switches = overrides?.[kind] ?? {};
    if (kind === "mcpServers") return switches[name] ?? settingsEnabled;
    const key = Object.keys(switches).find((entry) => entry.toLowerCase() === name.toLowerCase());
    return key === undefined ? settingsEnabled : switches[key]!;
  };
  return (
    <div>
      {mcpServers.length === 0 ? null : (
        <ul aria-label={gt`MCP servers`} className="m-0 list-none p-0">
          {mcpServers.map((server) => (
            <ToolRow
              key={server.name}
              name={server.name}
              detail={server.summary}
              warning={server.signIn?.status === "unavailable" ? server.signIn.detail : undefined}
              action={
                server.signIn?.status === "signedOut" ? (
                  <BotToolSignIn
                    environmentId={props.threadRef.environmentId}
                    server={server.name}
                  />
                ) : server.signIn?.status === "signedIn" ? (
                  <span className="shrink-0 text-xs text-muted-foreground">{gt`Signed in`}</span>
                ) : null
              }
              checked={isOn("mcpServers", server.name, server.settingsEnabled)}
              disabled={!canOperate || busy}
              onCheckedChange={(on) =>
                void toggle("mcpServers", server.name, on, server.settingsEnabled)
              }
            />
          ))}
        </ul>
      )}
      {skills.length === 0 ? null : (
        <>
          <ThreadDetailsControl
            aria-expanded={skillsOpen}
            onClick={() => setSkillsOpen(!skillsOpen)}
          >
            <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
              {gt`Skills`}
            </span>
            {skillsOpen ? null : (
              <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
                {gt`${{
                  on: skills.filter((skill) => isOn("skills", skill.name, skill.settingsEnabled))
                    .length,
                }} of ${{ total: skills.length }}`}
              </span>
            )}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                "transition-transform",
                !skillsOpen && "-rotate-90",
              )}
            />
          </ThreadDetailsControl>
          {skillsOpen ? (
            <ul aria-label={gt`Skills`} className="m-0 max-h-[16rem] list-none overflow-y-auto p-0">
              {skills.map((skill) => (
                <ToolRow
                  key={skill.name}
                  name={skill.name}
                  detail={skill.description}
                  checked={isOn("skills", skill.name, skill.settingsEnabled)}
                  disabled={!canOperate || busy}
                  onCheckedChange={(on) =>
                    void toggle("skills", skill.name, on, skill.settingsEnabled)
                  }
                />
              ))}
            </ul>
          ) : null}
        </>
      )}
    </div>
  );
}

/** Signs T3 in to the server through the Labs MCP gateway, which serves it to the Bot's agents. */
function BotToolSignIn(props: { readonly environmentId: EnvironmentId; readonly server: string }) {
  const gt = useGT();
  const m = useMessages();
  const gateway = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId: props.environmentId, input: {} }),
    m,
  ).data;
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const [signedIn, setSignedIn] = useState(false);
  const input = { server: props.server };
  const { begin, dialog } = useMcpSignInDialog({
    server: props.server,
    start: async () => {
      const result = await start({ environmentId: props.environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({
        environmentId: props.environmentId,
        input: { ...input, callbackUrl },
      });
      if (result._tag === "Success") setSignedIn(true);
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
  });
  // Without the gateway only the agent can sign in, from the card it shows when it needs one.
  if (gateway?.enabled !== true) return null;
  if (signedIn) {
    return <span className="shrink-0 text-xs text-muted-foreground">{gt`Signed in`}</span>;
  }
  return (
    <>
      <Button
        size="xs"
        variant="outline"
        aria-label={gt`Sign in to ${{ server: props.server }}`}
        onClick={(event) => {
          event.stopPropagation();
          void begin();
        }}
      >
        <T>Sign in</T>
      </Button>
      {dialog}
    </>
  );
}
