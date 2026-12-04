import { EnvironmentId, ProjectId, type PullRequestRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

type Answer =
  | ReadonlyArray<{ id: string; projectId: string; title: string }>
  | "pending"
  | "failed";

const { answers, opened } = vi.hoisted(() => ({
  answers: new Map<string, Answer>(),
  opened: vi.fn(),
}));

function setup(next: Record<string, Answer>) {
  answers.clear();
  for (const [environmentId, answer] of Object.entries(next)) answers.set(environmentId, answer);
  opened.mockReset();
}

function linkedThreads(environmentId: string) {
  const answer = answers.get(environmentId) ?? [];
  if (answer === "pending") return AsyncResult.initial(true);
  if (answer === "failed") return AsyncResult.failure(Cause.fail(new Error("offline")));
  return AsyncResult.success({
    threads: answer.map((thread) => ({ ...thread, archivedAt: null })),
  });
}

vi.mock(import("~/commandPaletteBus"), async (original) => ({
  ...(await original()),
  openCommandPalette: opened,
}));
vi.mock(import("~/hooks/usePullRequestLinking"), () => ({
  usePullRequestLinking: (() => ({
    mode: "multiple",
    isLinked: () => false,
    canLink: () => true,
  })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      ["desktop", { environment: { capabilities: {} } }],
      ["box", { environment: { capabilities: {} } }],
    ])) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      linkedThreads: (({ environmentId }: { environmentId: string }) =>
        Atom.make(linkedThreads(environmentId))) as never,
    },
    useLinkedThreadsAcrossEnvironments: ((targets: ReadonlyArray<{ environmentId: string }>) => {
      const results = targets.map(
        ({ environmentId }) => [environmentId, linkedThreads(environmentId)] as const,
      );
      return {
        values: results.flatMap(([environmentId, result]) =>
          result._tag === "Success" ? [[environmentId, result.value]] : [],
        ),
        error: results.some(([, result]) => result._tag === "Failure")
          ? { message: "offline" }
          : null,
      };
    }) as never,
  };
});

import { PullRequestThreadLinks } from "./PullRequestThreadLinks";

const desktop = EnvironmentId.make("desktop");
const box = EnvironmentId.make("box");
const reference: PullRequestRef = {
  projectId: ProjectId.make("desktop-project"),
  repository: "acme/web",
  number: 42,
};
const url = "https://github.com/acme/web/pull/42";
const here = { id: "desktop-thread", projectId: "desktop-project", title: "Here" };
const there = { id: "box-thread", projectId: "box-project", title: "There" };
const group = (environmentId: EnvironmentId, ...ids: string[]) => ({
  environmentId,
  threads: ids.map((id) => expect.objectContaining({ id })),
});

it.each([
  {
    name: "counts threads linked from every environment that holds the repository",
    given: { desktop: [here], box: [there] },
    badge: "Linked from 2 threads",
    opens: { query: url, linkedThreads: [group(desktop, here.id), group(box, there.id)] },
  },
  {
    name: "lists the other environment's thread while this one is still answering",
    given: { desktop: "pending", box: [there] },
    badge: "Linked from 1 thread",
    opens: { query: url, linkedThreads: [group(desktop), group(box, there.id)] },
  },
  {
    name: "falls back to ordinary search when another environment could not answer",
    given: { desktop: [], box: "failed" },
    badge: "Linked threads",
    opens: { query: url },
  },
] satisfies ReadonlyArray<{
  name: string;
  given: Record<string, Answer>;
  badge: string;
  opens: object;
}>)("$name", async ({ given, badge, opens }) => {
  setup(given);
  await using _screen = await render(
    <PullRequestThreadLinks
      display="count"
      environmentId={desktop}
      reference={reference}
      url={url}
      threadRef={null}
      repositoryEnvironments={[
        { environmentId: desktop, projectId: reference.projectId },
        { environmentId: box, projectId: ProjectId.make("box-project") },
      ]}
    />,
  );

  await userEvent.click(page.getByRole("button", { name: badge }));
  expect(opened).toHaveBeenCalledWith(opens);
});
