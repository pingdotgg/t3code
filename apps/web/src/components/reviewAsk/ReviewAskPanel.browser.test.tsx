import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  SlackChannelId,
  SlackTs,
  SlackUserId,
  ThreadId,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";

const state = vi.hoisted(() => ({ links: [] as ReadonlyArray<unknown> }));

vi.mock(import("~/rpc/reviewAsk"), { spy: true });
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (() => settingsAtom) as never,
    },
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => ({ pullRequests: state.links })) as never,
  useQuietThreadProjection: (() => null) as never,
}));

import * as rpc from "~/rpc/reviewAsk";
import { act, render } from "../../../test/render";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { ReviewAskMenuItem, useReviewAskPaletteItem } from "./ReviewAskMenuItem";
import { ReviewAskPanel } from "./ReviewAskPanel";
import { useReviewAskBanner, type ReviewAskRecord } from "./useReviewAskBanner";

const settingsAtom = Atom.make({ ...DEFAULT_SERVER_SETTINGS, reviewAskEnabled: true });

const threadRef = {
  environmentId: EnvironmentId.make("review-ask"),
  threadId: ThreadId.make("thread-1"),
};
const prUrl = "https://gitlab.example/team/project/-/merge_requests/42";
const now = "2026-12-01T09:00:00.000Z";

const snapshot: ThreadPullRequestSnapshot = {
  state: "open",
  title: "Fix review state",
  headBranch: "fix-review-state",
  baseBranch: "main",
  isDraft: true,
  updatedAt: null,
  syncedAt: now,
  checksState: "passing",
};
const link: ThreadPullRequestLink = {
  host: "gitlab.example",
  repository: "team/project",
  number: 42,
  url: prUrl,
  source: "manual",
  linkedAt: now,
  snapshot,
  stack: null,
};

const zhiqiu = {
  name: "Zhiqiu Thomsen",
  gitlabUsername: "zthomsen",
  reasons: ["Code owner of remoteconfig/"],
  slackUserId: SlackUserId.make("U0ZT"),
};
const ibrahim = {
  name: "Ibrahim Kaya",
  gitlabUsername: "ikaya",
  reasons: ["Reviewed 6 of your MRs this month"],
  slackUserId: SlackUserId.make("U0IK"),
};
const reviewdesk = { source: "reviewdesk", people: [zhiqiu, ibrahim] } as const;

const emptyRecord: ReviewAskRecord = {
  threadId: threadRef.threadId,
  prUrl,
  dismissed: false,
  ask: null,
};
const askedBefore = {
  reviewer: { slackUserId: SlackUserId.make("U0AF"), name: "Ada Fielding", gitlabUsername: "ada" },
  where: {
    kind: "thread",
    channelId: SlackChannelId.make("C0MOBILE"),
    threadTs: SlackTs.make("1700000000.123456"),
  },
  channelId: SlackChannelId.make("C0MOBILE"),
  state: "waiting",
  message: "Could you review this?",
  askedHeadSha: null,
  askedAt: now,
} as const;

type Suggestions = { source: "reviewdesk" | "gitlab" | "none"; people: ReadonlyArray<unknown> };
type FakeFailure = { readonly _tag: string; readonly message: string; readonly reason?: string };
type Outcome = Effect.Effect<ReviewAskRecord, FakeFailure>;

const reviewAskError = (
  reason: string,
  message = "",
  slackError?: { reason: string; message: string },
): FakeFailure => ({
  _tag: "ReviewAskError",
  reason,
  message,
  ...(slackError ? { slackError } : {}),
});

