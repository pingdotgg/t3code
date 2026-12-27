import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ProfileArchivePage,
  type ProfileArchiveRequest,
  profileArchivePageSize,
} from "@t3tools/contracts/profiles";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { formatEnvironmentQueryError } from "../../state/query";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

interface ArchiveTarget {
  readonly environmentId: EnvironmentId;
  readonly profileId: string;
}

type ReadArchive = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: ProfileArchiveRequest;
}) => Promise<AtomCommandResult<ProfileArchivePage, unknown>>;

export function HermesArchive(target: ArchiveTarget) {
  const allowed = useAtomValue(
    serverEnvironment.readProfileArchive.permissionAtom(target.environmentId),
  );
  const read = useAtomCommand(serverEnvironment.readProfileArchive, { reportFailure: false });
  return <HermesArchiveView {...target} allowed={allowed} read={read} />;
}

/** Remounts per server and profile so one profile's history never shows under another. */
export function HermesArchiveView({
  allowed,
  ...reader
}: ArchiveTarget & { readonly allowed: boolean; readonly read: ReadArchive }) {
  return allowed ? (
    <ArchiveReader key={reader.environmentId + ":" + reader.profileId} {...reader} />
  ) : null;
}

function ArchiveReader({
  environmentId,
  profileId,
  read,
}: ArchiveTarget & { readonly read: ReadArchive }) {
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [current, setCurrent] = useState<{
    request: ProfileArchiveRequest;
    page: ProfileArchivePage;
  } | null>(null);
  const [sessionOffset, setSessionOffset] = useState(0);
  async function load(request: ProfileArchiveRequest) {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await read({ environmentId, input: request });
      if (result._tag === "Failure") {
        setFailure(formatEnvironmentQueryError(result.cause, m));
        return;
      }
      if (request.view === "sessions") setSessionOffset(request.offset);
      setCurrent({ request, page: result.value });
    } finally {
      setBusy(false);
    }
  }
  const view = current?.request.view;
  return (
    <fieldset className="min-w-0 space-y-2 border-t pt-3" disabled={busy} aria-busy={busy}>
      <div className="flex flex-wrap items-center gap-2">
        <strong>{gt`Hermes archive`}</strong>
        <Button
          size="compact"
          variant="outline"
          aria-pressed={view === "sessions"}
          onClick={() =>
            void load({
              profileId,
              view: "sessions",
              offset: view === "messages" ? sessionOffset : 0,
            })
          }
        >
          {view === "messages" ? gt`Back to conversations` : gt`Conversations`}
        </Button>
        <Button
          size="compact"
          variant="outline"
          aria-pressed={view === "tools"}
          onClick={() => void load({ profileId, view: "tools", offset: 0 })}
        >{gt`MCP and skills`}</Button>
        {current && (
          <Button
            size="compact"
            variant="ghost"
            onClick={() => {
              setCurrent(null);
              setFailure(null);
            }}
          >{gt`Close`}</Button>
        )}
      </div>
      {failure && <p role="alert">{failure}</p>}
      {current && (
        <>
          <p className="text-xs text-muted-foreground">
            {view === "tools"
              ? gt`Imported names only. Nothing was installed or enabled.`
              : gt`Read-only history. Imported sessions cannot resume.`}
          </p>
          {current.page.entries.length === 0 && <p className="text-xs">{gt`No archived items.`}</p>}
          <ol className="max-h-96 divide-y overflow-y-auto">
            {current.page.entries.map((entry) => {
              const date = entry.recordedAt === null ? null : new Date(entry.recordedAt * 1000);
              return (
                <li key={entry.kind + entry.id} className="space-y-1 py-2 text-xs">
                  {entry.kind === "session" ? (
                    <Button
                      size="compact"
                      variant="outline"
                      onClick={() =>
                        void load({ profileId, view: "messages", sessionId: entry.id, offset: 0 })
                      }
                    >
                      <span className="max-w-48 truncate">{entry.text}</span>
                    </Button>
                  ) : entry.kind === "mcp" || entry.kind === "skill" ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="wrap-anywhere">{entry.text}</span>
                      <Link
                        to="/settings/tools"
                        search={{ machine: environmentId }}
                        hash={entry.kind === "mcp" ? "mcp-servers" : "workspace-skills"}
                        className="underline"
                      >
                        {entry.kind === "mcp" ? gt`MCP servers` : gt`Skills`}
                      </Link>
                    </div>
                  ) : (
                    <>
                      <strong>
                        {entry.kind === "user"
                          ? gt`You`
                          : entry.kind === "assistant"
                            ? gt`Assistant`
                            : gt`Summary`}
                      </strong>
                      <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p>
                    </>
                  )}
                  {date && Number.isFinite(date.getTime()) && (
                    <time className="block text-muted-foreground" dateTime={date.toISOString()}>
                      {date.toLocaleString()}
                    </time>
                  )}
                </li>
              );
            })}
          </ol>
          {(current.request.offset > 0 || current.page.more) && (
            <div className="flex items-center gap-2">
              <Button
                size="compact"
                variant="outline"
                disabled={!current.request.offset}
                onClick={() =>
                  void load({
                    ...current.request,
                    offset: Math.max(0, current.request.offset - profileArchivePageSize),
                  })
                }
              >{gt`Previous`}</Button>
              <Button
                size="compact"
                variant="outline"
                disabled={!current.page.more}
                onClick={() =>
                  void load({
                    ...current.request,
                    offset: current.request.offset + profileArchivePageSize,
                  })
                }
              >{gt`Next`}</Button>
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}
