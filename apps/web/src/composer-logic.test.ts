import { resolveComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  composerSubmissionIntentForKey,
  composerSubmissionHints,
  sendAndNextChordMeanings,
  composerStateAtPromptEnd,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  followUpBehaviorForSubmission,
  shouldHandleComposerMenuKey,
} from "./composer-logic";
import { carryDisplacedCustomAnswerIntoPrompt } from "./pendingUserInput";
import { formatTerminalContextReference } from "./lib/terminalContext";

const terminalReference = formatTerminalContextReference({
  id: "ctx-1",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 4,
});

const citation: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  text: "Keep Unicode 👋 and punctuation (here).",
  start: 3,
  end: 40,
  prefix: "前: ",
  suffix: " 後",
};
const citationSource = serializeAssistantCitation(citation).replaceAll("+", "%20");

describe("composer submission hints", () => {
  const input = {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    platform: "Linux",
    isSoftwareKeyboardOpen: false,
    hasSoftwareKeyboard: false,
    isDraftThread: false,
    followUpBehavior: "next-tool" as const,
  };

  it.each(["queue", "next-tool", "steer"] as const)(
    "labels both timings for %s",
    (followUpBehavior) => {
      const hints = composerSubmissionHints({ ...input, isRunning: true, followUpBehavior });
      const regular =
        followUpBehavior === "queue"
          ? "Queue after current turn"
          : followUpBehavior === "next-tool"
            ? "Queue after next tool call"
            : "Steer immediately";
      const alternate =
        followUpBehavior === "queue" ? "Queue after next tool call" : "Queue after current turn";
      expect(hints).toContain(`Click or Enter: ${regular}`);
      expect(hints).toContain(`Ctrl-click or Ctrl+Enter: ${alternate}`);
    },
  );

  it.each([true, false])("reflects background thread preference %s", (startThreadsInBackground) => {
    const hints = composerSubmissionHints({
      ...input,
      isDraftThread: true,
      startThreadsInBackground,
    });
    expect(hints).toContain(
      startThreadsInBackground
        ? "Click or Enter or Ctrl+Alt+Enter: Start thread in background"
        : "Click or Enter: Send message",
    );
    expect(hints).toContain(
      `Ctrl+Enter${startThreadsInBackground ? ": Send message" : " or Ctrl+Alt+Enter: Start thread in background"}`,
    );
  });

  it("omits Enter when multiline text requires a modifier", () => {
    const hints = composerSubmissionHints({
      ...input,
      sendShortcut: "mod-enter-multiline",
      prompt: "two\nlines",
    });
    expect(hints).not.toMatch(/(?:or |^)Enter(?::| or )/);
    expect(
      composerSubmissionHints({
        ...input,
        sendShortcut: "mod-enter-multiline",
        prompt: "one line",
      }),
    ).toContain("Click or Enter or Ctrl+Enter:");
  });

  it("uses macOS modifier labels", () => {
    const hints = composerSubmissionHints({ ...input, platform: "MacIntel", isRunning: true });
    expect(hints).toContain("⌘-click or ⌘Enter: Queue after current turn");
  });

  it("respects remapped shortcuts without claiming the old binding still queues", () => {
    const keybindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "alt+q", command: "composer.sendAlternate", when: "composerFocus && turnRunning" },
      ]),
    );
    const hints = composerSubmissionHints({ ...input, keybindings, isRunning: true });
    expect(hints).toContain("Ctrl-click or Alt+Q: Queue after current turn");
    expect(hints).toContain("Click or Enter or Ctrl+Enter: Queue after next tool call");
  });
});

