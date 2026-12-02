import { EnvironmentId, DEFAULT_UNATTENDED_WORK_PROFILE } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { EMPTY_BOT_DRAFT } from "./botPage.logic";
import { BotUnattendedProfileSection } from "./BotUnattendedProfileSection";

const environmentId = EnvironmentId.make("laptop");

const state = vi.hoisted(() => ({
  featureEnabled: true,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentSettings: ((_id: unknown, selector?: (settings: unknown) => unknown) =>
      selector === undefined
        ? { botUnattendedProfileEnabled: state.featureEnabled }
        : selector({ botUnattendedProfileEnabled: state.featureEnabled })) as never,
  };
});

describe("BotUnattendedProfileSection", () => {
  it("renders the enable toggle with nothing expanded while disabled", async () => {
    state.featureEnabled = true;
    await using screen = await render(
      <BotUnattendedProfileSection
        environmentId={environmentId}
        draft={EMPTY_BOT_DRAFT}
        setDraft={() => {}}
      />,
    );
    await expect.element(screen.getByText("Enable unattended work guardrails")).toBeVisible();
    expect(screen.getByText("Integration access").query()).toBeNull();
  });

  it("reveals read-only defaults, budget inputs, and the honest notice when enabled", async () => {
    state.featureEnabled = true;
    const draft = {
      ...EMPTY_BOT_DRAFT,
      unattendedProfile: { ...DEFAULT_UNATTENDED_WORK_PROFILE, enabled: true },
    };
    await using screen = await render(
      <BotUnattendedProfileSection
        environmentId={environmentId}
        draft={draft}
        setDraft={() => {}}
      />,
    );
    await expect.element(screen.getByText("Integration access")).toBeVisible();
    await expect.element(screen.getByText("Read-only (default)")).toBeVisible();
    await expect.element(screen.getByText("Max runs per 24h")).toBeVisible();
    await expect.element(screen.getByText("Max duration (minutes)")).toBeVisible();
    await expect.element(screen.getByText("Max concurrent runs")).toBeVisible();
    await expect.element(screen.getByText(/do not have a dollar cap/)).toBeVisible();
    await expect
      .element(screen.getByText(/Run count, duration, and concurrency limits are enforced/))
      .toBeVisible();
  });

  it("warns when the approval mode is Full access", async () => {
    state.featureEnabled = true;
    const draft = {
      ...EMPTY_BOT_DRAFT,
      approvalMode: "full" as const,
      unattendedProfile: { ...DEFAULT_UNATTENDED_WORK_PROFILE, enabled: true },
    };
    await using screen = await render(
      <BotUnattendedProfileSection
        environmentId={environmentId}
        draft={draft}
        setDraft={() => {}}
      />,
    );
    await expect.element(screen.getByText(/cannot be used with Full access/)).toBeVisible();
  });

  it("writes profile updates through the draft", async () => {
    state.featureEnabled = true;
    let current = { ...EMPTY_BOT_DRAFT };
    const setDraft = (update: (draft: typeof current) => typeof current) => {
      current = update(current);
    };
    await using screen = await render(
      <BotUnattendedProfileSection
        environmentId={environmentId}
        draft={current}
        setDraft={setDraft}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Enable unattended work guardrails" });
    await userEvent.click(toggle);
    expect(current.unattendedProfile?.enabled).toBe(true);
    expect(current.unattendedProfile?.integrationAccess).toBe("read_only");
  });

  it("renders nothing when the lab is off", async () => {
    state.featureEnabled = false;
    await using screen = await render(
      <BotUnattendedProfileSection
        environmentId={environmentId}
        draft={EMPTY_BOT_DRAFT}
        setDraft={() => {}}
      />,
    );
    expect(screen.getByTestId("unattended-profile-section").query()).toBeNull();
  });
});
