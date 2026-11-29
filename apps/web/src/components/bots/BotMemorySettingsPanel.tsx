import { filterBotMemoryFacts } from "@t3tools/client-runtime/state/bot-platform";
import type { BotMemoryScope, BotMemoryState } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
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
  const gt = useGT();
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
          <T>Bot memory needs an environment that runs bots.</T>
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
    all: gt("All", { $context: "memory scope filter" }),
    shared: gt("Shared", { $context: "memory scope filter" }),
    bot: gt("Bot", { $context: "memory scope filter" }),
    project: gt("Project", { $context: "memory scope filter" }),
  };
  const stateLabels = {
    active: gt("Active ({count})", { count: view.counts.active }),
    paused: gt("Paused ({count})", { count: view.counts.paused }),
    forgotten: gt("Forgotten ({count})", { count: view.counts.forgotten }),
  };

  return (
    <SettingsPageContainer>
      <SettingsSection title={gt("Memory")}>
        <BotMemoryAddFact environmentId={environmentId} bots={liveBots} />
      </SettingsSection>
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4">
          <ToggleGroup
            aria-label={gt("Memory scope")}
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
            aria-label={gt("Memory state")}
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
            aria-label={gt("Search memories")}
            placeholder={gt("Search memories")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <SettingsSection title={gt("Memories")} hideTitle>
          {view.facts.length === 0 ? (
            <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
              {facts.isPending ? gt("Loading memories…") : gt("No memories here yet.")}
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
