import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DecisionItemId, DecisionResolution } from "@t3tools/contracts/decisionQueue";
import type { T4NoticeAction } from "@t3tools/contracts/t4Notice";
import { GOOGLE_SERVICE, unconnectedServices } from "@t3tools/shared/connectorServices";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, ShieldIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { newMessageId } from "~/lib/utils";
import { connectorEnvironment } from "~/state/connectors";
import { decisionQueueEnvironment } from "~/state/decisionQueue";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { ApprovalText } from "../chat/ApprovalText";
import { WorkLogRow } from "../chat/WorkLog";
import { ConnectorLogo } from "../settings/ConnectorLogo";
import { MCP_CONNECTOR_PRESETS } from "../settings/connectorCatalog";
import { useConnectorSignIn } from "../settings/useConnectorSignIn";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

interface NoticeProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** What clients that do not know the action show. */
  readonly message: string;
}

/** Something an agent needs from the user, which they can do right in the chat. */
export function T4NoticeCard({
  action,
  ...notice
}: NoticeProps & { readonly action: T4NoticeAction }) {
  return action._tag === "connect" ? (
    <ConnectCard {...notice} serviceId={action.service} />
  ) : (
    <DecisionCard {...notice} decisionId={action.decisionId} />
  );
}

function QuietRow({ icon, children }: { readonly icon: ReactNode; readonly children: ReactNode }) {
  return (
    <WorkLogRow
      data-v2-item-type="system_notice"
      wrapLabel
      icon={icon}
      label={<span className="text-sm text-muted-foreground">{children}</span>}
    />
  );
}

/** Signs in to a service the agent asked for, then lets it carry on. */
function ConnectCard({
  environmentId,
  threadId,
  message,
  serviceId,
}: NoticeProps & { readonly serviceId: string }) {
  const gt = useGT();
  const messages = useMessages();
  const connectors = useEnvironmentQuery(connectorEnvironment.list({ environmentId, input: {} }))
    .data?.connectors;
  const canConnect = useAtomValue(connectorEnvironment.save.permissionAtom(environmentId));
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);
  const [failure, setFailure] = useState<string | null>(null);
  const isGoogle = serviceId === GOOGLE_SERVICE.id;
  const preset = MCP_CONNECTOR_PRESETS.find(({ id }) => id === serviceId);
  const name = isGoogle ? GOOGLE_SERVICE.name : preset?.name;
  const signIn = useConnectorSignIn(environmentId, () => {
    if (thread === null || name === undefined) return;
    void startTurn({
      environmentId,
      input: {
        threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: gt`${{ service: name }} is connected. Continue.`,
          attachments: [],
        },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        createdAt: new Date().toISOString(),
      },
    });
  });

  if (name === undefined || connectors === undefined || !canConnect) {
    return <QuietRow icon={<ShieldIcon aria-hidden className="size-4" />}>{message}</QuietRow>;
  }
  const waiting = unconnectedServices(connectors.map(({ source }) => source));
  if (!waiting.some(({ id }) => id === serviceId)) {
    return (
      <QuietRow icon={<CheckIcon aria-hidden className="size-4 text-success-foreground" />}>
        {gt`${{ service: name }} is connected`}
      </QuietRow>
    );
  }

  const connect = async () => {
    setFailure(null);
    setFailure(await signIn.start(preset ? { name, url: preset.url } : "google"));
  };

  return (
    <div
      data-v2-item-type="system_notice"
      className="my-1.5 flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 items-center gap-3">
        <ConnectorLogo brand={preset?.id ?? GOOGLE_SERVICE.id} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="truncate text-sm font-medium text-foreground">
            {gt`Connect ${{ service: name }}`}
          </p>
          <p className="text-xs text-muted-foreground">
            {preset ? messages(preset.description) : gt`Gmail, Calendar, Drive, Docs, and Contacts`}
          </p>
        </div>
        {signIn.status === "waiting" ? (
          <Button size="xs" variant="ghost" className="shrink-0" onClick={signIn.cancel}>
            <T context="verb">Cancel</T>
          </Button>
        ) : (
          <Button
            size="xs"
            className="shrink-0"
            disabled={signIn.status === "starting"}
            onClick={() => void connect()}
          >
            {signIn.status === "starting" ? <Spinner /> : null}
            <T context="verb">Connect</T>
          </Button>
        )}
      </div>
      <p className="text-sm text-muted-foreground">
        {signIn.status === "waiting" ? (
          <>
            {gt`Finish signing in to ${{ service: name }} in the tab that opened.`}{" "}
            <a
              href={signIn.authUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="underline underline-offset-2"
            >
              <T>
                Open <Var>{name}</Var> sign-in
              </T>
            </a>
          </>
        ) : isGoogle ? (
          <T>
            Agents can read it and write drafts. T4 asks you before anything goes to someone else.
          </T>
        ) : (
          <T>Agents can read it. T4 asks you before they change anything.</T>
        )}
      </p>
      {failure === null ? null : <p className="text-sm text-destructive-foreground">{failure}</p>}
    </div>
  );
}

/** What an agent wants T4 to do for it, in full, with the answers. */
function DecisionCard({
  environmentId,
  message,
  decisionId,
}: NoticeProps & { readonly decisionId: DecisionItemId }) {
  const decision = useEnvironmentQuery(
    decisionQueueEnvironment.decisions({ environmentId, input: { decisionId } }),
  ).data?.decisions[0];
  const canAnswer = useAtomValue(decisionQueueEnvironment.resolve.permissionAtom(environmentId));
  const resolve = useAtomCommand(decisionQueueEnvironment.resolve, { reportFailure: false });
  const [answering, setAnswering] = useState(false);

  if (decision?.status !== "pending" || !canAnswer) {
    return <QuietRow icon={<ShieldIcon aria-hidden className="size-4" />}>{message}</QuietRow>;
  }

  const answer = async (resolution: DecisionResolution) => {
    setAnswering(true);
    const result = await resolve({
      environmentId,
      input: { decisionId, resolution, expectedPayloadHash: decision.payloadHash },
    });
    setAnswering(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: decision.summary,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <div
      role="group"
      aria-label={decision.summary}
      data-v2-item-type="system_notice"
      className="my-1.5 flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs"
    >
      <div className="flex min-w-0 items-start gap-2">
        <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <span className="min-w-0 text-sm font-medium text-foreground wrap-anywhere">
          {decision.summary}
        </span>
      </div>
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
        <ApprovalText
          text={decision.payloadPreview}
          label={decision.summary}
          className="max-h-96 font-sans text-muted-foreground"
        />
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
        <Button
          size="xs"
          variant="outline"
          disabled={answering}
          onClick={() => void answer("declined")}
        >
          <T>Decline</T>
        </Button>
        <Button size="xs" disabled={answering} onClick={() => void answer("approved")}>
          {answering ? <Spinner /> : null}
          <T>Approve</T>
        </Button>
      </div>
    </div>
  );
}
