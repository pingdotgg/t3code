import { useAtomValue } from "@effect/atom-react";
import {
  filterBotMemoryFacts,
  selectLiveBotSignInCards,
} from "@t3tools/client-runtime/state/bot-platform";
import type {
  BotAutonomyPolicySetInput,
  BotDecisionId,
  BotDecisionResolveInput,
  BotProfile,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { LayoutDashboardIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useRightPanelStore } from "~/rightPanelStore";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { BotAutonomyControls } from "./BotAutonomyControls";
import { BotDecisionQueue } from "./BotDecisionQueue";
import { BotInspectorAppAccess } from "./BotInspectorAppAccess";
import { BotInspectorIdentity } from "./BotInspectorIdentity";
import { BotInspectorSessions } from "./BotInspectorSessions";
import { BotMemoryAddFact } from "./BotMemoryAddFact";
import { BotMemoryFactRow } from "./BotMemoryFactRow";
import { BotServiceRow } from "./BotServiceRow";
import { useBotSessionForThread } from "./useBotPlatform";

const INSPECTOR_MEMORY_LIMIT = 100;
const INSPECTOR_DECISIONS_LIMIT = 50;

function InspectorSection({
  title,
  settingsLink,
  children,
}: {
  readonly title: string;
  readonly settingsLink?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2 border-b border-border px-3 py-3 last:border-b-0">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 text-xs font-semibold text-foreground">{title}</h3>
        {settingsLink}
      </div>
      {children}
    </section>
  );
}

const SETTINGS_LINK_CLASS = "text-xs text-muted-foreground hover:text-foreground hover:underline";

function BotInspectorMemory({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
}) {
  const gt = useGT();
  const facts = useEnvironmentQuery(
    botPlatformEnvironment.memoryList({
      environmentId,
      input: { botId: bot.id, limit: INSPECTOR_MEMORY_LIMIT },
    }),
  );
  const view = filterBotMemoryFacts(facts.data?.facts ?? [], { state: "active" });
  return (
    <>
      {view.facts.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt("{name} has no memories yet.", { name: bot.name })}
        </p>
      ) : (
        <ul className="-mx-3 divide-y divide-border">
          {view.facts.map((fact) => (
            <BotMemoryFactRow key={fact.id} environmentId={environmentId} fact={fact} />
          ))}
        </ul>
      )}
      {view.counts.paused > 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt("{count, plural, =1 {1 paused memory} other {{count} paused memories}}", {
            count: view.counts.paused,
          })}
        </p>
      ) : null}
      <div className="-mx-3">
        <BotMemoryAddFact environmentId={environmentId} bots={[bot]} defaultBotId={bot.id} />
      </div>
    </>
  );
}

function BotInspectorServices({
  environmentId,
  bot,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const list = useEnvironmentQuery(
    botPlatformEnvironment.connectionsList({ environmentId, input: { botId: bot.id } }),
  ).data;
  const cards = useEnvironmentQuery(
    botPlatformEnvironment.signInList({ environmentId, input: { botId: bot.id } }),
  ).data;
  const liveCards = selectLiveBotSignInCards(cards?.cards ?? [], threadId);
  if (list === null || list.connections.length === 0) {
    return <p className="text-xs text-muted-foreground">{gt("No services added yet.")}</p>;
  }
  return (
    <ul className="-mx-3 divide-y divide-border">
      {list.connections.map((connection) => (
        <BotServiceRow
          key={connection.id}
          environmentId={environmentId}
          connection={connection}
          switches={list.switches}
          bots={[bot]}
          liveCard={liveCards.find((card) => card.connectionId === connection.id) ?? null}
        />
      ))}
    </ul>
  );
}

function BotInspectorDecisions({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
}) {
  const [busyDecisionId, setBusyDecisionId] = useState<BotDecisionId | null>(null);
  const decisionsQuery = useEnvironmentQuery(
    botPlatformEnvironment.decisionsList({
      environmentId,
      input: { botId: bot.id, limit: INSPECTOR_DECISIONS_LIMIT },
    }),
  );
  const policyQuery = useEnvironmentQuery(
    botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId: bot.id } }),
  );
  const canResolve = useAtomValue(
    botPlatformEnvironment.decisionsResolve.permissionAtom(environmentId),
  );
  const resolveDecision = useAtomCommand(botPlatformEnvironment.decisionsResolve);

  const handleResolve = async (input: BotDecisionResolveInput) => {
    if (!canResolve || busyDecisionId !== null) return;
    setBusyDecisionId(input.decisionId);
    await resolveDecision({ environmentId, input });
    setBusyDecisionId(null);
  };

  return (
    <BotDecisionQueue
      decisions={decisionsQuery.data?.decisions ?? []}
      onResolve={(input) => void handleResolve(input)}
      busyDecisionId={busyDecisionId}
      showEmptyState
      {...(policyQuery.data !== null
        ? { protectedDomains: policyQuery.data.policy.protectedDomains }
        : {})}
    />
  );
}