function setup({
  enabled = true,
  record = emptyRecord as ReviewAskRecord | null,
  suggestions = reviewdesk as Suggestions | "loading" | "failed",
  links = [link] as ReadonlyArray<ThreadPullRequestLink>,
} = {}) {
  const stack = new DisposableStack();
  // Without fake timers this mocks only Date, so "asked just now" reads a fixed clock and debounces stay real.
  vi.setSystemTime(new Date(now));
  stack.defer(() => vi.useRealTimers());
  state.links = links;
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  registry.set(settingsAtom, { ...DEFAULT_SERVER_SETTINGS, reviewAskEnabled: enabled });

  const recordAtom = Atom.make<AsyncResult.AsyncResult<ReadonlyMap<string, ReviewAskRecord>>>(
    record === null
      ? AsyncResult.initial(true)
      : AsyncResult.success(new Map([[record.prUrl, record]])),
  );
  stack.use(vi.spyOn(rpc, "reviewAskAtomFamily").mockReturnValue(recordAtom as never));

  const initialSuggestions: AsyncResult.AsyncResult<Suggestions, FakeFailure> =
    suggestions === "loading"
      ? AsyncResult.initial(true)
      : suggestions === "failed"
        ? AsyncResult.failure(Cause.fail(reviewAskError("slack", "reviewdesk exited")))
        : AsyncResult.success(suggestions);
  const suggestState = Atom.make(initialSuggestions);
  const evaluations = { suggest: 0 };
  const suggestAtom = Atom.make((get) => {
    evaluations.suggest += 1;
    return get(suggestState);
  });
  stack.use(vi.spyOn(rpc.reviewAskQueries, "suggest").mockReturnValue(suggestAtom as never));

  const searches = new Map<string, Atom.Writable<AsyncResult.AsyncResult<unknown, FakeFailure>>>();
  const searchAtom = (query: string) => {
    let atom = searches.get(query);
    if (atom === undefined) {
      atom = Atom.make<AsyncResult.AsyncResult<unknown, FakeFailure>>(
        AsyncResult.initial(true),
      ).pipe(Atom.keepAlive);
      searches.set(query, atom);
    }
    return atom;
  };
  stack.use(
    vi
      .spyOn(rpc.reviewAskQueries, "searchPeople")
      .mockImplementation(((target: { input: { query: string } }) =>
        searchAtom(target.input.query)) as never),
  );

  const sends: Array<PromiseWithResolvers<Outcome>> = [];
  const send = stack.use(
    vi.spyOn(rpc.reviewAskCommands.send, "run").mockImplementation((() => {
      const call = Promise.withResolvers<Outcome>();
      sends.push(call);
      return Effect.flatten(Effect.promise(() => call.promise));
    }) as never),
  );
  const quiet = (command: { run: unknown }) =>
    stack.use(vi.spyOn(command as { run: () => unknown }, "run").mockReturnValue(Effect.void));
  const dismiss = quiet(rpc.reviewAskCommands.dismiss);
  const undismiss = quiet(rpc.reviewAskCommands.undismiss);
  const stop = quiet(rpc.reviewAskCommands.stop);

  return {
    registry,
    evaluations,
    send,
    dismiss,
    undismiss,
    stop,
    publish: (next: ReviewAskRecord) =>
      act(() =>
        registry.update(recordAtom, (current) =>
          AsyncResult.success(
            new Map(AsyncResult.getOrElse(current, () => undefined)).set(next.prUrl, next),
          ),
        ),
      ),
    resolveSuggestions: (next: Suggestions) =>
      act(() => registry.set(suggestState, AsyncResult.success(next))),
    answerSearch: (query: string, result: AsyncResult.AsyncResult<unknown, FakeFailure>) =>
      registry.set(searchAtom(query), result),
    settleSend: (index: number, outcome: Outcome) =>
      act(async () => {
        sends[index]!.resolve(outcome);
      }),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

function Harness({ links }: { links: ReadonlyArray<ThreadPullRequestLink> }) {
  const banner = useReviewAskBanner(threadRef, links);
  const paletteItem = useReviewAskPaletteItem({
    environmentId: threadRef.environmentId,
    id: threadRef.threadId,
    pullRequests: links,
  });
  return (
    <>
      <ComposerBannerStack items={banner ? [banner] : []} />
      <ReviewAskPanel threadRef={threadRef} threadPullRequests={links} />
      <div data-testid="pr-row">
        <ReviewAskMenuItem composerTarget={threadRef} reference={links[0]} />
      </div>
      {paletteItem ? (
        <button type="button" onClick={() => void paletteItem.run()}>
          Palette: {paletteItem.title}
        </button>
      ) : null}
    </>
  );
}

async function renderHarness(env: ReturnType<typeof setup>, links = [link]) {
  return render(
    <RegistryContext.Provider value={env.registry}>
      <Harness links={links} />
    </RegistryContext.Provider>,
  );
}

type HarnessScreen = Awaited<ReturnType<typeof renderHarness>>;

const panel = (screen: HarnessScreen) => screen.getByRole("region", { name: "Ask for review" });
const sendButton = (screen: HarnessScreen) =>
  screen.getByRole("button", { name: "Send", exact: true });
const draftButton = (screen: HarnessScreen) =>
  screen.getByRole("button", { name: "Save as draft" });
const messageField = (screen: HarnessScreen) => screen.getByRole("textbox", { name: "Message" });
const toTrigger = (screen: HarnessScreen) => screen.getByLabelText(/^To\b/);
const searchField = () => page.getByPlaceholder("Search people in Slack");

async function openPanel(screen: HarnessScreen) {
  await screen.getByRole("button", { name: "Ask for review…" }).click();
  await expect.element(panel(screen)).toBeVisible();
}

const sentInput = (env: ReturnType<typeof setup>, call = 0) =>
  (env.send.mock.calls[call] as unknown as [unknown, { input: Record<string, unknown> }])[1].input;

it("sends once with ⌘↵ from the message field, and Enter alone sends nothing", async () => {
  using env = setup();
  await using screen = await renderHarness(env);
  await openPanel(screen);

  await messageField(screen).click();
  await userEvent.keyboard("{Enter}");
  expect(env.send).not.toHaveBeenCalled();

  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  expect(env.send).toHaveBeenCalledTimes(1);
  expect(sentInput(env)).toMatchObject({
    threadId: threadRef.threadId,
    prUrl,
    mode: "send",
    reviewer: { slackUserId: "U0ZT", name: "Zhiqiu Thomsen", gitlabUsername: "zthomsen" },
    where: { kind: "dm" },
    markReadyFirst: true,
  });
});

it("returns to the offered bar on Escape without sending, and Escape in the To menu only closes it", async () => {
  using env = setup();
  await using screen = await renderHarness(env);
  await openPanel(screen);

  await toTrigger(screen).click();
  await expect.element(searchField()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(searchField()).not.toBeInTheDocument();
  await expect.element(panel(screen)).toBeVisible();

  await messageField(screen).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(panel(screen)).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Ask for review…" })).toHaveFocus();
  expect(env.send).not.toHaveBeenCalled();
});

it.each([
  ["reviewdesk", "Suggested by reviewdesk"],
  ["gitlab", "From GitLab approval rules"],
] as const)(
  "shows the To select loading with sending off, then the %s people under their label",
  async (source, label) => {
    using env = setup({ suggestions: "loading" });
    await using screen = await renderHarness(env);
    await openPanel(screen);

    await expect.element(toTrigger(screen)).toMatchTextContent(/Finding reviewers…/);
    await expect.element(sendButton(screen)).toBeDisabled();
    await expect.element(draftButton(screen)).toBeDisabled();

    await env.resolveSuggestions({ source, people: [zhiqiu, ibrahim] });
    await expect.element(toTrigger(screen)).toMatchTextContent(/Zhiqiu Thomsen/);
    await expect.element(sendButton(screen)).toBeEnabled();
    await toTrigger(screen).click();
    await expect.element(page.getByText(label, { exact: true })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Ibrahim Kaya/ })).toBeVisible();
  },
);

it.each([
  ["no source", { source: "none", people: [] }],
  ["no people", { source: "reviewdesk", people: [] }],
] as const)(
  "opens the To select on Slack search with no error when suggestions have %s",
  async (_label, suggestions) => {
    using env = setup({ suggestions });
    await using screen = await renderHarness(env);
    await openPanel(screen);

    await expect.element(searchField()).toBeVisible();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await expect.element(sendButton(screen)).toBeDisabled();
  },
);

it("says no one in Slack matches and keeps the query editable", async () => {
  using env = setup({ suggestions: { source: "none", people: [] } });
  env.answerSearch("Nobody", AsyncResult.success([]));
  await using screen = await renderHarness(env);
  await openPanel(screen);

  await searchField().fill("Nobody");
  await expect.element(page.getByText("No one in Slack matches")).toBeVisible();
  await userEvent.type(searchField(), " here");
  await expect.element(searchField()).toHaveValue("Nobody here");
});

it("keeps Slack search open after the suggest call fails, says so in the menu and retries", async () => {
  using env = setup({ suggestions: "failed" });
  env.answerSearch(
    "Ada",
    AsyncResult.success([{ slackUserId: SlackUserId.make("U0AF"), name: "Ada Fielding" }]),
  );
  await using screen = await renderHarness(env);
  await openPanel(screen);
  await toTrigger(screen).click();

  await expect.element(page.getByText(/Couldn.t load suggestions/)).toBeVisible();
  const before = env.evaluations.suggest;
  await page.getByRole("button", { name: "Retry" }).click();
  expect(env.evaluations.suggest).toBeGreaterThan(before);

  await searchField().fill("Ada");
  await page.getByRole("option", { name: /Ada Fielding/ }).click();
  await expect.element(toTrigger(screen)).toMatchTextContent(/Ada Fielding/);
});

it("shows the Slack sign-in hint when search is unauthenticated and keeps Send off", async () => {
  using env = setup();
  env.answerSearch(
    "Ada",
    AsyncResult.failure(
      Cause.fail(
        reviewAskError("slack", "not signed in", {
          reason: "unauthenticated",
          message: "not signed in",
        }),
      ),
    ),
  );
  await using screen = await renderHarness(env);
  await openPanel(screen);
  await expect.element(sendButton(screen)).toBeEnabled();

  await toTrigger(screen).click();
  await searchField().fill("Ada");
  await expect.element(page.getByText(/auth login/)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(sendButton(screen)).toBeDisabled();
});

it("keeps Send and Save as draft off until a reviewer with a Slack id is chosen", async () => {
  const unmapped = { ...zhiqiu, slackUserId: null };
  using env = setup({ suggestions: { source: "gitlab", people: [unmapped] } });
  env.answerSearch(
    "Zhiqiu Thomsen",
    AsyncResult.success([{ slackUserId: SlackUserId.make("U0ZQ"), name: "Zhiqiu T." }]),
  );
  await using screen = await renderHarness(env);
  await openPanel(screen);

  await expect.element(toTrigger(screen)).toMatchTextContent(/Choose a reviewer/);
  await expect.element(sendButton(screen)).toBeDisabled();
  await expect.element(draftButton(screen)).toBeDisabled();

  await toTrigger(screen).click();
  await page.getByRole("option", { name: /Pick in Slack/ }).click();
  await expect.element(searchField()).toHaveValue("Zhiqiu Thomsen");
  await page.getByRole("option", { name: /Zhiqiu T\./ }).click();
  await expect.element(sendButton(screen)).toBeEnabled();

  await sendButton(screen).click();
  expect(sentInput(env).reviewer).toStrictEqual({
    slackUserId: "U0ZQ",
    name: "Zhiqiu T.",
    gitlabUsername: "zthomsen",
  });
});

it.each([
  ["waiting", "Send", /^Waiting on Zhiqiu Thomsen, asked just now$/],
  ["draft-saved", "Save as draft", /^Draft saved in Slack for Zhiqiu, not sent yet$/],
] as const)(
  "disables the actions while sending, then settles in %s",
  async (askState, button, barTitle) => {
    using env = setup();
    await using screen = await renderHarness(env);
    await openPanel(screen);

    await screen.getByRole("button", { name: button, exact: true }).click();
    await expect.element(sendButton(screen)).toBeDisabled();
    await expect.element(draftButton(screen)).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(sentInput(env).mode).toBe(askState === "waiting" ? "send" : "draft");

    const ask = {
      reviewer: { slackUserId: zhiqiu.slackUserId, name: zhiqiu.name, gitlabUsername: "zthomsen" },
      where: { kind: "dm" },
      channelId: SlackChannelId.make("D0ZT"),
      state: askState,
      message: "m",
      askedHeadSha: null,
      askedAt: now,
    } as const;
    await env.settleSend(0, Effect.succeed({ ...emptyRecord, ask }));
    await expect.element(panel(screen)).not.toBeInTheDocument();
    await expect.element(screen.getByText(barTitle)).toBeVisible();
    await expect.element(screen.getByText(/^Watching !42 for approval$/)).toBeVisible();
  },
);

it("offers Send instead and Open in Slack when the conversation already holds a draft", async () => {
  using env = setup();
  await using screen = await renderHarness(env);
  await openPanel(screen);

  await draftButton(screen).click();
  await env.settleSend(0, Effect.fail(reviewAskError("draft-exists", "draft exists")));
  await expect
    .element(screen.getByText(/Your messages with Zhiqiu already hold a draft/))
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open in Slack" }))
    .toHaveAttribute("href", "https://slack.com/app_redirect?channel=U0ZT");

  await screen.getByRole("button", { name: "Send instead" }).click();
  expect(env.send).toHaveBeenCalledTimes(2);
  expect(sentInput(env, 1).mode).toBe("send");
});

it.each([
  ["ready-failed", reviewAskError("ready-failed", "glab refused"), /Couldn.t mark !42 ready/],
  [
    "slack",
    reviewAskError("slack", "channel_not_found", { reason: "failed", message: "x" }),
    /Slack refused the message: channel_not_found/,
  ],
] as const)(
  "keeps the panel and the typed message after a %s failure and says why",
  async (_reason, error, text) => {
    using env = setup();
    await using screen = await renderHarness(env);
    await openPanel(screen);

    await messageField(screen).fill("Please look at !42 today");
    await sendButton(screen).click();
    await env.settleSend(0, Effect.fail(error));
    await expect.element(screen.getByRole("alert")).toMatchTextContent(text);
    await expect.element(panel(screen)).toBeVisible();
    await expect.element(messageField(screen)).toHaveValue("Please look at !42 today");
  },
);

it.each([
  [
    "a Slack unavailable error",
    Effect.fail(reviewAskError("slack", "timed out", { reason: "unavailable", message: "x" })),
  ],
  [
    "a dropped connection",
    Effect.fail({ _tag: "EnvironmentRpcUnavailableError", message: "socket closed" }),
  ],
  ["an interrupted call", Effect.interrupt],
] as const)(
  "says Slack did not confirm the send after %s, keeps the message and never retries",
  async (_label, outcome) => {
    using env = setup();
    await using screen = await renderHarness(env);
    await openPanel(screen);

    await messageField(screen).fill("Please look at !42 today");
    await sendButton(screen).click();
    await env.settleSend(0, outcome as Outcome);
    await expect
      .element(screen.getByRole("alert"))
      .toMatchTextContent(/Slack didn.t confirm the send\. Check Slack before you send again/);
    await expect.element(messageField(screen)).toHaveValue("Please look at !42 today");
    expect(env.send).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["the PR row", "Ask for review"],
  ["the command palette", "Palette: Ask for review"],
] as const)(
  "offers Ask for review from %s after a dismiss, which undismisses and opens the panel",
  async (_entry, entryName) => {
    using env = setup();
    await using screen = await renderHarness(env);

    await screen
      .getByRole("button", { name: "Not now. Ask for review stays on the MR chip." })
      .click();
    expect(env.dismiss).toHaveBeenCalledWith(expect.anything(), {
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, prUrl },
    });
    await env.publish({ ...emptyRecord, dismissed: true });
    await expect
      .element(screen.getByRole("button", { name: "Ask for review…" }))
      .not.toBeInTheDocument();

    await screen.getByRole("button", { name: entryName, exact: true }).click();
    expect(env.undismiss).toHaveBeenCalledWith(expect.anything(), {
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, prUrl },
    });
    await expect.element(panel(screen)).toBeVisible();
  },
);

