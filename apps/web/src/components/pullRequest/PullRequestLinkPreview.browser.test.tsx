import "~/index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const known = vi.hoisted(
  () =>
    ({
      provider: "github",
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      title: "Known title",
      url: "https://github.com/owner/repo/pull/1",
      state: "open",
      headBranch: "feature",
      baseBranch: "main",
      updatedAt: "2026-09-01T00:00:00Z",
    }) as PullRequestSummary,
);
const state = vi.hoisted(() => ({
  restoredPreview: null as unknown,
  activity: null as unknown,
  mergeQueueRead: null as unknown,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  // The host has not answered the preview read yet.
  useEnvironmentQuery: ((atom: unknown) => ({
    data:
      atom === null
        ? null
        : typeof atom === "object" && "activity" in atom
          ? state.activity
          : typeof atom === "object" && "mergeQueueRead" in atom
            ? state.mergeQueueRead
            : state.restoredPreview,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: atom !== null,
    isSuccess: false,
    refresh: () => undefined,
  })) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSharedPullRequestSummary: (() => known) as never,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      activity: ((target: unknown) => ({ activity: target })) as never,
      previewMergeQueue: ((target: unknown) => ({ mergeQueueRead: target })) as never,
    },
  };
});

import { render } from "../../../test/render";
import { PullRequestLinkPreview } from "./PullRequestLinkPreview";

function setup(next: Partial<typeof state> = {}) {
  Object.assign(state, { restoredPreview: null, activity: null, mergeQueueRead: null }, next);
}

function renderPreview(locale?: string) {
  return render(
    <PullRequestLinkPreview
      link={<a href={known.url}>#1</a>}
      originalUrl={known.url}
      target={{
        environmentId: EnvironmentId.make("environment"),
        input: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 },
      }}
    />,
    locale === undefined ? {} : { locale },
  );
}

it("keeps a refreshing preview's state and title over an older known summary", async () => {
  setup({
    restoredPreview: {
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      title: "Renamed title",
      url: known.url,
      author: { login: "octocat" },
      state: "closed",
      isDraft: false,
      createdAt: "2026-08-01T00:00:00Z",
    },
  });
  await using screen = await renderPreview();

  await userEvent.hover(screen.getByRole("link"));

  await expect.element(page.getByText("Renamed title")).toBeVisible();
  await expect.element(page.getByText("Closed", { exact: true })).toBeVisible();
  expect(page.getByText("Known title").query()).toBeNull();
});

it("says a pull request waiting in the merge queue is queued", async () => {
  setup({
    restoredPreview: {
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      title: "Waiting title",
      url: known.url,
      author: { login: "octocat" },
      state: "open",
      isDraft: false,
      createdAt: "2026-08-01T00:00:00Z",
      mergeQueue: { state: "awaiting-checks", position: 1 },
    },
  });
  await using screen = await renderPreview();

  await userEvent.hover(screen.getByRole("link"));

  await expect.element(page.getByText("Waiting title")).toBeVisible();
  await expect.element(page.getByText(/^Queued/)).toBeVisible();
  expect(page.getByText("Open", { exact: true }).query()).toBeNull();
});

it("says a pull request previewed from a list is queued once the host has answered", async () => {
  const listed = {
    projectId: "project",
    repository: "owner/repo",
    number: 1,
    title: "Listed title",
    url: known.url,
    author: { login: "octocat" },
    state: "open",
    isDraft: false,
    createdAt: "2026-08-01T00:00:00Z",
  };
  setup({
    restoredPreview: listed,
    mergeQueueRead: { ...listed, mergeQueue: { state: "queued", position: 2 } },
  });
  await using screen = await renderPreview();

  await userEvent.hover(screen.getByRole("link"));

  await expect.element(page.getByText("Queued", { exact: true })).toBeVisible();
});

it.each(["de", "fr"])(
  "keeps the repository readable beside the queue status in %s",
  async (locale) => {
    setup({
      restoredPreview: {
        projectId: "project",
        repository: "acme/web",
        number: 70242,
        title: "Waiting title",
        url: known.url,
        author: { login: "octocat" },
        state: "open",
        isDraft: false,
        createdAt: "2026-08-01T00:00:00Z",
        mergeQueue: { state: "awaiting-checks", position: 1 },
      },
    });
    await using screen = await renderPreview(locale);

    await userEvent.hover(screen.getByRole("link"));

    const repository = page.getByText("acme/web");
    await expect.element(repository).toBeVisible();
    const { clientWidth, scrollWidth } = repository.element();
    expect(clientWidth).toBeGreaterThanOrEqual(scrollWidth);
  },
);
