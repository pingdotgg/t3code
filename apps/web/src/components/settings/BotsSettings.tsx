import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { Bot } from "@t3tools/contracts/bots";
import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  BookOpenIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { botsEnvironment } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotEditorForm } from "../bots/BotEditorForm";
import { BotSecretRequestCards } from "../bots/BotSecretRequestCards";
import { botToDraft, EMPTY_BOT_DRAFT, type BotDraft } from "../bots/botEditor.logic";
import { BotAvatar, buildBotRouteParams } from "../bots/botPresentation";
import { Badge } from "../ui/badge";
import { BotSkillsPanel } from "./BotSkillsPanel";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

/** Bots (Labs) for the selected environment: the list, a message box per bot, and one editor. */
export function BotsSection() {
  const { environment } = useSettingsScope();
  const environmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;
  if (environmentId === null) return null;
  return <BotsSectionBody key={environmentId} environmentId={environmentId} />;
}

function BotsSectionBody({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const bots = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} }));
  const canOperate = useAtomValue(botsEnvironment.upsert.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botsEnvironment.setEnabled, {
    label: "set bot enabled",
    reportFailure: false,
  });
  const remove = useAtomCommand(botsEnvironment.delete, {
    label: "delete bot",
    reportFailure: false,
  });
  const message = useAtomCommand(botsEnvironment.message, {
    label: "message bot",
    reportFailure: false,
  });
  const [editing, setEditing] = useState<BotDraft | null>(null);
  const [messaging, setMessaging] = useState<{ id: BotId; text: string } | null>(null);
  const [skillsOf, setSkillsOf] = useState<BotId | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const report = (result: { readonly _tag: string }) => {
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result as never);
    setFailure(botFailure(error) ?? gt`The request failed.`);
    return false;
  };

  const toggle = async (bot: Bot, enabled: boolean) => {
    setFailure(null);
    report(await setEnabled({ environmentId, input: { id: bot.id, enabled } }));
  };
  const deleteBot = async (bot: Bot) => {
    const text = `${gt`Delete "${{ name: bot.name }}"?`}\n${gt`This cannot be undone.`}`;
    const confirmed =
      (await requestConfirmDialog(text, { variant: "destructive" })) ?? window.confirm(text);
    if (!confirmed) return;
    setFailure(null);
    report(await remove({ environmentId, input: { id: bot.id } }));
  };
  const send = async (target: { id: BotId; text: string }) => {
    const text = target.text.trim();
    if (text === "" || busy) return;
    setFailure(null);
    setBusy(true);
    const result = await message({ environmentId, input: { botId: target.id, text } });
    setBusy(false);
    if (!report(result) || result._tag !== "Success") return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
    });
  };

  const list = bots.data?.bots ?? [];
  return (
    <div className="space-y-8">
      <SettingsSection
        id="bots"
        title={gt`Bots`}
        headerAction={
          <Button
            size="xs"
            variant="outline"
            disabled={!canOperate || editing !== null}
            onClick={() => setEditing(EMPTY_BOT_DRAFT)}
          >
            <PlusIcon className="size-3.5" />
            <T>New bot</T>
          </Button>
        }
      >
        <SettingsRow
          title={gt`How bots work`}
          description={gt`Personal bots can use any provider. Team bots need a provider that can limit their tools.`}
        />
        {failure ? (
          <p role="alert" className="px-3 py-2 text-sm text-destructive sm:px-4">
            {failure}
          </p>
        ) : null}
        {list.length === 0 && bots.data !== null ? <SettingsRow title={gt`No bots yet`} /> : null}
        {list.map((bot) => (
          <SettingsRow
            key={bot.id}
            title={
              <span className="flex items-center gap-2">
                <BotAvatar seed={bot.id} bot={bot} environmentId={environmentId} size="xs" />
                <span>{bot.name}</span>
                <Badge variant="outline">{bot.kind === "team" ? gt`Team` : gt`Personal`}</Badge>
              </span>
            }
            description={bot.modelSelection.model}
            control={
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant="outline"
                  render={
                    <Link
                      to="/bots/$environmentId/$botId"
                      params={buildBotRouteParams(environmentId, bot.id)}
                    />
                  }
                >
                  <T>Open</T>
                  <ArrowUpRightIcon className="size-3" />
                </Button>
                <Switch
                  checked={bot.enabled}
                  disabled={!canOperate}
                  onCheckedChange={(checked) => void toggle(bot, Boolean(checked))}
                  aria-label={gt`Enable ${{ name: bot.name }}`}
                />
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Message ${{ name: bot.name }}`}
                  disabled={!canOperate}
                  onClick={() => setMessaging({ id: bot.id, text: "" })}
                >
                  <MessageSquareIcon className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Skills and behaviours for ${{ name: bot.name }}`}
                  aria-expanded={skillsOf === bot.id}
                  onClick={() => setSkillsOf(skillsOf === bot.id ? null : bot.id)}
                >
                  <BookOpenIcon className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Edit ${{ name: bot.name }}`}
                  disabled={!canOperate}
                  onClick={() => setEditing(botToDraft(bot))}
                >
                  <PencilIcon className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Delete ${{ name: bot.name }}`}
                  disabled={!canOperate}
                  onClick={() => void deleteBot(bot)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            }
          >
            {messaging?.id === bot.id ? (
              <div className="mt-2 flex items-center gap-2">
                <Input
                  aria-label={gt`Message to ${{ name: bot.name }}`}
                  value={messaging.text}
                  onChange={(event) =>
                    setMessaging({ id: bot.id, text: event.currentTarget.value })
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void send(messaging);
                  }}
                />
                <Button
                  size="xs"
                  disabled={busy || messaging.text.trim() === ""}
                  onClick={() => void send(messaging)}
                >
                  <T>Send</T>
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setMessaging(null)}>
                  <T>Cancel</T>
                </Button>
              </div>
            ) : null}
            <BotSecretRequestCards
              environmentId={environmentId}
              botId={bot.id}
              className="mt-2 flex flex-col gap-2"
            />
            {skillsOf === bot.id ? (
              <BotSkillsPanel
                environmentId={environmentId}
                botId={bot.id}
                canOperate={canOperate}
              />
            ) : null}
          </SettingsRow>
        ))}
      </SettingsSection>
      {editing ? (
        <BotEditorForm
          // A new draft per bot keeps the form's state from leaking between edits.
          key={editing.id ?? "new"}
          environmentId={environmentId}
          initial={editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}
