import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type Bot } from "@t3tools/contracts/bots";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, msg, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  BrainIcon,
  Clock3Icon,
  CloudIcon,
  CopyIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentIdentities } from "~/state/environments";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { botsEnvironment } from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { BotSkillsPanel } from "../settings/BotSkillsPanel";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { ToggleGroup, Toggle as ToggleGroupItem } from "../ui/toggle-group";
import { BotBrainPanel } from "./BotBrainPanel";
import { BotConfirmDialog } from "./BotConfirmDialog";
import { BotEditorForm } from "./BotEditorForm";
import { botToDraft } from "./botEditor.logic";
import {
  BotAvatar,
  parseBotDrawerSection,
  type BotDrawerSection,
  type BotSpriteState,
} from "./botPresentation";
import { BotHostingPanel } from "./BotHosting";
import { BotRoutinesTab } from "./BotRoutinesTab";
import { BotSafetyPanel, type BotAuditFeed } from "./BotSafetyPanel";

const DRAWER_LABELS = {
  brain: msg({ context: "bot drawer section" })`Brain`,
  routines: msg({ context: "bot drawer section" })`Routines`,
  skills: msg({ context: "bot drawer section" })`Skills`,
  tools: msg({ context: "bot drawer section" })`Tools`,
  safety: msg({ context: "bot drawer section" })`Safety`,
  hosting: msg({ context: "bot drawer section" })`Hosting`,
  computer: msg({ context: "bot drawer section" })`Computer`,
  settings: msg({ context: "bot drawer section" })`Settings`,
} as const satisfies Record<BotDrawerSection, unknown>;

