import { filterBotMemoryFacts } from "@t3tools/client-runtime/state/bot-platform";
import type { BotMemoryScope, BotMemoryState } from "@t3tools/contracts";
import { useState } from "react";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BotMemoryAddFact } from "./BotMemoryAddFact";
import { BotMemoryFactRow } from "./BotMemoryFactRow";
import { BotMemoryReviewSettings } from "./BotMemoryReviewSettings";
import { useBotList } from "./useBotPlatform";

const SCOPES = ["all", "shared", "bot", "project"] as const;
const STATES = ["active", "paused", "forgotten"] as const;
// The settings page reads one page; the server orders it newest first.
const MEMORY_PAGE_LIMIT = 200;

export function BotMemorySettingsPanel() {
  const environmentId = useSettingsScope().environment?.environmentId ?? null;
  const [scope, setScope] = useState<(typeof SCOPES)[number]>("all");
  const [state, setState] = useState<BotMemoryState>("active");
  const [search, setSearch] = useState("");
  const bots = useBotList(environmentId);
  const facts = useEnvironmentQuery(
    environmentId === null || !bots.supported
      ? null
      : botPlatformEnvironment.memoryList({ environmentId, input: { limit: MEMORY_PAGE_LIMIT } }),
  );

  if (environmentId === null || bots.unavailable) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          Bot memory needs an environment that runs bots.
        </p>
      </SettingsPageContainer>
    );
  }
  const liveBots = (bots.data?.bots ?? []).filter((bot) => bot.deletedAt === null);
  const botNames = new Map(liveBots.map((bot) => [bot.id, bot.name] as const));
  const view = filterBotMemoryFacts(facts.data?.facts ?? [], {
    state,
    search,
    ...(scope === "all" ? {} : { scope: scope as BotMemoryScope }),
  });
  const scopeLabels = {
    all: "All",
    shared: "Shared",
    bot: "Bot",
    project: "Project",
  };
  const stateLabels = {
    active: `Active (${view.counts.active})`,
    paused: `Paused (${view.counts.paused})`,
    forgotten: `Forgotten (${view.counts.forgotten})`,
  };

  return (
    <SettingsPageContainer>
      <SettingsSection title={"Memory"}>
        <BotMemoryAddFact environmentId={environmentId} bots={liveBots} />
      </SettingsSection>
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4">
          <ToggleGroup
            aria-label={"Memory scope"}
            value={[scope]}
            onValueChange={(next) => {
              const value = SCOPES.find((candidate) => candidate === next[0]);
              if (value) setScope(value);
            }}
          >
            {SCOPES.map((value) => (
              <Toggle key={value} value={value}>
                {scopeLabels[value]}
              </Toggle>
            ))}
          </ToggleGroup>
          <ToggleGroup
            aria-label={"Memory state"}
            value={[state]}
            onValueChange={(next) => {
              const value = STATES.find((candidate) => candidate === next[0]);
              if (value) setState(value);
            }}
          >
            {STATES.map((value) => (
              <Toggle key={value} value={value}>
                {stateLabels[value]}
              </Toggle>
            ))}
          </ToggleGroup>
          <Input
            size="sm"
            type="search"
            className="ms-auto max-w-56"
            aria-label={"Search memories"}
            placeholder={"Search memories"}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <SettingsSection title={"Memories"} hideTitle>
          {view.facts.length === 0 ? (
            <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
              {facts.isPending ? "Loading memories…" : "No memories here yet."}
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {view.facts.map((fact) => (
                <BotMemoryFactRow
                  key={fact.id}
                  environmentId={environmentId}
                  fact={fact}
                  {...(fact.botId === null || !botNames.has(fact.botId)
                    ? {}
                    : { ownerLabel: botNames.get(fact.botId)! })}
                />
              ))}
            </ul>
          )}
        </SettingsSection>
      </section>
      <BotMemoryReviewSettings environmentId={environmentId} bots={liveBots} />
    </SettingsPageContainer>
  );
}
