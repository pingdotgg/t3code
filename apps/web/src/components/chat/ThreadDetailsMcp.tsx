import type { ThreadMcpInsights } from "@t3tools/contracts";
import type { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { CableIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { Fragment, useId, useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useEnvironmentQuery } from "../../state/query";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

type Server = ThreadMcpInsights["servers"][number];

function CallCount({ count }: { count: number }) {
  return count === 1 ? (
    <T>1 call</T>
  ) : (
    <T>
      <Var>{count}</Var> calls
    </T>
  );
}

function ServerRow({ server }: { server: Server }) {
  const gt = useGT();
  const status = {
    connected: gt`Connected`,
    authenticationRequired: gt`Sign in needed`,
    disabled: gt`Disabled`,
    failed: gt`Failed`,
    cancelled: gt`Cancelled`,
    starting: gt`Starting`,
    notStarted: gt`Not started`,
    unknown:
      server.enabled === false ? gt`Disabled` : server.enabled ? gt`Configured` : gt`Unknown`,
  }[server.status];
  return (
    <Collapsible>
      <CollapsibleTrigger render={<ThreadDetailsControl multiline />} className="group/server">
        <span className="grid min-w-0 flex-1 gap-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 text-start whitespace-normal [overflow-wrap:anywhere]">
              {server.name}
            </span>
            <span className="shrink-0 text-xs font-normal">{status}</span>
          </span>
          <span className="flex flex-wrap justify-between gap-x-2 text-xs font-normal tabular-nums">
            <span>
              {server.discoveryError === "tools"
                ? gt`Tool list failed`
                : server.toolCount === null
                  ? gt`No catalog`
                  : server.toolCount === 1
                    ? gt`1 tool`
                    : gt`${{ count: server.toolCount }} tools`}
              {server.definitionBytes !== null ? `, ${formatBytes(server.definitionBytes)}` : null}
            </span>
            <span>
              <CallCount count={server.calls} />
              {server.calls ? `, ${formatBytes(server.inputBytes + server.outputBytes)}` : null}
            </span>
          </span>
        </span>
        <ChevronRightIcon aria-hidden className="group-aria-expanded/server:rotate-90" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="grid gap-1 px-2.5 py-1 text-xs tabular-nums">
          {server.enabled === false &&
          server.status !== "disabled" &&
          server.status !== "unknown" ? (
            <T>Disabled in settings</T>
          ) : null}
          {server.discoveryError === "startup" ? <T>Server failed to start.</T> : null}
          {server.estimatedDefinitionTokens !== null ? (
            <span>
              <T>Definitions</T>{" "}
              <span className="float-end">
                <T>
                  ~<Var>{server.estimatedDefinitionTokens}</Var> tokens
                </T>
              </span>
            </span>
          ) : server.toolCount !== null ? (
            <T>Tool schemas unavailable.</T>
          ) : null}
          {server.calls > 0 ? (
            <span>
              <T>Payload</T>{" "}
              <span className="float-end">
                <T>
                  ~<Var>{server.estimatedTokens}</Var> tokens
                </T>
              </span>
            </span>
          ) : (
            <T>No calls in this thread.</T>
          )}
        </div>
        {server.tools.length > 0 ? (
          <Table aria-label={gt`Calls to ${{ name: server.name }}`}>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <T>Calls</T>
                </TableHead>
                <TableHead>
                  <T>Errors</T>
                </TableHead>
                <TableHead>
                  <T>In</T>
                </TableHead>
                <TableHead>
                  <T>Out</T>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {server.tools.map((tool) => (
                <Fragment key={tool.name}>
                  <TableRow>
                    <TableCell colSpan={4}>
                      <div className="whitespace-normal [overflow-wrap:anywhere]">{tool.name}</div>
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell>{tool.calls}</TableCell>
                    <TableCell>{tool.errors}</TableCell>
                    <TableCell>{formatBytes(tool.inputBytes)}</TableCell>
                    <TableCell>{formatBytes(tool.outputBytes)}</TableCell>
                  </TableRow>
                </Fragment>
              ))}
            </TableBody>
          </Table>
        ) : null}
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function ThreadDetailsMcp({
  queryAtom,
}: {
  queryAtom: Atom.Atom<AsyncResult.AsyncResult<ThreadMcpInsights, unknown>>;
}) {
  const gt = useGT();
  const [requested, setRequested] = useState(false);
  const query = useEnvironmentQuery(requested ? queryAtom : null);
  const { data } = query;
  const active = data?.servers.filter((server) => server.status === "connected").length;
  const calls = data?.servers.reduce((total, server) => total + server.calls, 0);
  const notice =
    data &&
    {
      live: null,
      offline: gt`No active session.`,
      unsupported: gt`This agent does not report live status.`,
      failed: gt`Could not read live status. Refresh to retry.`,
      timeout: gt`No response after 10 seconds. Refresh to retry.`,
    }[data.discovery];
  return (
    <ThreadDetailsSection headingId={useId()} title="MCP" showHeading={false}>
      <Collapsible
        onOpenChange={(open) => {
          if (!open) return;
          if (requested) query.refresh();
          else setRequested(true);
        }}
      >
        <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/mcp">
          <CableIcon aria-hidden />
          <span>MCP</span>
          <span className="ms-auto flex gap-2 text-xs font-normal tabular-nums">
            {data?.discovery === "live" ? (
              <span>
                <T>
                  <Var>{active}</Var> active
                </T>
              </span>
            ) : null}
            {calls !== undefined ? (
              <span>
                <CallCount count={calls} />
              </span>
            ) : null}
          </span>
          <ChevronRightIcon aria-hidden className="group-aria-expanded/mcp:rotate-90" />
        </CollapsibleTrigger>
        <CollapsiblePanel data-thread-details-server-overflow>
          <div className="flex items-center justify-between ps-2.5 text-xs">
            <Tooltip>
              <TooltipTrigger render={<span />}>
                {query.isPending
                  ? gt`Checking servers`
                  : data
                    ? gt`Checked ${{ time: new Date(data.checkedAt).toLocaleTimeString() }}`
                    : null}
              </TooltipTrigger>
              <TooltipPopup side="left">
                <T>
                  Token estimates use four bytes per token. Agents can load definitions on demand.
                </T>
              </TooltipPopup>
            </Tooltip>
            <ThreadDetailsControl part="meta" disabled={query.isPending} onClick={query.refresh}>
              <RefreshCwIcon aria-hidden />
              <T>Refresh</T>
            </ThreadDetailsControl>
          </div>
          {query.error || notice ? (
            <div className="px-2.5 py-1 text-xs">{query.error ?? notice}</div>
          ) : null}
          {data?.servers.length === 0 ? (
            <div className="px-2.5 py-1 text-xs">
              <T>No MCP servers</T>
            </div>
          ) : null}
          {data?.servers.map((server) => (
            <ServerRow key={server.name} server={server} />
          ))}
        </CollapsiblePanel>
      </Collapsible>
    </ThreadDetailsSection>
  );
}
