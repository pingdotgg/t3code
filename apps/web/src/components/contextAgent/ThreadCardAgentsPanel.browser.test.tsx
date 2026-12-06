import "~/index.css";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ContextAgentBoardAgent,
  type ContextAgentBoardUpdate,
  type ContextAgentCardAgentUpdate,
  type ContextAgentCommandResult,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  driver: "contextAgent",
  board: null as ContextAgentBoardUpdate,
  subscribed: [] as unknown[],
  transcripts: {} as Record<string, ContextAgentCardAgentUpdate>,
  transcriptLimits: [] as number[],
  canOperate: true,
  commands: [] as unknown[],
}));

vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShell: (() => ({ id: "thread", providerInstanceId: "agent" })) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  useEnvironmentProviders: () =>
    new Map([
      [
        EnvironmentId.make("environment"),
        [
          {
            instanceId: ProviderInstanceId.make("agent"),
            driver: ProviderDriverKind.make(state.driver),
          } as ServerProvider,
        ],
      ],
    ]),
}));
// The atoms stand in for their own targets, which the query mock below reads.
vi.mock(import("../../state/contextAgentBoard"), () => ({
  contextAgentBoardEnvironment: {
    board: ((target: unknown) => {
      state.subscribed.push(target);
      return target;
    }) as never,
    cardAgent: ((target: { readonly input: { readonly limit: number } }) => {
      state.transcriptLimits.push(target.input.limit);
      return target;
    }) as never,
    command: {} as never,
  },
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((target: { readonly input: { readonly subagentId?: string } } | null) => {
    const subagentId = target?.input.subagentId;
    return {
      data:
        target === null
          ? null
          : subagentId === undefined
            ? state.board
            : (state.transcripts[subagentId] ?? null),
      isSuccess: target !== null,
      error: null,
    };
  }) as never,
}));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => (value: { readonly input: unknown }) => {
    state.commands.push(value.input);
    const result: ContextAgentCommandResult = {
      _tag: "CardAgentMessageSent",
      delivery: "queued",
    };
    return Promise.resolve({ _tag: "Success", value: result });
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canOperate,
}));
// The chat's renderer loads its highlighter; a message only has to reach the page.
vi.mock(import("../ChatMarkdown"), () => ({
  default: (({ text }: { readonly text: string }) => <p>{text}</p>) as never,
}));

import { render } from "../../../test/render";
import { useClosedViewStore } from "../../closedViewStore";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { CardAgentView } from "./CardAgentView";
import { ThreadCardAgentsPanel } from "./ThreadCardAgentsPanel";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const threadRef = scopeThreadRef(environmentId, threadId);

const agent = (
  id: string,
  role: ContextAgentBoardAgent["role"],
  status: ContextAgentBoardAgent["status"],
): ContextAgentBoardAgent => ({
  id,
  name: id,
  role,
  cardId: role === "card" || role === "card_verify" ? "c1" : null,
  cardTitle: role === "card" || role === "card_verify" ? "Write the parser" : null,
  status,
  startedAt: "2026-12-06T10:00:00.000Z",
  endedAt: status === "running" ? null : "2026-12-06T10:05:00.000Z",
});

function setup(driver: string, { canOperate = true, hasOlder = false } = {}) {
  state.driver = driver;
  state.subscribed = [];
  state.transcriptLimits = [];
  state.canOperate = canOperate;
  state.commands = [];
  state.board = {
    sessionId: "session",
    goalInstanceId: "goal-1",
    agents: [
      agent("verify", "card_verify", "running"),
      agent("worker", "card", "running"),
      agent("goal-check", "goal_verify", "completed"),
      agent("earlier", "card", "failed"),
    ],
  };
  state.transcripts = Object.fromEntries(
    state.board.agents.map((boardAgent) => [
      boardAgent.id,
      {
        sessionId: "session",
        agent: boardAgent,
        messages: [
          { id: `${boardAgent.id}-task`, role: "user", text: "Write the parser.", tools: [] },
          {
            id: `${boardAgent.id}-reply`,
            role: "assistant",
            text: "Reading the grammar first.",
            tools: [{ id: "read", name: "read_file", state: "done" }],
          },
        ],
        hasOlder,
      },
    ]),
  );
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
}

