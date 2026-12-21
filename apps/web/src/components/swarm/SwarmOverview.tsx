import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SwarmDetails, SwarmPeer, SwarmTokens } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckSquareIcon, SquareIcon } from "lucide-react";

import { providersIgnoringCheckedAtAtom } from "~/state/server";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SwarmImage } from "./SwarmImage";
import { SwarmPeerState } from "./SwarmPeerState";
import type { SwarmHistory } from "./useSwarmMessages";

interface OverviewProps {
  details: SwarmDetails;
  environmentId: EnvironmentId;
  history: SwarmHistory;
  kill: ((name: string) => void) | null;
  disabled: boolean;
}

function Tokens({ tokens }: { tokens: SwarmTokens }) {
  const gt = useGT();
  if (tokens.status === "unavailable") return <T>Unavailable</T>;
  const input = tokens.input.toLocaleString();
  const output = tokens.output.toLocaleString();
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="tabular-nums" />}>
        {tokens.total.toLocaleString()}
        {tokens.status === "partial" && (
          <span className="block">
            <T>Partial</T>
          </span>
        )}
      </TooltipTrigger>
      <TooltipPopup>{gt`${{ input }} in, ${{ output }} out`}</TooltipPopup>
    </Tooltip>
  );
}

function Peer({
  peer,
  kill,
  disabled,
}: Pick<OverviewProps, "kill" | "disabled"> & { peer: SwarmPeer }) {
  const gt = useGT();
  const account = useAtomValue(
    providersIgnoringCheckedAtAtom(peer.environmentId),
    (providers) => providers.find((p) => p.instanceId === peer.providerInstanceId)?.displayName,
  );
  const effort = peer.options.find((option) => /effort|thinkingLevel/i.test(option.id))?.value;
  return (
    <tr className="border-b border-border/60 hover:bg-muted/35">
      <td>
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(peer)}
          className="font-medium text-info-foreground hover:underline"
        >
          {peer.name}
        </Link>
      </td>
      <td>
        {peer.model}
        {effort !== undefined && <div>{String(effort)}</div>}
      </td>
      <td>
        {account ?? peer.providerInstanceId}
        {peer.quota?.windows.map((window) => (
          <div key={window.id} className="tabular-nums">
            {window.label}{" "}
            {window.status === "available" && window.usedPercent !== null
              ? window.usedPercent.toLocaleString() + "%"
              : gt`Unavailable`}
          </div>
        ))}
      </td>
      <td>
        <SwarmPeerState peer={peer} />
        {peer.state === "error" && peer.lastError && (
          <p className="mt-1 text-destructive-foreground">{peer.lastError}</p>
        )}
      </td>
      <td>
        {peer.workspaceMode === "inherit"
          ? gt`Inherit`
          : (peer.branch ?? peer.worktreePath ?? gt`Worktree`)}
      </td>
      <td className="text-end">
        <Tokens tokens={peer.tokens} />
      </td>
      <td className="text-end">
        {kill && peer.state !== "killed" && (
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={gt`Kill ${{ name: peer.name }}`}
            onClick={() => kill(peer.name)}
          >
            <T>Kill</T>
          </Button>
        )}
      </td>
    </tr>
  );
}

export function SwarmOverview({ details, environmentId, history, kill, disabled }: OverviewProps) {
  const gt = useGT();
  const { goal } = details.swarm;
  const images = history.messages.flatMap((message) =>
    Array.from(message.attachments?.entries() ?? []).flatMap(([position, file]) =>
      "image" in file
        ? [{ key: message.id + ":" + position, author: message.author, image: file.image }]
        : [],
    ),
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {goal?.summary || goal?.checklist?.length ? (
        <section aria-label={gt`Goal`} className="grid gap-2 px-5 py-4 wrap-anywhere">
          {goal.summary && <h2 className="font-medium whitespace-pre-wrap">{goal.summary}</h2>}
          {goal.checklist?.length ? (
            <ul className="grid gap-1">
              {Array.from(goal.checklist.entries(), ([position, item]) => (
                <li key={position} className="flex items-start gap-2">
                  {item.done ? (
                    <CheckSquareIcon
                      aria-label={gt`Done`}
                      className="mt-0.5 size-4 shrink-0 text-success-foreground"
                    />
                  ) : (
                    <SquareIcon
                      aria-label={gt`Open`}
                      className="mt-0.5 size-4 shrink-0 text-icon-muted"
                    />
                  )}
                  {item.text}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      <div className="overflow-x-auto">
        <table
          aria-label={gt`Peers`}
          className="w-full min-w-[54rem] table-fixed text-start wrap-anywhere [&_th]:px-2 [&_th]:py-2 [&_th]:text-start [&_th]:font-medium [&_td]:px-2 [&_td]:py-3 [&_tr>:first-child]:ps-5 [&_tr>:last-child]:pe-5"
        >
          <colgroup>
            <col className="w-[14%]" />
            <col className="w-[18%]" />
            <col className="w-[17%]" />
            <col className="w-[15%]" />
            <col />
            <col className="w-24" />
            <col className="w-20" />
          </colgroup>
          <thead className="bg-muted/65">
            <tr>
              <th scope="col">
                <T>Peer</T>
              </th>
              <th scope="col">
                <T>Model</T>
              </th>
              <th scope="col">
                <T>Account</T>
              </th>
              <th scope="col">
                <T>State</T>
              </th>
              <th scope="col">
                <T>Workspace</T>
              </th>
              <th scope="col" className="text-end!">
                <T>Tokens</T>
              </th>
              <th scope="col" className="text-end!">
                <T>Action</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {details.peers.map((peer) => (
              <Peer key={peer.name} peer={peer} disabled={disabled} kill={kill} />
            ))}
          </tbody>
          <tfoot className="bg-muted/35">
            <tr>
              <th scope="row" colSpan={5}>
                <T>Total tokens</T>
              </th>
              <td className="text-end font-medium">
                <Tokens tokens={details.tokens} />
              </td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      {images.length > 0 && (
        <section
          aria-label={gt`Screenshots`}
          className="flex items-center gap-3 overflow-x-auto bg-muted/40 px-5 py-3"
        >
          {images.map(({ key, author, image }) => (
            <SwarmImage
              key={key}
              environmentId={environmentId}
              details={details}
              author={author}
              image={image}
            />
          ))}
        </section>
      )}
      {(history.earlier || history.later) && (
        <div className="flex gap-2 px-3 py-2">
          {history.earlier && (
            <Button
              size="sm"
              variant="ghost"
              disabled={history.loadingEarlier}
              onClick={history.earlier}
            >
              <T>Load earlier messages</T>
            </Button>
          )}
          {history.later && (
            <Button size="sm" variant="ghost" onClick={history.later}>
              <T>Load later messages</T>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