function BotInspectorAutonomy({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const policyQuery = useEnvironmentQuery(
    botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId: bot.id } }),
  );
  const triggersQuery = useEnvironmentQuery(
    botPlatformEnvironment.triggersList({ environmentId, input: { botId: bot.id } }),
  );
  const workersQuery = useEnvironmentQuery(
    botPlatformEnvironment.workersList({ environmentId, input: { botId: bot.id } }),
  );
  const canSetPolicy = useAtomValue(
    botPlatformEnvironment.autonomySetPolicy.permissionAtom(environmentId),
  );
  const setPolicy = useAtomCommand(botPlatformEnvironment.autonomySetPolicy);

  const handleUpdatePolicy = async (input: BotAutonomyPolicySetInput) => {
    if (!canSetPolicy || saving) return;
    setSaving(true);
    await setPolicy({ environmentId, input });
    setSaving(false);
  };

  if (policyQuery.data === null) {
    return (
      <p className="text-xs text-muted-foreground">
        {policyQuery.isPending
          ? gt("Loading autonomy policy…")
          : gt("Autonomy policy unavailable.")}
      </p>
    );
  }

  return (
    <BotAutonomyControls
      policy={policyQuery.data.policy}
      triggers={triggersQuery.data?.triggers ?? []}
      workers={workersQuery.data?.workers ?? []}
      disabled={!canSetPolicy || saving}
      defaultExpanded={false}
      onUpdatePolicy={(input) => void handleUpdatePolicy(input)}
    />
  );
}

export function BotInspectorPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const match = useBotSessionForThread(environmentId, threadId);
  if (match === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <T>This thread does not belong to a bot.</T>
      </p>
    );
  }
  const { bot } = match;
  const settingsSearch = { machine: environmentId };
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto" data-slot="bot-inspector">
      <InspectorSection
        title={gt("Bot")}
        settingsLink={
          <Button
            size="micro"
            variant="ghost-muted"
            onClick={() => useRightPanelStore.getState().open(threadRef, "bot-cockpit")}
          >
            <LayoutDashboardIcon />
            <T>Cockpit</T>
          </Button>
        }
      >
        <BotInspectorIdentity environmentId={environmentId} bot={bot} />
      </InspectorSection>
      <InspectorSection title={gt("Decisions")}>
        <BotInspectorDecisions environmentId={environmentId} bot={bot} />
      </InspectorSection>
      <InspectorSection title={gt("Autonomy & loops")}>
        <BotInspectorAutonomy environmentId={environmentId} bot={bot} />
      </InspectorSection>
      <InspectorSection
        title={gt("Memory")}
        settingsLink={
          <Link to="/settings/memory" search={settingsSearch} className={SETTINGS_LINK_CLASS}>
            <T>Manage</T>
          </Link>
        }
      >
        <BotInspectorMemory environmentId={environmentId} bot={bot} />
      </InspectorSection>
      <InspectorSection
        title={gt("Services")}
        settingsLink={
          <Link to="/settings/bot-services" search={settingsSearch} className={SETTINGS_LINK_CLASS}>
            <T>Manage</T>
          </Link>
        }
      >
        <BotInspectorServices environmentId={environmentId} bot={bot} threadId={threadId} />
      </InspectorSection>
      <InspectorSection title={gt("Sessions & history")}>
        <BotInspectorSessions environmentId={environmentId} bot={bot} threadId={threadId} />
      </InspectorSection>
      <InspectorSection title={gt("Permissions")}>
        <BotInspectorAppAccess environmentId={environmentId} bot={bot} />
      </InspectorSection>
    </div>
  );
}