/** The block beside the thread's panel, which shows an opened agent as `RightPanelSurfaceContent` does. */
function ThreadWithPanel() {
  const surface = useRightPanelStore((store) =>
    selectActiveRightPanelSurface(store.byThreadKey, threadRef),
  );
  return (
    <>
      <ThreadCardAgentsPanel environmentId={environmentId} threadId={threadId} />
      {surface?.kind === "context-agent" ? (
        <section aria-label={surface.title} className="h-96">
          <CardAgentView
            key={surface.id}
            environmentId={environmentId}
            threadId={threadId}
            subagentId={surface.subagentId}
          />
        </section>
      ) : null}
    </>
  );
}

it("lists a context-agent thread's card agents, running ones apart from finished ones", async () => {
  setup("contextAgent");
  await using screen = await render(
    <ThreadCardAgentsPanel environmentId={environmentId} threadId={threadId} />,
  );

  await expect.element(screen.getByText("Card agents · 2 running")).toBeVisible();
  const running = screen.getByRole("listitem");
  // The card's own agent comes before the one checking it.
  await expect.element(running.nth(0)).toMatchTextContent(/^Write the parser/);
  await expect.element(running.nth(1)).toMatchTextContent(/^Check Write the parser/);
  expect(running.all()).toHaveLength(2);

  const finished = screen.getByRole("button", { name: /Finished card agents/ });
  await expect.element(finished).toMatchTextContent("1 failed");
  await finished.click();
  await expect.element(screen.getByText("Goal check")).toBeVisible();
  expect(screen.getByRole("listitem").all()).toHaveLength(4);
});

it("stays hidden, and does not subscribe, for a thread of another provider", async () => {
  setup("claudeAgent");
  await using screen = await render(
    <ThreadCardAgentsPanel environmentId={environmentId} threadId={threadId} />,
  );

  expect(state.subscribed).toEqual([]);
  expect(screen.container.textContent).toBe("");
});

it("opens an agent's conversation from its row and sends the agent a message", async () => {
  setup("contextAgent");
  await using screen = await render(<ThreadWithPanel />);

  await screen.getByRole("button", { name: /^Write the parser/ }).click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({ kind: "context-agent", subagentId: "worker", title: "Write the parser" });
  const view = screen.getByRole("region", { name: "Write the parser" });
  await expect.element(view.getByRole("heading", { name: "Card agent" })).toBeVisible();
  await expect.element(view.getByText("Reading the grammar first.")).toBeVisible();
  await expect.element(view.getByText("read_file")).toBeVisible();

  const send = view.getByRole("button", { name: "Send" });
  await expect.element(send).toBeDisabled();
  await userEvent.type(view.getByRole("textbox", { name: "Message to this agent" }), "Use v2.");
  await send.click();
  expect(state.commands).toEqual([
    {
      threadId,
      command: { _tag: "SendCardAgentMessage", subagentId: "worker", text: "Use v2." },
    },
  ]);
  await expect
    .element(view.getByText("Queued. The agent reads it when its current tool call returns."))
    .toBeVisible();
  await expect.element(view.getByRole("textbox")).toHaveValue("");

  // A check that has ended takes no messages.
  await screen.getByRole("button", { name: /Finished card agents/ }).click();
  await screen.getByRole("button", { name: /^Goal check/ }).click();
  const check = screen.getByRole("region", { name: "Goal check" });
  await expect
    .element(check.getByText("Checks and merges take no messages after they end."))
    .toBeVisible();
  await expect.element(check.getByRole("textbox")).toBeDisabled();
});

it("lets a read-only client read an agent's conversation and older messages, not write", async () => {
  setup("contextAgent", { canOperate: false, hasOlder: true });
  await using screen = await render(<ThreadWithPanel />);

  await screen.getByRole("button", { name: /^Write the parser/ }).click();
  const view = screen.getByRole("region", { name: "Write the parser" });
  await expect.element(view.getByText("Reading the grammar first.")).toBeVisible();
  expect(view.getByRole("textbox").all()).toHaveLength(0);
  expect(view.getByRole("button", { name: "Send" }).all()).toHaveLength(0);

  await view.getByRole("button", { name: "Show older messages" }).click();
  await vi.waitFor(() => expect(state.transcriptLimits.at(-1)).toBe(100));
});
