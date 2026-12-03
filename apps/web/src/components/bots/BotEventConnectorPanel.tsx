import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  type Bot,
  type BotEventConnectorTestResult,
  type GitHubConnectorEvent,
  type GitHubEventConnector,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

function OutcomeLabel(props: { readonly outcome: BotEventConnectorTestResult["outcome"] }) {
  switch (props.outcome) {
    case "idle":
      return <T>Idle</T>;
    case "delivered":
      return <T>Delivered</T>;
    case "filtered":
      return <T>Filtered</T>;
    case "rejected":
      return <T>Rejected</T>;
    case "error":
      return <T>Error</T>;
  }
}

function EventLabel(props: { readonly event: GitHubConnectorEvent }) {
  switch (props.event) {
    case "issues":
      return <T>Issues</T>;
    case "issue_comment":
      return <T>Issue comments</T>;
    case "pull_request":
      return <T>Pull requests</T>;
  }
}

export function BotEventConnectorPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly connectors: ReadonlyArray<GitHubEventConnector>;
  readonly bots: ReadonlyArray<Bot>;
  readonly canOperate: boolean;
  readonly busyId: string | null;
  readonly testPreviews: Readonly<Record<string, BotEventConnectorTestResult>>;
  readonly onTest: (id: string) => void;
  readonly onDelete: (id: string) => void;
  readonly onCreate: (input: {
    name: string;
    botId: string;
    repository: string;
    accountLabel: string;
    events: ReadonlyArray<GitHubConnectorEvent>;
  }) => void;
}) {
  const { connectors, bots, canOperate, busyId, testPreviews, onTest, onDelete, onCreate } = props;
  const gt = useGT();
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [botId, setBotId] = useState("");
  const [repository, setRepository] = useState("");
  const [accountLabel, setAccountLabel] = useState("");
  const [events, setEvents] = useState<ReadonlyArray<GitHubConnectorEvent>>(["issues"]);

  const toggleEvent = (event: GitHubConnectorEvent) => {
    setEvents((current) =>
      current.includes(event) ? current.filter((entry) => entry !== event) : [...current, event],
    );
  };

  const submit = () => {
    if (name.trim() === "" || botId === "" || events.length === 0) return;
    onCreate({
      name: name.trim(),
      botId,
      repository: repository.trim(),
      accountLabel: accountLabel.trim(),
      events,
    });
    setName("");
    setRepository("");
    setAccountLabel("");
    setFormOpen(false);
  };

  return (
    <section aria-label={gt("GitHub event connectors")} className="mb-4 rounded-xl border p-4">
      <h2 className="mb-3 text-sm font-semibold">
        <T>GitHub event connectors</T>
      </h2>
      {connectors.length > 0 ? (
        <ul className="mb-3 flex flex-col gap-3">
          {connectors.map((connector) => {
            const busy = busyId === connector.id;
            const delivery = connector.lastDelivery;
            const preview = testPreviews[connector.id];
            return (
              <li key={connector.id} className="rounded-lg border p-3">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{connector.name}</span>
                  <span className="font-mono text-2xs text-muted-foreground">
                    {connector.repository}
                  </span>
                  {connector.events.map((event) => (
                    <span
                      key={event}
                      className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium"
                    >
                      <EventLabel event={event} />
                    </span>
                  ))}
                </div>
                <p className="mb-1 text-2xs text-muted-foreground">
                  {gt("Account: {account} · Scope: {scope}", {
                    account: connector.accountLabel,
                    scope: connector.scopeSummary,
                  })}
                </p>
                <p className="mb-2 text-2xs text-muted-foreground">
                  {delivery === null ? (
                    <T>No deliveries yet</T>
                  ) : (
                    <>
                      <span className="rounded-full bg-muted px-1.5 py-0.5 font-medium">
                        <OutcomeLabel outcome={delivery.outcome} />
                      </span>{" "}
                      {delivery.summary}
                      {delivery.isTestEvent ? (
                        <span className="italic">
                          {" "}
                          <T>(test event)</T>
                        </span>
                      ) : null}
                    </>
                  )}
                </p>
                {preview !== undefined ? (
                  <pre className="mb-2 max-h-48 overflow-auto rounded-md border bg-muted/40 p-2 text-2xs whitespace-pre-wrap">
                    {preview.renderedPromptPreview}
                  </pre>
                ) : null}
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canOperate || busy}
                    onClick={() => onTest(connector.id)}
                  >
                    <T>Send test event</T>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!canOperate || busy}
                    aria-label={gt("Delete connector")}
                    onClick={() => onDelete(connector.id)}
                  >
                    <Trash2Icon className="size-3.5" aria-hidden />
                    <T>Delete</T>
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {formOpen ? (
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <input
            className="rounded-md border bg-background px-2 py-1 text-sm"
            placeholder={gt("Connector name")}
            aria-label={gt("Connector name")}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <select
            className="rounded-md border bg-background px-2 py-1 text-sm"
            aria-label={gt("Bot")}
            value={botId}
            onChange={(event) => setBotId(event.target.value)}
          >
            <option value="">{gt("Choose a bot")}</option>
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
          <input
            className="rounded-md border bg-background px-2 py-1 text-sm"
            placeholder="owner/repo"
            aria-label={gt("Repository")}
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
          />
          <input
            className="rounded-md border bg-background px-2 py-1 text-sm"
            placeholder="@github-readonly"
            aria-label={gt("Account label")}
            value={accountLabel}
            onChange={(event) => setAccountLabel(event.target.value)}
          />
          <div className="flex flex-wrap gap-3">
            {(["issues", "issue_comment", "pull_request"] as const).map((event) => (
              <label key={event} className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={events.includes(event)}
                  onChange={() => toggleEvent(event)}
                />
                <EventLabel event={event} />
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              disabled={!canOperate || name.trim() === "" || botId === "" || events.length === 0}
              onClick={submit}
            >
              <T>Add connector</T>
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setFormOpen(false)}>
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={!canOperate}
          onClick={() => setFormOpen(true)}
        >
          <T>Add GitHub connector</T>
        </Button>
      )}
    </section>
  );
}

function BotEventConnectorLoader(props: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
}) {
  const { environmentId, bots } = props;
  const messages = useMessages();
  const connectorsQuery = useEnvironmentQuery(
    serverEnvironment.botEventConnectorsLive({ environmentId, input: {} }),
    messages,
  );
  const upsertConnector = useAtomCommand(serverEnvironment.upsertBotEventConnector, {
    label: "upsert bot event connector",
  });
  const deleteConnector = useAtomCommand(serverEnvironment.deleteBotEventConnector, {
    label: "delete bot event connector",
  });
  const testConnector = useAtomCommand(serverEnvironment.testBotEventConnector, {
    label: "test bot event connector",
  });
  const canOperate = useAtomValue(
    serverEnvironment.upsertBotEventConnector.permissionAtom(environmentId),
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testPreviews, setTestPreviews] = useState<
    Readonly<Record<string, BotEventConnectorTestResult>>
  >({});

  const connectors = connectorsQuery.data?.connectors ?? [];

  const run = async (
    command: (args: { environmentId: EnvironmentId; input: never }) => Promise<unknown>,
    input: unknown,
    id: string,
  ) => {
    if (busyId !== null) return;
    setBusyId(id);
    const result = await command({ environmentId, input: input as never });
    setBusyId(null);
    return result;
  };

  return (
    <BotEventConnectorPanel
      environmentId={environmentId}
      connectors={connectors}
      bots={bots}
      canOperate={canOperate}
      busyId={busyId}
      testPreviews={testPreviews}
      onTest={(id) => {
        void run(testConnector, { id }, id).then((result) => {
          if (
            result !== null &&
            typeof result === "object" &&
            (result as { _tag?: string })._tag === "Success" &&
            "value" in result
          ) {
            setTestPreviews((current) => ({
              ...current,
              [id]: (result as { value: BotEventConnectorTestResult }).value,
            }));
          }
        });
      }}
      onDelete={(id) => void run(deleteConnector, { id }, id)}
      onCreate={(input) =>
        void run(
          upsertConnector,
          {
            name: input.name,
            botId: input.botId,
            repository: input.repository,
            accountLabel: input.accountLabel,
            events: input.events,
            enabled: true,
          },
          "create",
        )
      }
    />
  );
}

export function BotEventConnectorGate(props: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
}) {
  const enabled = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.botEventConnectorEnabled,
  );
  if (!enabled) return null;
  return <BotEventConnectorLoader {...props} />;
}
