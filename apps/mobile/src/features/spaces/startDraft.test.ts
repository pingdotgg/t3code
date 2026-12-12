import type { SpacePageSummary, SpaceSummary } from "@t2code/contracts/spaces";
import { expect, it, vi } from "vite-plus/test";
import { startDraft, type DraftAskOutcome } from "./startDraft";

const space = { id: "space" } as SpaceSummary;
const page = { id: "page", spaceId: "space", title: "Plan" } as SpacePageSummary;

const owner = (create: () => Promise<void>) => ({
  createRootPage: vi.fn(create),
  getSnapshot: () => ({ libraryResult: { operation: "createPage", page } }) as never,
});

it("creates the page, asks about it and reports it started", async () => {
  const fake = owner(() => Promise.resolve());
  const ask = vi.fn((): Promise<DraftAskOutcome> => Promise.resolve({ status: "sent" }));
  const outcome = await startDraft({ owner: fake, space, title: "Plan", created: null, ask });
  expect(outcome).toEqual({ status: "started", page });
  expect(fake.createRootPage).toHaveBeenCalledWith(space, "Plan", []);
  expect(ask).toHaveBeenCalledWith(page);
});

it("keeps the page when the ask fails and does not create it again on retry", async () => {
  const fake = owner(() => Promise.resolve());
  const failing = await startDraft({
    owner: fake,
    space,
    title: "Plan",
    created: null,
    ask: () => Promise.resolve({ status: "failed", message: "No model" }),
  });
  expect(failing).toEqual({ status: "failed", page, message: "No model" });
  const retry = await startDraft({
    owner: fake,
    space,
    title: "Plan",
    created: page,
    ask: () => Promise.resolve({ status: "sent" }),
  });
  expect(retry).toEqual({ status: "started", page });
  expect(fake.createRootPage).toHaveBeenCalledTimes(1);
});

it("does not ask when the page could not be created", async () => {
  const fake = owner(() => Promise.reject(new Error("Wait for the current root window")));
  const ask = vi.fn((): Promise<DraftAskOutcome> => Promise.resolve({ status: "sent" }));
  const outcome = await startDraft({ owner: fake, space, title: "Plan", created: null, ask });
  expect(outcome).toEqual({
    status: "failed",
    page: null,
    message: "Wait for the current root window",
  });
  expect(ask).not.toHaveBeenCalled();
});

it("keeps the page when the ask is interrupted and does not create it again on retry", async () => {
  const fake = owner(() => Promise.resolve());
  const interrupted = await startDraft({
    owner: fake,
    space,
    title: "Plan",
    created: null,
    ask: () => Promise.resolve({ status: "interrupted" }),
  });
  expect(interrupted).toEqual({ status: "interrupted", page });
  const retry = await startDraft({
    owner: fake,
    space,
    title: "Plan",
    created: interrupted.page,
    ask: () => Promise.resolve({ status: "sent" }),
  });
  expect(retry).toEqual({ status: "started", page });
  expect(fake.createRootPage).toHaveBeenCalledTimes(1);
});