it("clears the ask on Stop watching and leaves Ask for review on both entry points, prefilled", async () => {
  using env = setup({ record: { ...emptyRecord, ask: askedBefore } });
  await using screen = await renderHarness(env);

  await expect.element(screen.getByText(/^Waiting on Ada Fielding, asked/)).toBeVisible();
  await screen.getByRole("button", { name: "Stop watching" }).click();
  expect(env.stop).toHaveBeenCalledWith(expect.anything(), {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, prUrl },
  });
  await env.publish(emptyRecord);

  await expect
    .element(screen.getByTestId("pr-row").getByRole("button", { name: "Ask for review" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Palette: Ask for review" }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Palette: Ask for review" }).click();
  await expect.element(toTrigger(screen)).toMatchTextContent(/Ada Fielding/);
  await expect.element(screen.getByLabelText(/^Where\b/)).toMatchTextContent(/Slack thread/);
});

const otherUrl = "https://gitlab.example/team/project/-/merge_requests/43";
const otherLink: ThreadPullRequestLink = { ...link, number: 43, url: otherUrl };

async function showLink(
  env: ReturnType<typeof setup>,
  screen: HarnessScreen,
  next: ThreadPullRequestLink,
) {
  state.links = [next];
  await screen.rerender(
    <RegistryContext.Provider value={env.registry}>
      <Harness links={[next]} />
    </RegistryContext.Provider>,
  );
}

