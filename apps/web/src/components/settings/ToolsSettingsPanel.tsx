import type { EnvironmentId, McpGatewayServer } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Settings → Tools: the sign-ins T3 itself holds for the environment's MCP servers, which the
 * Labs MCP gateway adds on Claude's and Codex's behalf. Agents keep their own sign-ins elsewhere.
 */
export function ToolsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      <SettingsSection id="mcp-gateway-sign-ins" title={gt`MCP server sign-ins`}>
        {environment === null ? null : (
          <McpGatewayServerRows environmentId={environment.environmentId} />
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function McpGatewayServerRows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
    useMessages(),
  );
  if (query.data === null) {
    return query.error === null ? (
      <SettingsRow
        title={<T>Checking your MCP servers…</T>}
        role="status"
        aria-live="polite"
        aria-busy="true"
      />
    ) : (
      <SettingsRow
        title={<T>Couldn't check your MCP servers</T>}
        description={<span role="alert">{query.error}</span>}
        control={
          <Button variant="outline" size="sm" onClick={() => query.refresh()}>
            <T>Try again</T>
          </Button>
        }
      />
    );
  }
  if (query.data.servers.length === 0) {
    return <SettingsRow title={<T>No MCP servers</T>} description={<NoServersDescription />} />;
  }
  return query.data.servers.map((server) => (
    <McpGatewayServerRow key={server.name} environmentId={environmentId} server={server} />
  ));
}

function NoServersDescription() {
  return <T>Ask an agent to add one; it appears here once added.</T>;
}

function McpGatewayServerRow({
  environmentId,
  server,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: McpGatewayServer;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const [signingOut, setSigningOut] = useState(false);
  const input = { server: server.name };
  const { begin, dialog } = useMcpSignInDialog({
    server: server.name,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { ...input, callbackUrl } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
  });
  const leave = async () => {
    setSigningOut(true);
    const result = await signOut({ environmentId, input });
    setSigningOut(false);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't sign out of ${{ server: server.name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Signed out of ${{ server: server.name }}` },
    );
  };

  const status = <McpGatewayServerStatus server={server} />;
  const control = !allowed ? null : server.signIn === "signed-in" ? (
    <Button
      variant="outline"
      size="sm"
      disabled={signingOut}
      aria-busy={signingOut}
      aria-label={gt`Sign out of ${{ server: server.name }}`}
      onClick={() => void leave()}
    >
      {signingOut ? <T>Signing out…</T> : <T>Sign out</T>}
    </Button>
  ) : server.signIn === "signed-out" && server.unavailable === undefined ? (
    <Button
      size="sm"
      aria-label={gt`Sign in to ${{ server: server.name }}`}
      onClick={() => void begin()}
    >
      <T>Sign in</T>
    </Button>
  ) : null;

  return (
    <>
      <SettingsRow
        title={server.name}
        description={server.summary}
        status={status}
        control={control}
      />
      {dialog}
    </>
  );
}

function McpGatewayServerStatus({ server }: { readonly server: McpGatewayServer }) {
  switch (server.unavailable) {
    case "turned-off":
      return server.signIn === "signed-in" ? (
        <T>Turned off in settings. T3 Code still holds its sign-in.</T>
      ) : (
        <T>Turned off in settings.</T>
      );
    case "runs-locally":
      return <T>Runs on this machine; agents start it themselves.</T>;
    case "insecure-address":
      return <T>Plain HTTP to another machine; T3 Code won't send it a sign-in.</T>;
    case "labs-off":
      return server.signIn === "signed-in" ? (
        <T>Signed in. Turn on Labs → MCP gateway for agents to use it.</T>
      ) : (
        <T>Turn on Labs → MCP gateway to sign in here.</T>
      );
    case undefined:
      return server.signIn === "signed-in" ? (
        <T>Signed in. Claude and Codex reach it through T3 Code.</T>
      ) : server.signIn === "signed-out" ? (
        <T>Not signed in. Agents use their own sign-in, if any.</T>
      ) : (
        <T>Offers no sign-in T3 Code can use.</T>
      );
  }
}
