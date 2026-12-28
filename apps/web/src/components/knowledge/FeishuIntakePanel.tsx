import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createPipelineFeishuClient } from "@t3tools/client-runtime/state/pipelineFeishu";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { PipelineFeishuConfig, PipelineFeishuTicket } from "@t3tools/contracts/pipelineFeishu";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { formatReferenceUri } from "@t3tools/shared/pipelineReferences";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { AtSign, ExternalLink, GitFork, Paperclip, Settings2 } from "lucide-react";
import { useState } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import { connectionAtomRuntime } from "~/connection/runtime";
import { threadHasStarted } from "~/lib/chatThreadActions";
import { readThreadShell, useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { FeishuRelaySettings } from "./FeishuRelaySettings";
import type { KnowledgeViewProps } from "./KnowledgePanel";

const client = createPipelineFeishuClient(connectionAtomRuntime);
const connectionNames = {
  unconfigured: msg("Relay not configured"),
  connecting: msg("Connecting to Relay"),
  connected: msg("Relay connected · Mac online"),
  secret_unavailable: msg("Relay token unavailable in Bitwarden"),
  offline: msg("Relay disconnected"),
};
const ticketStates = {
  pending: msg("Pending"),
  answered: msg("Answered"),
  converted: msg("Linked thread"),
};

export function FeishuTicketCard(props: {
  readonly ticket: PipelineFeishuTicket;
  readonly canStart: boolean;
  readonly busy: boolean;
  readonly onInsert: (label: string, uri: string) => void;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { ticket } = props;
  const uri = formatReferenceUri("feishu", ticket.id);
  const shortId = ticket.id.replace(/^(fsh_[a-f0-9]{6})[a-f0-9]{26}$/i, "$1");
  return (
    <article className="space-y-3 rounded-lg border border-border px-3 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          // oxlint-disable-next-line t3code/no-native-title-tooltip -- Preserve the full ticket identifier on hover for the abbreviated Feishu ID.
          title={`#${ticket.id}`}
          dir="ltr"
          className="truncate font-mono text-xs text-secondary-label"
        >
          #{shortId}
        </span>
        <Badge variant={ticket.status === "pending" ? "outline" : "secondary"}>
          {m(ticketStates[ticket.status])}
        </Badge>
      </div>
      <p dir="auto" className="text-sm font-medium wrap-anywhere whitespace-pre-wrap">
        {ticket.text || <T>Screenshot from Feishu</T>}
      </p>
      {ticket.replyText ? (
        <div className="space-y-1 border-s-2 border-border ps-3">
          <p className="text-xs font-medium text-secondary-label">
            <T>Read-only reply</T>
          </p>
          <p dir="auto" className="line-clamp-12 text-sm wrap-anywhere whitespace-pre-wrap">
            {ticket.replyText}
          </p>
        </div>
      ) : null}
      {ticket.attachments.length > 0 ? (
        <ul className="space-y-1 text-xs text-secondary-label">
          {ticket.attachments.map(({ imageKey, name, url }) => (
            <li key={imageKey} className="flex items-center gap-1.5">
              <Paperclip aria-hidden className="size-3.5 shrink-0" />
              {url ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate underline underline-offset-2"
                >
                  {name}
                </a>
              ) : (
                <span className="truncate">{name}</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          onClick={() => props.onInsert(gt`Feishu #${{ id: shortId }}`, uri)}
        >
          <AtSign aria-hidden className="size-3.5" /> <T>Reference</T>
        </Button>
        {props.canStart || ticket.spawnedThreadId ? (
          <Button size="xs" variant="secondary" disabled={props.busy} onClick={props.onOpen}>
            {ticket.spawnedThreadId ? (
              <ExternalLink aria-hidden className="size-3.5" />
            ) : (
              <GitFork aria-hidden className="size-3.5" />
            )}
            {ticket.spawnedThreadId ? <T>Open linked thread</T> : <T>Start multi-repo thread</T>}
          </Button>
        ) : null}
      </div>
    </article>
  );
}

export function FeishuIntakePanel(props: KnowledgeViewProps) {
  const { environmentId } = props;
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.archivedAt,
  );
  const secretProviders = useEnvironmentSettings(
    environmentId,
    (settings) => settings.secretProviders,
  );
  const providers = Object.entries(secretProviders).flatMap(([id, provider]) =>
    provider.kind === "bws" ? [{ id: SecretProviderId.make(id), label: provider.label }] : [],
  );
  const target = { environmentId, input: null };
  const status = useEnvironmentQuery(client.status(target));
  const tickets = useEnvironmentQuery(client.tickets(target));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const config = useEnvironmentQuery(settingsOpen && canManage ? client.config(target) : null);
  const test = useAtomCommand(client.testConnection, { reportFailure: false });
  const save = useAtomCommand(client.save, { reportFailure: false });
  const start = useAtomCommand(client.startThread, { reportFailure: false });
  const prepare = useAtomCommand(client.prepareThread, { reportFailure: false });
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState<string | null>(null);

  const updateSettings = async (input: PipelineFeishuConfig) => {
    if (settingsBusy || !canWriteSettings || !canManage) return;
    setSettingsBusy(true);
    setError(null);
    setTested(null);
    const result = await save({ environmentId, input })
      .catch(() => null)
      .finally(() => setSettingsBusy(false));
    if (result?._tag !== "Success") {
      setError(m(msg("Could not save the Feishu relay settings.")));
      return;
    }
    config.refresh();
    status.refresh();
  };

  const testSettings = async () => {
    if (settingsBusy || !canManage) return;
    setSettingsBusy(true);
    setError(null);
    setTested(null);
    const result = await test(target)
      .catch(() => null)
      .finally(() => setSettingsBusy(false));
    if (result?._tag === "Success") setTested(m(connectionNames[result.value.state]));
    else setError(m(msg("Could not test the Feishu relay.")));
    status.refresh();
  };

  const openThread = async (ticket: PipelineFeishuTicket) => {
    if (opening || (!props.canWrite && !ticket.spawnedThreadId)) return;
    setOpening(ticket.id);
    setError(null);
    const command = ticket.spawnedThreadId ? prepare : start;
    const result = await command({ environmentId, input: ticket.id })
      .catch(() => null)
      .finally(() => setOpening(null));
    if (result?._tag !== "Success" || !result.value.threadId) {
      setError(
        m(
          msg(
            "Could not open the thread. Check the target project's repositories and default model.",
          ),
        ),
      );
      return;
    }
    const ref = scopeThreadRef(environmentId, result.value.threadId);
    const drafts = useComposerDraftStore.getState();
    if (
      props.canWrite &&
      !threadHasStarted(readThreadShell(ref)) &&
      !composerDraftHasUserContent(drafts.getComposerDraft(ref))
    ) {
      drafts.setPrompt(ref, result.value.prompt);
    }
    tickets.refresh();
    await navigate({ to: "/$environmentId/$threadId", params: ref });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {status.data ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={status.data.state === "connected" ? "secondary" : "outline"}>
              {m(connectionNames[status.data.state])}
            </Badge>
            {status.data.queuedCount !== null ? (
              <span className="text-xs text-secondary-label">{gt`${{ count: status.data.queuedCount }} queued at relay`}</span>
            ) : null}
          </div>
        ) : null}
        {canManage && canWriteSettings ? (
          <Button
            size="xs"
            variant="outline"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen(!settingsOpen)}
          >
            <Settings2 aria-hidden className="size-3.5" /> <T>Relay settings</T>
          </Button>
        ) : null}
      </div>
      {settingsOpen && config.data && canManage && canWriteSettings ? (
        <FeishuRelaySettings
          environmentId={environmentId}
          key={JSON.stringify(config.data)}
          config={config.data}
          projects={projects}
          providers={providers}
          busy={settingsBusy}
          onSave={updateSettings}
          onTest={testSettings}
        />
      ) : null}
      {tested ? (
        <p role="status" className="text-sm text-secondary-label">
          {tested}
        </p>
      ) : null}
      {error || status.error || tickets.error || config.error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error ?? m(msg("Could not load the Feishu intake."))}
        </p>
      ) : null}
      {tickets.data?.length === 0 ? (
        <p className="py-6 text-center text-sm text-secondary-label">
          <T>No Feishu tickets yet.</T>
        </p>
      ) : null}
      {tickets.data?.map((ticket) => (
        <FeishuTicketCard
          key={ticket.id}
          ticket={ticket}
          canStart={props.canWrite && ticket.projectId !== null}
          busy={opening === ticket.id}
          onInsert={props.insert}
          onOpen={() => openThread(ticket)}
        />
      ))}
    </div>
  );
}
