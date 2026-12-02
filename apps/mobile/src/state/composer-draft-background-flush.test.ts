import { AppState, type AppStateStatus } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import { installComposerDraftBackgroundFlush } from "./composer-draft-background-flush";

vi.mock("./use-composer-drafts", () => ({ flushComposerDrafts: vi.fn() }));
vi.mock("react-native", () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));

it("saves drafts as soon as the app leaves the foreground, not while it is active", async () => {
  const flush = vi.fn(async () => {});
  const dispose = installComposerDraftBackgroundFlush(flush);
  const listener = vi.mocked(AppState.addEventListener).mock.calls[0]![1] as (
    state: AppStateStatus,
  ) => void;

  listener("active");
  expect(flush).not.toHaveBeenCalled();
  listener("background");
  listener("inactive");
  expect(flush).toHaveBeenCalledTimes(2);

  dispose();
  expect(vi.mocked(AppState.addEventListener).mock.results[0]!.value.remove).toHaveBeenCalled();
});