it("reuses a stopped ask's reviewer and Slack thread only for its own merge request", async () => {
  using env = setup({ record: { ...emptyRecord, ask: askedBefore } });
  await using screen = await renderHarness(env);
  await screen.getByRole("button", { name: "Stop watching" }).click();
  await env.publish(emptyRecord);

  await showLink(env, screen, otherLink);
  await openPanel(screen);
  await expect.element(toTrigger(screen)).toMatchTextContent(/Zhiqiu Thomsen/);
  await expect.element(screen.getByLabelText(/^Where\b/)).toMatchTextContent(/Direct message/);
  await sendButton(screen).click();
  expect(sentInput(env)).toMatchObject({
    prUrl: otherUrl,
    reviewer: { slackUserId: "U0ZT" },
    where: { kind: "dm" },
  });

  await showLink(env, screen, link);
  await screen.getByRole("button", { name: "Palette: Ask for review" }).click();
  await expect.element(toTrigger(screen)).toMatchTextContent(/Ada Fielding/);
  await expect.element(screen.getByLabelText(/^Where\b/)).toMatchTextContent(/Slack thread/);
});

it("keeps an open editor with its own merge request", async () => {
  using env = setup();
  await using screen = await renderHarness(env);
  await openPanel(screen);

  await showLink(env, screen, otherLink);
  await expect.element(screen.getByText(/^!43 passed its pipeline$/)).toBeVisible();
  await expect.element(panel(screen)).not.toBeInTheDocument();
});

it("shows another client's Stop watching after this client's send, also after a reconnect", async () => {
  using env = setup();
  await using screen = await renderHarness(env);
  await openPanel(screen);
  await sendButton(screen).click();
  const sent: ReviewAskRecord = { ...emptyRecord, ask: askedBefore };
  await env.settleSend(0, Effect.succeed(sent));
  const waiting = screen.getByText(/^Waiting on Ada Fielding, asked/);
  await expect.element(waiting).toBeVisible();

  await env.publish({ ...sent });
  await env.publish({ ...emptyRecord });
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.element(screen.getByText(/^!42 passed its pipeline$/)).toBeVisible();

  await env.publish({ ...emptyRecord });
  await expect.element(waiting).not.toBeInTheDocument();
});

it("renders no bar, panel, row item or palette entry while review asks are off", async () => {
  using env = setup({ enabled: false, record: { ...emptyRecord, ask: askedBefore } });
  await using screen = await renderHarness(env);
  await expect.element(screen.getByText(/Waiting on/)).not.toBeInTheDocument();
  expect(screen.container.textContent).toBe("");
});
