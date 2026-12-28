import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  RoutineImportBotMapping,
  RoutineImportInput,
  RoutineImportPlan,
  RoutineImportPlanItem,
} from "@t3tools/contracts/routineImport";
import { T, msg, part, plural, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { botsEnvironment } from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { FailureNote } from "../settings/teamRelayCommon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const REASONS = {
  deleted: msg({ context: "routine import: why a routine is skipped" })`Deleted`,
  paused: msg({ context: "routine import: why a routine is skipped" })`Paused`,
  platform_default: msg`Platform default`,
  duplicate: msg`Duplicate of another routine`,
  already_imported: msg`Already imported`,
  needs_self_export: msg`Needs the bot's self-export for its instruction`,
  unknown_trigger: msg`Unknown trigger`,
  needs_trigger: msg`Needs a trigger T3 does not run yet`,
  unsupported_schedule: msg`Schedule T3 cannot express`,
  invalid_time_zone: msg`Unknown time zone`,
  unmapped_bot: msg`No T3 bot chosen`,
} as const;

const BEHAVIOURS = {
  proactive_work: msg`Proactive work`,
  intro_on_first_contact: msg`Intro on first contact`,
  inactivity_check_in: msg`Inactivity check-in`,
} as const;

const readFiles = (files: FileList | null) =>
  Promise.all([...(files ?? [])].map((file) => file.text()));

/** Bots → Org team bots → Import routines: preview another platform's routines, map bots, import them off. */
export function RoutineImportSection() {
  const { environment } = useSettingsScope();
  const environmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;
  if (environmentId === null) return null;
  return <RoutineImportSectionBody key={environmentId} environmentId={environmentId} />;
}