describe("composerSubmissionIntentForKey", () => {
  const input = {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    context: {},
    platform: "Linux",
    isSoftwareKeyboardOpen: false,
    hasSoftwareKeyboard: false,
    isDraftThread: false,
  };
  const enter = {
    key: "Enter",
    code: "Enter",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  };

  it("starts drafts in the background by default and allows opting out", () => {
    const draft = { ...input, event: enter, isDraftThread: true };
    expect(composerSubmissionIntentForKey(draft)).toBe("background");
    expect(composerSubmissionIntentForKey({ ...draft, startThreadsInBackground: false })).toBe(
      "foreground",
    );
    expect(composerSubmissionIntentForKey({ ...draft, isDraftThread: false })).toBe("foreground");
  });

  it.each(["Linux", "Win32", "MacIntel"])(
    "reverses Enter and Mod+Enter for new threads on %s",
    (platform) => {
      const draft = { ...input, platform, isDraftThread: true };
      const modEnter = {
        ...enter,
        ctrlKey: platform !== "MacIntel",
        metaKey: platform === "MacIntel",
      };
      for (const startThreadsInBackground of [true, false]) {
        expect(
          composerSubmissionIntentForKey({ ...draft, startThreadsInBackground, event: enter }),
        ).toBe(startThreadsInBackground ? "background" : "foreground");
        expect(
          composerSubmissionIntentForKey({ ...draft, startThreadsInBackground, event: modEnter }),
        ).toBe(startThreadsInBackground ? "foreground" : "background");
        expect(
          composerSubmissionIntentForKey({
            ...draft,
            startThreadsInBackground,
            event: { ...modEnter, altKey: true },
          }),
        ).toBe("background");
      }
    },
  );

  it.each([
    ["enter", "one line", false, "foreground"],
    ["enter", "one line", true, "next"],
    ["mod-enter-multiline", "one line", false, "foreground"],
    ["mod-enter-multiline", "two\nlines", false, null],
    ["mod-enter-multiline", "two\nlines", true, "foreground"],
    ["mod-enter", "one line", false, null],
    ["mod-enter", "one line", true, "foreground"],
  ] as const)("honors %s for %j", (sendShortcut, prompt, ctrlKey, expected) => {
    expect(
      composerSubmissionIntentForKey({
        ...input,
        event: { ...enter, ctrlKey },
        sendShortcut,
        prompt,
      }),
    ).toBe(expected);
  });

  it("lets only a key of its own always send and go to the next thread", () => {
    const keybindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        {
          key: "alt+enter",
          command: "composer.sendAndNextThread",
          when: "composerFocus && !draftThreadRoute && !turnRunning",
        },
      ]),
    );
    const own = { ...input, keybindings, event: { ...enter, altKey: true } };
    expect(composerSubmissionIntentForKey(own)).toBe("next");
    expect(sendAndNextChordMeanings(own)).toEqual({ sendsQueuedMessage: false, followsUp: false });
    expect(sendAndNextChordMeanings({ ...input, event: { ...enter, ctrlKey: true } })).toEqual({
      sendsQueuedMessage: true,
      followsUp: true,
    });
    expect(
      sendAndNextChordMeanings({
        ...input,
        platform: "MacIntel",
        event: { ...enter, metaKey: true },
      }),
    ).toEqual({ sendsQueuedMessage: false, followsUp: true });
  });

  it.each([["mod-enter", "one line"]] as const)(
    "starts a new thread in the foreground on Mod+Enter with %s",
    (sendShortcut, prompt) => {
      const draft = {
        ...input,
        isDraftThread: true,
        sendShortcut,
        prompt,
        startThreadsInBackground: false,
      };
      expect(composerSubmissionIntentForKey({ ...draft, event: { ...enter, ctrlKey: true } })).toBe(
        "foreground",
      );
      expect(
        composerSubmissionIntentForKey({
          ...draft,
          event: { ...enter, ctrlKey: true, altKey: true },
        }),
      ).toBe("background");
    },
  );
  it.each(["MacIntel", "Win32", "Linux"])("uses the configured actions on %s", (platform) => {
    const modEnter = {
      ...enter,
      metaKey: platform === "MacIntel",
      ctrlKey: platform !== "MacIntel",
    };
    for (const [sendShortcut, prompt, requiresModifier] of [
      ["enter", "one line", false],
      ["enter", "two\nlines", false],
      ["mod-enter", "one line", true],
      ["mod-enter", "two\nlines", true],
      ["mod-enter-multiline", "one line", false],
      ["mod-enter-multiline", "two\nlines", true],
    ] as const) {
      const running = { ...input, platform, sendShortcut, prompt, isRunning: true };
      const intent = composerSubmissionIntentForKey({ ...running, event: modEnter });
      expect(intent).toBe(requiresModifier ? "foreground" : "alternate");
      const alternateIntent = composerSubmissionIntentForKey({
        ...running,
        event: { ...modEnter, shiftKey: requiresModifier },
      });
      expect(alternateIntent).toBe("alternate");
      expect(composerSubmissionIntentForKey({ ...running, event: enter })).toBe(
        requiresModifier ? null : "foreground",
      );
      for (const activeTurnDefault of ["queue", "next-tool", "steer"] as const) {
        expect(
          resolveComposerDispatchMode({
            running: true,
            alternateModifier: intent === "alternate",
            activeTurnDefault,
          }),
        ).toBe(
          requiresModifier
            ? activeTurnDefault
            : activeTurnDefault === "queue"
              ? "next-tool"
              : "queue",
        );
        expect(
          resolveComposerDispatchMode({
            running: true,
            alternateModifier: alternateIntent === "alternate",
            activeTurnDefault,
          }),
        ).toBe(activeTurnDefault === "queue" ? "next-tool" : "queue");
      }
      expect(
        composerSubmissionIntentForKey({
          ...input,
          platform,
          sendShortcut,
          isDraftThread: true,
          event: { ...modEnter, altKey: true },
        }),
      ).toBe("background");
      expect(
        composerSubmissionIntentForKey({
          ...input,
          platform,
          sendShortcut,
          event: { ...modEnter, altKey: true },
        }),
      ).toBe("background");
      expect(
        composerSubmissionIntentForKey({
          ...input,
          platform,
          sendShortcut,
          prompt,
          isDraftThread: true,
          startThreadsInBackground: false,
          event: modEnter,
        }),
      ).toBe(requiresModifier ? "foreground" : "background");
      expect(
        composerSubmissionIntentForKey({ ...running, event: { ...enter, shiftKey: true } }),
      ).toBeNull();
    }
  });

  it.each(["enter"] as const)(
    "uses remapped keys and removes the old action bindings with %s",
    (sendShortcut) => {
      const keybindings = mergeWithDefaultKeybindings(
        compileResolvedKeybindingsConfig([
          {
            key: "alt+q",
            command: "composer.sendAlternate",
            when: "composerFocus && turnRunning",
          },
          {
            key: "alt+b",
            command: "composer.sendBackground",
            when: "composerFocus && draftThreadRoute",
          },
        ]),
      );
      const custom = { ...input, keybindings, sendShortcut, prompt: "two\nlines" };
      expect(
        composerSubmissionIntentForKey({
          ...custom,
          isRunning: true,
          event: { ...enter, key: "q", altKey: true },
        }),
      ).toBe("alternate");
      expect(
        composerSubmissionIntentForKey({
          ...custom,
          isDraftThread: true,
          event: { ...enter, key: "b", altKey: true },
        }),
      ).toBe("background");
      expect(
        composerSubmissionIntentForKey({
          ...custom,
          isRunning: true,
          event: { ...enter, ctrlKey: true },
        }),
      ).toBe("foreground");
      expect(
        composerSubmissionIntentForKey({
          ...custom,
          isDraftThread: true,
          event: { ...enter, ctrlKey: true, shiftKey: true },
        }),
      ).toBeNull();
      expect(
        composerSubmissionIntentForKey({
          ...custom,
          isRunning: true,
          event: { ...enter, ctrlKey: true, shiftKey: true },
        }),
      ).toBeNull();
      expect(
        composerSubmissionIntentForKey({ ...custom, event: { ...enter, key: "b", altKey: true } }),
      ).toBeNull();
    },
  );

  it.each(["MacIntel", "Linux"])(
    "keeps modifier submission available with the software keyboard open on %s",
    (platform) => {
      const modEnter = {
        ...enter,
        metaKey: platform === "MacIntel",
        ctrlKey: platform !== "MacIntel",
      };
      const keyboardOpen = { ...input, platform, isSoftwareKeyboardOpen: true };
      expect(composerSubmissionIntentForKey({ ...keyboardOpen, event: modEnter })).toBe("next");
      expect(
        composerSubmissionIntentForKey({ ...keyboardOpen, isRunning: true, event: modEnter }),
      ).toBe("alternate");
      expect(
        composerSubmissionIntentForKey({ ...keyboardOpen, isDraftThread: true, event: modEnter }),
      ).toBe("foreground");
      expect(
        composerSubmissionIntentForKey({
          ...keyboardOpen,
          isDraftThread: true,
          startThreadsInBackground: false,
          event: modEnter,
        }),
      ).toBe("background");
    },
  );

  it.each([
    { isSoftwareKeyboardOpen: true },
    { hasSoftwareKeyboard: true, event: { ...enter, code: "" } },
    { event: { ...enter, isComposing: true } },
    { event: { ...enter, keyCode: 229 } },
    { event: { ...enter, repeat: true } },
  ])("does not submit with %j", (override) => {
    expect(composerSubmissionIntentForKey({ ...input, event: enter, ...override })).toBeNull();
  });

  it("submits an Enter that a dictation or macro tool injects with an empty code", () => {
    expect(composerSubmissionIntentForKey({ ...input, event: { ...enter, code: "" } })).toBe(
      "foreground",
    );
  });

  it("falls through Ctrl+Enter to foreground submit when no queued message intercepted it", () => {
    const cases = [
      ["MacIntel", { composerEmpty: false }, "enter", "hello", { ctrlKey: true }, "foreground"],
      ["MacIntel", { composerEmpty: false }, "mod-enter", "hello", { ctrlKey: true }, "foreground"],
      ["Linux", { composerEmpty: true }, "mod-enter", "", { ctrlKey: true }, "foreground"],
      [
        "MacIntel",
        { composerEmpty: true },
        "enter",
        "hello",
        { metaKey: true, shiftKey: true },
        null,
      ],
      ["Linux", { composerEmpty: true }, "enter", "hello", { ctrlKey: true, shiftKey: true }, null],
    ] as const;
    for (const [platform, context, sendShortcut, prompt, mods, expected] of cases) {
      expect(
        composerSubmissionIntentForKey({
          ...input,
          platform,
          context,
          sendShortcut,
          prompt,
          event: { ...enter, ...mods },
        }),
      ).toBe(expected);
    }
  });
});

