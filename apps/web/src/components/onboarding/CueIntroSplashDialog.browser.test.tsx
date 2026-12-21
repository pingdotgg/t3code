import "~/index.css";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { CueIntroSplashHost } from "./CueIntroSplashDialog";
import {
  CUE_INTRO_SPLASH_STORAGE_KEY,
  openCueIntroSplash,
  useCueIntroSplashStore,
} from "./cueIntroSplashStore";

function resetSplashState(): Disposable {
  window.localStorage.removeItem(CUE_INTRO_SPLASH_STORAGE_KEY);
  useCueIntroSplashStore.setState({ open: false, autoOpened: false });
  return {
    [Symbol.dispose]() {
      window.localStorage.removeItem(CUE_INTRO_SPLASH_STORAGE_KEY);
      useCueIntroSplashStore.setState({ open: false, autoOpened: false });
    },
  };
}

describe("CueIntroSplashHost", () => {
  it("walks through all 3 onboarding steps, persists dismissal, and reopens at step 1", async () => {
    using _reset = resetSplashState();
    await page.viewport(1280, 900);
    await using first = await render(<CueIntroSplashHost onOpenBots={() => {}} />);

    // Step 1: Welcome + unofficial fork disclaimer
    await expect.element(page.getByText("Welcome to Cue")).toBeVisible();
    await expect.element(page.getByText("Step 1 of 3")).toBeVisible();
    await expect.element(page.getByText("Unofficial open-source fork:")).toBeVisible();

    await page.getByRole("button", { name: "Next" }).click();

    // Step 2: Tasks, connecting bots + third-party disclaimer, Deploy
    await expect.element(page.getByText("Tasks, Bots, and Deploy")).toBeVisible();
    await expect.element(page.getByText("Step 2 of 3")).toBeVisible();
    await expect.element(page.getByText("Connect your bots (optional)")).toBeVisible();
    await expect.element(page.getByText("Third-party disclaimer:")).toBeVisible();

    await page.getByRole("button", { name: "Next" }).click();

    // Step 3: Permissions, beta as-is, and third-party data disclaimers
    await expect.element(page.getByText("Before you start")).toBeVisible();
    await expect.element(page.getByText("Step 3 of 3")).toBeVisible();
    await expect.element(page.getByText("You control agent permissions")).toBeVisible();
    await expect.element(page.getByText("Beta software, provided as-is")).toBeVisible();

    // Verify Back navigation works
    await page.getByRole("button", { name: "Back" }).click();
    await expect.element(page.getByText("Step 2 of 3")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();

    const finishButton = page.getByRole("button", { name: "Get started with Cue" });
    await expect.element(finishButton).toBeVisible();
    await finishButton.click();
    await expect.element(page.getByText("Before you start")).not.toBeInTheDocument();
    expect(window.localStorage.getItem(CUE_INTRO_SPLASH_STORAGE_KEY)).not.toBeNull();
    await first.unmount();

    // Simulate a subsequent launch after dismissal.
    useCueIntroSplashStore.setState({ open: false, autoOpened: false });
    await using second = await render(<CueIntroSplashHost onOpenBots={() => {}} />);
    await expect.element(page.getByText("Welcome to Cue")).not.toBeInTheDocument();

    // Reopening from Settings or Command Palette starts cleanly at Step 1.
    openCueIntroSplash();
    await expect.element(page.getByText("Welcome to Cue")).toBeVisible();
    await expect.element(page.getByText("Step 1 of 3")).toBeVisible();
    void second;
  });
});