export function RoutineImportSectionBody({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const bots = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} })).data?.bots;
  const canImport = useAtomValue(botsEnvironment.applyRoutineImport.permissionAtom(environmentId));
  const planCommand = useAtomCommand(botsEnvironment.planRoutineImport, {
    label: "preview a routine import",
  });
  const applyCommand = useAtomCommand(botsEnvironment.applyRoutineImport, {
    label: "import routines",
  });
  const inventoryRef = useRef<HTMLInputElement>(null);
  const exportsRef = useRef<HTMLInputElement>(null);
  const [inventoryCsv, setInventoryCsv] = useState<string | null>(null);
  const [selfExports, setSelfExports] = useState<ReadonlyArray<string>>([]);
  const [mappings, setMappings] = useState<ReadonlyArray<RoutineImportBotMapping>>([]);
  const [plan, setPlan] = useState<RoutineImportPlan | null>(null);
  const [imported, setImported] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const inputFor = (next: ReadonlyArray<RoutineImportBotMapping>): RoutineImportInput => ({
    ...(inventoryCsv === null ? {} : { inventoryCsv }),
    selfExports,
    mappings: next,
  });

  const preview = async (next: ReadonlyArray<RoutineImportBotMapping>) => {
    setBusy(true);
    setFailure(null);
    setImported(null);
    const result = await planCommand({ environmentId, input: inputFor(next) });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    setPlan(result.value);
  };

  const mapBot = (sourceBotId: string, botId: BotId | null) => {
    const next = [
      ...mappings.filter((mapping) => mapping.sourceBotId !== sourceBotId),
      ...(botId === null ? [] : [{ sourceBotId, botId }]),
    ];
    setMappings(next);
    void preview(next);
  };

  const apply = async () => {
    setBusy(true);
    setFailure(null);
    const result = await applyCommand({ environmentId, input: inputFor(mappings) });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    setPlan(result.value.plan);
    setImported(result.value.created.length);
  };

  const items = plan?.bots.flatMap((bot) => bot.items) ?? [];
  const count = (action: RoutineImportPlanItem["action"]) =>
    items.filter((item) => item.action === action).length;
  const create = count("create");
  const skip = count("skip");
  const attention = count("attention");
  const hasInput = inventoryCsv !== null || selfExports.length > 0;

  const reasonText = (item: RoutineImportPlanItem) => {
    if (item.reason === "needs_trigger" && item.needsTrigger !== undefined)
      return gt`Waits for the ${{ trigger: item.needsTrigger }} trigger`;
    if (item.reason === "platform_default" && item.behaviour !== undefined)
      return gt`Platform default: turn on ${{ behaviour: messages(BEHAVIOURS[item.behaviour]) }} instead`;
    return item.reason === undefined ? null : messages(REASONS[item.reason]);
  };

  return (
    <SettingsSection
      id="comms-bot-routine-import"
      title={gt`Import routines`}
      description={gt`Bring routines over from another platform's export. Preview first; imported routines start turned off and belong to the T3 bot you choose.`}
    >
      <FailureNote failure={failure} />
      <SettingsRow
        title={gt`Export files`}
        description={gt`The routine inventory CSV, and each bot's self-export JSON.`}
        control={
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={inventoryRef}
              aria-label={gt`Inventory CSV`}
              accept=".csv,text/csv"
              className="sr-only"
              type="file"
              onChange={(event) =>
                void readFiles(event.currentTarget.files).then(([text]) => {
                  setInventoryCsv(text ?? null);
                  setPlan(null);
                })
              }
            />
            <input
              ref={exportsRef}
              aria-label={gt`Bot self-exports`}
              accept=".json,application/json"
              className="sr-only"
              multiple
              type="file"
              onChange={(event) =>
                void readFiles(event.currentTarget.files).then((texts) => {
                  setSelfExports(texts);
                  setPlan(null);
                })
              }
            />
            <Button size="xs" variant="outline" onClick={() => inventoryRef.current?.click()}>
              {inventoryCsv === null ? <T>Choose CSV</T> : <T>CSV chosen</T>}
            </Button>
            <Button size="xs" variant="outline" onClick={() => exportsRef.current?.click()}>
              {gt`${plural(
                { count: selfExports.length },
                {
                  "=0": "Choose self-exports",
                  one: part`${{ count: selfExports.length }} self-export`,
                  other: part`${{ count: selfExports.length }} self-exports`,
                },
              )}`}
            </Button>
            <Button size="xs" disabled={!hasInput || busy} onClick={() => void preview(mappings)}>
              <T>Preview import</T>
            </Button>
          </div>
        }
      />
      {plan === null ? null : (
        <>
          <SettingsRow
            title={gt`${{ create }} to create, ${{ skip }} to skip, ${{ attention }} need attention`}
            description={
              imported === null
                ? gt`Deleted and paused routines are counted per bot and never imported.`
                : gt`${plural(
                    { count: imported },
                    {
                      one: part`Imported ${{ count: imported }} routine, turned off. Turn each on in Routines when it is ready.`,
                      other: part`Imported ${{ count: imported }} routines, turned off. Turn each on in Routines when it is ready.`,
                    },
                  )}`
            }
            control={
              create > 0 && imported === null ? (
                <Button size="xs" disabled={!canImport || busy} onClick={() => void apply()}>
                  <T>Import</T>
                </Button>
              ) : undefined
            }
          />
          {plan.problems.map((problem) => (
            <SettingsRow key={problem} title={gt`Could not read a file`} description={problem} />
          ))}
          {plan.bots
            .filter((bot) => bot.items.length > 0)
            .map((bot) => {
              const label = bot.name ?? bot.sourceBotId;
              const chosen = bots?.find((candidate) => candidate.id === bot.botId);
              return (
                <SettingsRow
                  key={bot.sourceBotId}
                  title={label}
                  description={
                    <span className="grid gap-1">
                      <span>
                        {gt`${{ deleted: bot.deleted }} deleted, ${{ paused: bot.paused }} paused`}
                        {bot.hasSelfExport ? null : ` · ${gt`no self-export`}`}
                      </span>
                      {bot.items.map((item) => (
                        <span key={item.sourceId} className="flex flex-wrap items-center gap-2">
                          <Badge
                            variant={
                              item.action === "create"
                                ? "success"
                                : item.action === "attention"
                                  ? "warning"
                                  : "outline"
                            }
                          >
                            {item.action === "create"
                              ? gt({ context: "routine import action" })`Create`
                              : item.action === "skip"
                                ? gt({ context: "routine import action" })`Skip`
                                : gt({ context: "routine import action" })`Attention`}
                          </Badge>
                          <span>{item.name}</span>
                          {reasonText(item) === null ? null : (
                            <span className="text-muted-foreground">{reasonText(item)}</span>
                          )}
                        </span>
                      ))}
                    </span>
                  }
                  control={
                    <Select
                      value={bot.botId ?? ""}
                      onValueChange={(id) => mapBot(bot.sourceBotId, id ? (id as BotId) : null)}
                    >
                      <SelectTrigger size="sm" aria-label={gt`T3 bot for ${{ bot: label }}`}>
                        <SelectValue placeholder={gt`Choose a T3 bot`}>{chosen?.name}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {(bots ?? []).map((candidate) => (
                          <SelectItem
                            key={candidate.id}
                            value={candidate.id}
                            label={candidate.name}
                          >
                            {candidate.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  }
                />
              );
            })}
        </>
      )}
    </SettingsSection>
  );
}
