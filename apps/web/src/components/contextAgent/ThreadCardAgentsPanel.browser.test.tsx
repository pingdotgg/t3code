import "~/index.css";
import {
  type ContextAgentBoardAgent,
  type ContextAgentBoardUpdate,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  driver: "contextAgent",
  board: null as ContextAgentBoardUpdate,
  subscribed: [] as unknown[],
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
vi.mock(import("../../state/contextAgentBoard"), () => ({
  contextAgentBoardEnvironment: {
    board: ((target: unknown) => {
      state.subscribed.push(target);
      return target;
    }) as never,
  },
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data: atom === null ? null : state.board,
  })) as never,
}));

import { render } from "../../../test/render";
import { ThreadCardAgentsPanel } from "./ThreadCardAgentsPanel";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");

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

function setup(driver: string) {
  state.driver = driver;
  state.subscribed = [];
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