describe("composer suggestion keyboard priority", () => {
  const input = {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    context: {},
    platform: "Linux",
    isSoftwareKeyboardOpen: false,
    hasSoftwareKeyboard: false,
    prompt: "$dependa",
  };
  const enter = { key: "Enter", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

  it.each([true, false])(
    "accepts a selected skill before submitting a new thread with background preference %s",
    (startThreadsInBackground) => {
      const trigger = detectComposerTrigger(input.prompt, input.prompt.length);
      expect(trigger?.kind).toBe("skill");
      const intent = composerSubmissionIntentForKey({
        ...input,
        event: enter,
        isDraftThread: true,
        startThreadsInBackground,
      });
      expect(intent).toBe(startThreadsInBackground ? "background" : "foreground");
      expect(shouldHandleComposerMenuKey(enter, intent)).toBe(true);
    },
  );

  it.each([false, true])("accepts Enter in an existing thread with running=%s", (isRunning) => {
    const intent = composerSubmissionIntentForKey({
      ...input,
      event: enter,
      isDraftThread: false,
      isRunning,
    });
    expect(shouldHandleComposerMenuKey(enter, intent)).toBe(true);
  });

  it("keeps explicit background and alternate submission shortcuts", () => {
    for (const isDraftThread of [true, false]) {
      const event = { ...enter, ctrlKey: true, altKey: true };
      const intent = composerSubmissionIntentForKey({ ...input, event, isDraftThread });
      expect(intent).toBe("background");
      expect(shouldHandleComposerMenuKey(event, intent)).toBe(false);
    }
    const event = { ...enter, ctrlKey: true };
    const intent = composerSubmissionIntentForKey({
      ...input,
      event,
      isDraftThread: false,
      isRunning: true,
    });
    expect(intent).toBe("alternate");
    expect(shouldHandleComposerMenuKey(event, intent)).toBe(false);
  });

  it.each(["Tab", "ArrowUp", "ArrowDown"])("keeps %s available to the picker", (key) => {
    const event = { ...enter, key };
    const intent = composerSubmissionIntentForKey({ ...input, event, isDraftThread: true });
    expect(intent).toBeNull();
    expect(shouldHandleComposerMenuKey(event, intent)).toBe(true);
  });
});

describe("follow-up submission timing", () => {
  it.each([
    ["queue", "queue", "next-tool"],
    ["next-tool", "next-tool", "queue"],
    ["steer", "steer", "queue"],
  ] as const)(
    "uses the %s preference and its one-message alternative",
    (preference, regular, alternate) => {
      expect(followUpBehaviorForSubmission(preference, "foreground")).toBe(regular);
      expect(followUpBehaviorForSubmission(preference, "alternate")).toBe(alternate);
    },
  );
});

describe("detectComposerTrigger", () => {
  it.each(["\u3000"])("detects completion after Unicode space %j", (space) => {
    for (const [token, kind, query] of [
      ["@src", "path", "src"],
      ["#123", "pull-request", "123"],
      ["$review", "skill", "review"],
      [":review", "skill", "review"],
      ["/model", "slash-command", "model"],
    ]) {
      const prefix = `日本語${space}`;
      const text = `${prefix}${token}`;
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind,
        query,
        rangeStart: prefix.length,
        rangeEnd: text.length,
      });
    }
  });

  it.each([
    ["Run /tmp/build.sh", "Run /tmp/build.sh".length],
    ["/etc/hosts", "/etc/hosts".length],
  ])("keeps the path in %j out of the slash menu", (text, cursor) => {
    expect(detectComposerTrigger(text, cursor)).toBeNull();
  });

  it.each(["Use "])("detects inline slash skills after %j", (prefix) => {
    const text = `${prefix}/skill:review later`;
    const cursor = `${prefix}/skill:review`.length;
    expect(detectComposerTrigger(text, cursor)).toEqual({
      kind: "slash-command",
      query: "skill:review",
      rangeStart: prefix.length,
      rangeEnd: cursor,
    });
  });

  it.each(["https://example.com/review", "Use /review ", "@app/_components/table.tsx:266-271???"])(
    "does not trigger for %j",
    (text) => expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each([
    "It costs $5",
    "raise $10k",
    "$20/month",
    "$20/",
    "$5-10",
    "$5-",
    "$5–$10",
    "$1,000+",
    "$5-$10).",
    "$3/1M",
    "$8/user/month",
  ])("does not detect a skill trigger for the amount in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toBeNull();
  });

  it("detects a skill right after full-width punctuation", () => {
    const text = "请用，$review";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: "请用，".length,
      rangeEnd: text.length,
    });
    expect(detectComposerTrigger("价格，$5", "价格，$5".length)).toBeNull();
  });

  it("detects a path right after full-width punctuation", () => {
    const text = "请看，@src";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "path",
      query: "src",
      rangeStart: "请看，".length,
      rangeEnd: text.length,
    });
    expect(detectComposerTrigger("请看，@a.ts:12", "请看，@a.ts:12".length)).toBeNull();
    expect(detectComposerTrigger("user@host", "user@host".length)).toBeNull();
    expect(detectComposerTrigger("@报告（最终）.md", "@报告（最终）.md".length)).toMatchObject({
      kind: "path",
      query: "报告（最终）.md",
      rangeStart: 0,
    });
  });

  it("detects a pull request number at a token boundary", () => {
    const text = "Compare this with #8737";

    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "pull-request",
      query: "8737",
      rangeStart: "Compare this with ".length,
      rangeEnd: text.length,
    });
  });

  it("does not keep pull request completion active for headings or embedded hashes", () => {
    expect(detectComposerTrigger("# Heading", "# Heading".length)).toBeNull();
    expect(detectComposerTrigger("issue#123", "issue#123".length)).toBeNull();
  });

  // regression: #936 @file autocomplete used the wrong cursor when typing mid-text
  it("detects @path trigger in the middle of existing text", () => {
    const text = "Please inspect @in this sentence";
    const cursorAfterAt = "Please inspect @".length;

    const trigger = detectComposerTrigger(text, cursorAfterAt);
    expect(trigger).toEqual({
      kind: "path",
      query: "",
      rangeStart: "Please inspect ".length,
      rangeEnd: cursorAfterAt,
    });
  });
});

