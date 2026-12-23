import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type BrokerSandboxResource } from "@t3tools/contracts/brokerSandbox";
import { T, useGT, useMessages, Var } from "gt-react";
import { MessageSquareIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxEnvironment } from "../../state/sandboxes";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";

export function SandboxConversationAction({
  environmentId,
  resource,
  configured,
  expired,
}: {
  environmentId: EnvironmentId;
  resource: BrokerSandboxResource;
  configured: boolean;
  expired: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const canStart = useAtomValue(sandboxEnvironment.startConversation.permissionAtom(environmentId));
  const startConversation = useAtomCommand(sandboxEnvironment.startConversation, {
    reportFailure: false,
  });
  const [requestId, setRequestId] = useState(() => CommandId.make(randomUUID()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showConversations, setShowConversations] = useState(false);
  const usable = resource.state === "running" && resource.observedAtMs !== null && !expired;
  const start = async () => {
    if (busy || !configured || !canStart || !usable) return;
    setBusy(true);
    setError(null);
    const result = await startConversation({
      environmentId,
      input: { id: resource.id, requestId },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setRequestId(CommandId.make(randomUUID()));
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
      });
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not start the conversation.`,
      );
    }
  };
  return (
    <>
      <div className="flex flex-col items-start gap-1">
        <div className="flex flex-wrap items-center gap-1">
          {resource.conversationCount > 0 ? (
            <Button size="xs" variant="outline" onClick={() => setShowConversations(true)}>
              <MessageSquareIcon className="size-3" aria-hidden />
              {gt`Conversations (${{ count: resource.conversationCount }})`}
            </Button>
          ) : null}
          {configured && canStart ? (
            <Button size="xs" disabled={busy || !usable} onClick={() => void start()}>
              {busy ? <Spinner size="sm" /> : <PlusIcon className="size-3" aria-hidden />}
              <T>New conversation</T>
            </Button>
          ) : null}
        </div>
        {error !== null ? (
          <p role="alert" className="max-w-72 text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </div>
      {showConversations ? (
        <SandboxConversationsDialog
          environmentId={environmentId}
          resource={resource}
          onClose={() => setShowConversations(false)}
        />
      ) : null}
    </>
  );
}

function SandboxConversationsDialog({
  environmentId,
  resource,
  onClose,
}: {
  environmentId: EnvironmentId;
  resource: BrokerSandboxResource;
  onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [cursors, setCursors] = useState<ReadonlyArray<ThreadId | null>>([null]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const query = useEnvironmentQuery(
    sandboxEnvironment.conversations({
      environmentId,
      input: { id: resource.id, ...(cursor === null ? {} : { cursor }), limit: 20 },
    }),
    messages,
  );
  const data = query.error === null ? query.data : null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>
              Conversations in <Var>{resource.name}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>Conversations share this sandbox’s files and lifetime.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex items-center justify-between gap-2 pb-2">
            <p className="text-xs text-muted-foreground">
              <T>Newest first</T>
            </p>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={query.isPending}
              onClick={query.refresh}
            >
              {query.isPending ? (
                <Spinner size="sm" />
              ) : (
                <RefreshCwIcon className="size-3" aria-hidden />
              )}
              <T>Refresh</T>
            </Button>
          </div>
          {query.error !== null ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {query.error}
            </p>
          ) : data === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              <T>Loading conversations…</T>
            </p>
          ) : data.conversations.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No conversations on this page.</T>
            </p>
          ) : (
            <ul className="divide-y divide-border/50">
              {data.conversations.map((conversation) => {
                const createdAt = new Date(conversation.createdAtMs).toISOString();
                return (
                  <li
                    key={conversation.threadId}
                    className="flex items-center justify-between gap-3 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/$environmentId/$threadId"
                        params={buildThreadRouteParams(
                          scopeThreadRef(environmentId, conversation.threadId),
                        )}
                        className="block truncate text-sm font-medium underline underline-offset-2 hover:text-muted-foreground"
                      >
                        {conversation.title.trim() || gt`Untitled conversation`}
                      </Link>
                      <time dateTime={createdAt} className="text-xs text-muted-foreground">
                        {formatDateTimeTimestamp(createdAt, timestampFormat)}
                      </time>
                    </div>
                    <Badge variant={conversation.active ? "info" : "secondary"}>
                      {conversation.active ? <T>Active</T> : <T>Idle</T>}
                    </Badge>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          <div className="flex flex-1 items-center gap-1">
            <Button
              size="sm"
              variant="outline"
              disabled={cursors.length === 1 || query.isPending}
              onClick={() => setCursors(cursors.slice(0, -1))}
            >
              <T>Previous</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={data?.nextCursor == null || query.isPending}
              onClick={() => {
                if (data?.nextCursor != null) setCursors([...cursors, data.nextCursor]);
              }}
            >
              <T>Next</T>
            </Button>
          </div>
          <Button size="sm" variant="outline" onClick={onClose}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
