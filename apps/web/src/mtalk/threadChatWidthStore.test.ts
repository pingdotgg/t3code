import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  clampChatCustomWidthRem,
  initialCustomWidthRemForPreset,
  resolveChatWidthCssValue,
  resolveEffectiveThreadChatWidth,
  useThreadChatWidthStore,
} from "./threadChatWidthStore";

const threadA = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-a"),
};
const threadB = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-b"),
};

beforeEach(() => {
  useThreadChatWidthStore.setState({ overridesByThreadKey: {} });
});

describe("threadChatWidthStore", () => {
  it("clamps and snaps custom widths to 2rem steps within bounds", () => {
    expect(clampChatCustomWidthRem(30)).toBe(40);
    expect(clampChatCustomWidthRem(61)).toBe(62);
    expect(clampChatCustomWidthRem(150)).toBe(120);
    expect(clampChatCustomWidthRem(Number.NaN)).toBe(60);
  });

  it("maps presets and custom widths to CSS max-width values", () => {
    expect(resolveChatWidthCssValue("comfortable", 60)).toBe("46rem");
    expect(resolveChatWidthCssValue("wide", 60)).toBe("72rem");
    expect(resolveChatWidthCssValue("full", 60)).toBe("100%");
    expect(resolveChatWidthCssValue("custom", 84)).toBe("84rem");
  });

  it("picks a zero-jump starting rem when entering Custom from a preset", () => {
    expect(initialCustomWidthRemForPreset("comfortable", 60)).toBe(46);
    expect(initialCustomWidthRemForPreset("wide", 60)).toBe(72);
    expect(initialCustomWidthRemForPreset("full", 60)).toBe(96);
    expect(initialCustomWidthRemForPreset("custom", 88)).toBe(88);
  });

  it("inherits app defaults until overridden per thread and drops redundant overrides", () => {
    const appDefault = { chatWidth: "comfortable" as const, chatCustomWidthRem: 60 };
    expect(resolveEffectiveThreadChatWidth(appDefault, undefined)).toEqual({
      chatWidth: "comfortable",
      chatCustomWidthRem: 60,
      isOverridden: false,
    });

    useThreadChatWidthStore
      .getState()
      .setThreadChatWidth(threadA, { chatWidth: "custom", chatCustomWidthRem: 80 }, appDefault);

    const overrides = useThreadChatWidthStore.getState().overridesByThreadKey;
    expect(Object.keys(overrides)).toHaveLength(1);
    const threadAOverride = Object.values(overrides)[0];
    expect(resolveEffectiveThreadChatWidth(appDefault, threadAOverride)).toEqual({
      chatWidth: "custom",
      chatCustomWidthRem: 80,
      isOverridden: true,
    });
    expect(resolveEffectiveThreadChatWidth(appDefault, undefined).isOverridden).toBe(false);

    // Selecting a width equal to the app default removes the override so future app changes flow through.
    useThreadChatWidthStore
      .getState()
      .setThreadChatWidth(threadA, { chatWidth: "comfortable" }, appDefault);
    expect(useThreadChatWidthStore.getState().overridesByThreadKey).toEqual({});

    // Clearing a thread override does not affect other threads.
    useThreadChatWidthStore
      .getState()
      .setThreadChatWidth(threadA, { chatWidth: "wide" }, appDefault);
    useThreadChatWidthStore
      .getState()
      .setThreadChatWidth(threadB, { chatWidth: "full" }, appDefault);
    useThreadChatWidthStore.getState().clearThreadChatWidth(threadA);
    expect(Object.keys(useThreadChatWidthStore.getState().overridesByThreadKey)).toHaveLength(1);
  });
});