describe("expandCollapsedComposerCursor", () => {
  it("maps collapsed mention cursor to expanded text cursor", () => {
    const text = "what's in my @AGENTS.md fsfdas";
    const collapsedCursorAfterMention = "what's in my ".length + 2;
    const expandedCursorAfterMention = "what's in my @AGENTS.md ".length;

    expect(expandCollapsedComposerCursor(text, collapsedCursorAfterMention)).toBe(
      expandedCursorAfterMention,
    );
  });
});

describe("composerStateAtPromptEnd", () => {
  it("collapses mention chips so the next keystroke lands after the draft", () => {
    const prompt = carryDisplacedCustomAnswerIntoPrompt("", "see @AGENTS.md please");

    expect(composerStateAtPromptEnd(prompt).cursor).toBe("see ".length + 1 + " please".length);
    expect(composerStateAtPromptEnd(prompt).cursor).not.toBe(0);
    expect(composerStateAtPromptEnd(prompt).cursor).not.toBe(prompt.length);
  });

  it("detects a trigger at the end of the draft after a mention chip", () => {
    const prompt = "see @AGENTS.md @src/comp";

    expect(composerStateAtPromptEnd(prompt).trigger).toEqual({
      kind: "path",
      query: "src/comp",
      rangeStart: "see @AGENTS.md ".length,
      rangeEnd: prompt.length,
    });
    expect(composerStateAtPromptEnd(prompt, true).trigger).toBeNull();
  });
});