export function BotHubDrawer({
  environmentId,
  bot,
  botState,
  canOperate,
  drawerSection,
  setDrawerSection,
  onUseBrainFolder,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly botState: BotSpriteState;
  readonly canOperate: boolean;
  readonly drawerSection: BotDrawerSection | null;
  readonly setDrawerSection: (next: BotDrawerSection | null) => void;
  readonly onUseBrainFolder: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const identities = useEnvironmentIdentities();
  const hostLabel =
    identities.find((identity) => identity.environmentId === environmentId)?.label ?? environmentId;
  return (
    <Sheet
      open={drawerSection !== null}
      onOpenChange={(open) => {
        if (!open) setDrawerSection(null);
      }}
    >
      <SheetPopup side="right" variant="inset" className="max-w-2xl">
        {drawerSection !== null ? (
          <>
            <div className="border-b border-border/60">
              <SheetHeader>
                <div className="flex min-w-0 items-center gap-2 pe-8">
                  <BotAvatar
                    seed={bot.id}
                    bot={bot}
                    environmentId={environmentId}
                    state={botState}
                    size="sm"
                  />
                  <SheetTitle>
                    <span className="block truncate">{bot.name}</span>
                  </SheetTitle>
                </div>
                <ToggleGroup
                  aria-label={gt`Bot sections`}
                  className="mt-1 w-full flex-wrap *:flex-auto"
                  value={[drawerSection]}
                  onValueChange={(next) => {
                    const picked = parseBotDrawerSection(next[0]);
                    if (picked !== null) setDrawerSection(picked);
                  }}
                >
                  <ToggleGroupItem value="brain">
                    <BrainIcon className="size-3.5" />
                    <span>{messages(DRAWER_LABELS.brain)}</span>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="routines">
                    <Clock3Icon className="size-3.5" />
                    <span>{messages(DRAWER_LABELS.routines)}</span>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="skills">
                    <BookOpenIcon className="size-3.5" />
                    <span>{messages(DRAWER_LABELS.skills)}</span>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="tools">
                    <WrenchIcon className="size-3.5" />
                    <span>{messages(DRAWER_LABELS.tools)}</span>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="safety">
                    <ShieldIcon className="size-3.5" />
                    <span>{messages(DRAWER_LABELS.safety)}</span>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="hosting">
                    <CloudIcon className="size-3.5" />
                    <span>{messages(DRAWER_LABELS.hosting)}</span>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="settings">
                    <SlidersHorizontalIcon className="size-3.5" />
                    <span>{messages(DRAWER_LABELS.settings)}</span>
                  </ToggleGroupItem>
                </ToggleGroup>
              </SheetHeader>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              {drawerSection === "brain" ? (
                <BotBrainPanel
                  environmentId={environmentId}
                  bot={bot}
                  {...(canOperate && bot.brainPath === undefined ? { onUseBrainFolder } : {})}
                />
              ) : drawerSection === "routines" ? (
                <BotRoutinesTab environmentId={environmentId} bot={bot} />
              ) : drawerSection === "skills" ? (
                <SettingsSection
                  id="bot-skills-section"
                  title={gt`Skills and behaviours`}
                  description={gt`Versioned Claude skills this bot loads, pending proposals waiting for your review, and built-in behaviours.`}
                >
                  <div className="px-3 py-3 sm:px-4">
                    <BotSkillsPanel
                      environmentId={environmentId}
                      botId={bot.id}
                      canOperate={canOperate}
                    />
                  </div>
                </SettingsSection>
              ) : drawerSection === "safety" ? (
                <BotSafetyTab environmentId={environmentId} bot={bot} canOperate={canOperate} />
              ) : drawerSection === "hosting" ? (
                <BotHostingPanel
                  botName={bot.name}
                  sourceLabel={hostLabel}
                  canOperate={canOperate}
                />
              ) : drawerSection === "computer" ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>{messages(DRAWER_LABELS.computer)}</EmptyTitle>
                    <EmptyDescription>
                      <T>
                        Bot computers run on TruSphere. Move this bot to TruSphere Always-On to give
                        it one.
                      </T>
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button size="sm" variant="outline" onClick={() => setDrawerSection("hosting")}>
                      <T>Open Hosting</T>
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : drawerSection === "tools" ? (
                <BotToolsSection
                  environmentId={environmentId}
                  bot={bot}
                  onEditSettings={() => setDrawerSection("settings")}
                />
              ) : (
                <BotSettingsSection
                  environmentId={environmentId}
                  bot={bot}
                  canOperate={canOperate}
                />
              )}
            </div>
          </>
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}

function BotToolsSection({
  environmentId,
  bot,
  onEditSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly onEditSettings: () => void;
}) {
  const gt = useGT();
  const relayEnvId = useTeamRelayChatEnvironmentId();
  const { copyToClipboard } = useCopyToClipboard();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const slackCommand = `${INSTALL_IDENTITY.cliBinName} bot-connect slack ${bot.id} < slack-credentials.json`;
  const gmailCommand = `${INSTALL_IDENTITY.cliBinName} bot-connect gmail ${bot.id} < gmail-credentials.json`;

  const copyCmd = (key: string, command: string) => {
    copyToClipboard(command, undefined);
    setCopiedKey(key);
  };

  return (
    <div className="grid gap-8">
      <SettingsSection
        id="bot-tool-policy"
        title={gt`Tool fence and MCP servers`}
        description={gt`A bot may only call tools matched by an allow glob and not excluded by deny. MCP servers not attached here are invisible to the bot.`}
        headerAction={
          <Button size="xs" variant="outline" onClick={onEditSettings}>
            <T>Edit in Settings</T>
          </Button>
        }
      >
        <SettingsRow
          title={gt`Attached MCP servers`}
          description={
            bot.toolPolicy.mcpServers.length === 0 ? (
              gt`None attached`
            ) : (
              <span className="mt-1 flex flex-wrap gap-1.5">
                {bot.toolPolicy.mcpServers.map((server) => (
                  <Badge key={server} variant="outline">
                    {server}
                  </Badge>
                ))}
              </span>
            )
          }
        />
        <SettingsRow
          title={gt`Allowed tools`}
          description={
            bot.toolPolicy.allow.length === 0 ? (
              gt`None allowed (bot can only reply in text)`
            ) : (
              <span className="mt-1 flex flex-wrap gap-1.5">
                {bot.toolPolicy.allow.map((glob) => (
                  <Badge key={glob} variant="outline">
                    {glob}
                  </Badge>
                ))}
              </span>
            )
          }
        />
        <SettingsRow
          title={gt`Denied tools`}
          description={
            bot.toolPolicy.deny.length === 0 ? (
              gt`None explicitly denied`
            ) : (
              <span className="mt-1 flex flex-wrap gap-1.5">
                {bot.toolPolicy.deny.map((glob) => (
                  <Badge key={glob} variant="outline">
                    {glob}
                  </Badge>
                ))}
              </span>
            )
          }
        />
        <SettingsRow
          title={gt`MCP gateway`}
          description={
            bot.gateway
              ? gt`Connected as "${{ name: bot.gateway.name }}" (${{ url: bot.gateway.mcpUrl }}). Each turn exchanges bot credentials for a short-lived token in the asker's name.`
              : gt`Not configured. Enable Gateway in Settings to reach an OAuth token-exchange MCP server on behalf of whoever asked.`
          }
          control={
            <Badge variant={bot.gateway ? "success" : "outline"}>
              {bot.gateway ? <T>Configured</T> : <T>Off</T>}
            </Badge>
          }
        />
      </SettingsSection>

      <SettingsSection
        id="bot-channels"
        title={gt`Channels and connectors`}
        description={gt`Where this bot receives messages, posts replies, and watches for event triggers.`}
      >
        <SettingsRow
          title={gt`T3 Code`}
          description={gt`Always available from this workspace. Approvals for turns you start appear inline here.`}
          control={
            <Badge variant="success">
              <T>Active</T>
            </Badge>
          }
        />
        <SettingsRow
          title={gt`Team Relay`}
          description={
            relayEnvId !== null
              ? bot.kind === "team"
                ? gt`Team bots wait for a relay Admin to approve them before teammates can message them in Messaging.`
                : gt`Personal bots stay private to you on this server.`
              : gt`Turn on Team Relay in Settings → Labs to share team bots with your organization.`
          }
          control={
            relayEnvId !== null ? (
              <Button size="xs" variant="outline" render={<Link to="/bots/org" />}>
                <T>Org team bots</T>
              </Button>
            ) : (
              <Button size="xs" variant="outline" render={<Link to="/settings/labs" />}>
                <T>Settings → Labs</T>
              </Button>
            )
          }
        />
        <SettingsRow
          title={gt`Slack app`}
          description={gt`Connect a dedicated Slack Socket Mode app for this bot on host ${{ env: environmentId.slice(0, 8) }} by piping its credentials JSON to the CLI command.`}
          control={
            <Button size="xs" variant="outline" onClick={() => copyCmd("slack", slackCommand)}>
              <CopyIcon className="size-3" />
              {copiedKey === "slack" ? <T>Copied</T> : <T>Copy CLI command</T>}
            </Button>
          }
        >
          <code className="mt-1.5 block overflow-x-auto rounded bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
            {slackCommand}
          </code>
        </SettingsRow>
        <SettingsRow
          title={gt`Google mailbox (Gmail)`}
          description={gt`Watch a dedicated Google mailbox for gmail_received routines by piping the service-account JSON to the CLI command on the bot's host.`}
          control={
            <Button size="xs" variant="outline" onClick={() => copyCmd("gmail", gmailCommand)}>
              <CopyIcon className="size-3" />
              {copiedKey === "gmail" ? <T>Copied</T> : <T>Copy CLI command</T>}
            </Button>
          }
        >
          <code className="mt-1.5 block overflow-x-auto rounded bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
            {gmailCommand}
          </code>
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}

function BotSettingsSection({
  environmentId,
  bot,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const remove = useAtomCommand(botsEnvironment.delete, {
    label: "delete bot",
    reportFailure: false,
  });
  const [deleteFailure, setDeleteFailure] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const deleteBot = async () => {
    setDeleteFailure(null);
    setDeleting(true);
    const result = await remove({ environmentId, input: { id: bot.id } });
    setDeleting(false);
    setConfirmingDelete(false);
    if (result._tag !== "Success") {
      setDeleteFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    void navigate({ to: "/bots", replace: true });
  };

  return (
    <div className="grid gap-8">
      <BotEditorForm
        key={`${bot.id}:${bot.updatedAt}`}
        environmentId={environmentId}
        initial={botToDraft(bot)}
        showCancel={false}
        saveLabel={gt`Save changes`}
      />

      <SettingsSection id="bot-danger-zone" title={gt`Danger zone`}>
        {deleteFailure ? (
          <p role="alert" className="px-3 py-2 text-sm text-destructive sm:px-4">
            {deleteFailure}
          </p>
        ) : null}
        <SettingsRow
          title={gt`Delete ${{ name: bot.name }}`}
          description={gt`Stops running turns and removes this bot. Past conversation threads remain archived and fenced.`}
          control={
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canOperate}
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash2Icon className="size-3.5" />
              <T>Delete bot</T>
            </Button>
          }
        />
      </SettingsSection>
      <BotConfirmDialog
        open={confirmingDelete}
        busy={deleting}
        title={gt`Delete "${{ name: bot.name }}"?`}
        description={gt`This cannot be undone.`}
        confirmLabel={<T>Delete bot</T>}
        onConfirm={() => void deleteBot()}
        onOpenChange={setConfirmingDelete}
      />
    </div>
  );
}

/** Newest audit rows the Safety tab shows. */
const BOT_AUDIT_PAGE = 100;

function BotSafetyTab({
  environmentId,
  bot,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const auditQuery = useEnvironmentQuery(
    botsEnvironment.auditList({ environmentId, input: { botId: bot.id, limit: BOT_AUDIT_PAGE } }),
  );
  const canKill = useAtomValue(botsEnvironment.killSwitch.permissionAtom(environmentId));
  const killSwitch = useAtomCommand(botsEnvironment.killSwitch, {
    label: "bot kill switch",
    reportFailure: false,
  });
  const audit: BotAuditFeed =
    auditQuery.data !== undefined && auditQuery.data !== null
      ? { status: "ready", entries: auditQuery.data.entries, hasMore: auditQuery.data.hasMore }
      : auditQuery.error !== null
        ? { status: "failed", message: auditQuery.error }
        : { status: "loading" };
  return (
    <BotSafetyPanel
      bot={bot}
      canOperate={canOperate && canKill}
      audit={audit}
      killSwitch={async (drill, reason) => {
        const result = await killSwitch({
          environmentId,
          input: { botId: bot.id, reason, ...(drill ? { drill } : {}) },
        });
        auditQuery.refresh();
        return result._tag === "Success"
          ? result.value
          : (botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      }}
    />
  );
}
