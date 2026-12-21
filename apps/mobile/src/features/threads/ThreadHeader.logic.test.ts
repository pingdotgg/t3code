import { describe, expect, it } from "vite-plus/test";
import { ThreadId, type BotIconId } from "@t3tools/contracts";
import { resolveThreadHeaderBotMenuAction } from "./ThreadHeader.logic";

const THREAD_ID = ThreadId.make("thread-1");
const BASE_LINEAGE = {
  relationshipToParent: "root",
  parentThreadId: null,
  rootThreadId: THREAD_ID,
  sideChat: false,
} as const;

function makeThread(overrides: Record<string, unknown> = {}) {
  return {
    id: THREAD_ID,
    archivedAt: null,
    lineage: BASE_LINEAGE,
    handoff: null,
    settledOverride: null,
    settledAt: null,
    ...overrides,
  } as unknown as NonNullable<Parameters<typeof resolveThreadHeaderBotMenuAction>[0]["thread"]>;
}

function makeSettings(
  overrides: Partial<{
    botEnabled: boolean;
    botThreadId: ThreadId | null;
    botGlobalSupervision: boolean;
    botExcludedThreadIds: ThreadId[];
    botWatchedThreadIds: ThreadId[];
    botName: string | null;
    botIcon: BotIconId | null;
  }> = {},
) {
  return {
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: true,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    botName: "Bot",
    botIcon: "paw" as BotIconId,
    ...overrides,
  };
}

describe("resolveThreadHeaderBotMenuAction", () => {
  it("returns a single pause action when Bot is supervising the thread", () => {
    expect(
      resolveThreadHeaderBotMenuAction({
        draft: false,
        thread: makeThread(),
        settings: makeSettings({ botName: "Helper" }),
        platformOs: "android",
        canUpdateBotSettings: true,
        isUpdatingBotSupervision: false,
      }),
    ).toEqual({
      id: "bot:pause",
      action: "pause",
      botName: "Helper",
      icon: "eye.slash",
      disabled: false,
    });
  });

  it("returns a single resume action with platform-appropriate icons when supervision is paused", () => {
    const pausedSettings = makeSettings({
      botIcon: "bot",
      botExcludedThreadIds: [THREAD_ID],
    });

    expect(
      resolveThreadHeaderBotMenuAction({
        draft: false,
        thread: makeThread(),
        settings: pausedSettings,
        platformOs: "android",
        canUpdateBotSettings: true,
        isUpdatingBotSupervision: false,
      }),
    ).toEqual({
      id: "bot:resume",
      action: "resume",
      botName: "Bot",
      icon: "robot",
      disabled: false,
    });

    expect(
      resolveThreadHeaderBotMenuAction({
        draft: false,
        thread: makeThread(),
        settings: pausedSettings,
        platformOs: "ios",
        canUpdateBotSettings: true,
        isUpdatingBotSupervision: false,
      }),
    ).toEqual({
      id: "bot:resume",
      action: "resume",
      botName: "Bot",
      icon: "cpu",
      disabled: false,
    });
  });

  it("disables the action when settings write permission is missing or an update is in flight", () => {
    expect(
      resolveThreadHeaderBotMenuAction({
        draft: false,
        thread: makeThread(),
        settings: makeSettings(),
        platformOs: "android",
        canUpdateBotSettings: false,
        isUpdatingBotSupervision: false,
      })?.disabled,
    ).toBe(true);

    expect(
      resolveThreadHeaderBotMenuAction({
        draft: false,
        thread: makeThread(),
        settings: makeSettings(),
        platformOs: "android",
        canUpdateBotSettings: true,
        isUpdatingBotSupervision: true,
      })?.disabled,
    ).toBe(true);
  });

  it("returns null for draft threads, disabled Bot, or ineligible threads", () => {
    expect(
      resolveThreadHeaderBotMenuAction({
        draft: true,
        thread: makeThread(),
        settings: makeSettings(),
        platformOs: "android",
        canUpdateBotSettings: true,
        isUpdatingBotSupervision: false,
      }),
    ).toBeNull();

    expect(
      resolveThreadHeaderBotMenuAction({
        draft: false,
        thread: makeThread(),
        settings: makeSettings({ botEnabled: false }),
        platformOs: "android",
        canUpdateBotSettings: true,
        isUpdatingBotSupervision: false,
      }),
    ).toBeNull();

    expect(
      resolveThreadHeaderBotMenuAction({
        draft: false,
        thread: makeThread({ id: THREAD_ID }),
        settings: makeSettings({ botThreadId: THREAD_ID }),
        platformOs: "android",
        canUpdateBotSettings: true,
        isUpdatingBotSupervision: false,
      }),
    ).toBeNull();
  });
});