describe("assistant citation cursor offsets", () => {
  it("roundtrips every collapsed offset across citations, mentions, skills, and Unicode", () => {
    const prefix = "👋(";
    const between = "),雪";
    const after = " @AGENTS.md $review ";
    const text = `${prefix}${citationSource}${between}${citationSource}${after}${terminalReference}!`;
    const collapsedLength = `${prefix}□${between}□ □ □ □!`.length;
    const boundaries = [
      [prefix.length, prefix.length],
      [prefix.length + 1, prefix.length + citationSource.length],
      [prefix.length + 1 + between.length, prefix.length + citationSource.length + between.length],
      [
        prefix.length + 2 + between.length,
        prefix.length + citationSource.length * 2 + between.length,
      ],
      [collapsedLength, text.length],
    ] as const;

    for (const [collapsed, expanded] of boundaries) {
      expect(expandCollapsedComposerCursor(text, collapsed)).toBe(expanded);
      expect(collapseExpandedComposerCursor(text, expanded)).toBe(collapsed);
    }
    for (let cursor = 0; cursor <= collapsedLength; cursor += 1) {
      expect(
        collapseExpandedComposerCursor(text, expandCollapsedComposerCursor(text, cursor)),
      ).toBe(cursor);
    }
    expect(clampCollapsedComposerCursor(text, Number.POSITIVE_INFINITY)).toBe(collapsedLength);
  });
});
