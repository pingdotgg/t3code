import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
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
  composerStateAtPromptEnd,
  detectComposerTrigger,
  enterFinishesDictation,
  expandCollapsedComposerCursor,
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

  it.each([["mod-enter", "one line"]] as const)(
    "starts a new thread in the foreground on Mod+Enter with %s",
    (sendShortcut, prompt) => {
      const draft = { ...input, isDraftThread: true, sendShortcut, prompt };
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

describe("enterFinishesDictation", () => {
  const enter = {
    key: "Enter",
    code: "Enter",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  };
  const noKeyboard = { isSoftwareKeyboardOpen: false, hasSoftwareKeyboard: false };
  const submit = {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    context: {},
    platform: "Linux",
    ...noKeyboard,
    isDraftThread: false,
    prompt: "fix the footer",
  };

  it.each(["enter", "mod-enter", "mod-enter-multiline"] as const)(
    "finishes the recording without sending on plain Enter with %s to send",
    (sendShortcut) => {
      expect(enterFinishesDictation({ event: enter, phase: "recording", ...noKeyboard })).toBe(
        true,
      );
      // The caller stops recording and returns before it resolves a submission.
      expect(composerSubmissionIntentForKey({ ...submit, event: enter, sendShortcut })).toBe(
        sendShortcut === "mod-enter" ? null : "foreground",
      );
    },
  );

  it.each(["transcribing", "post-processing"] as const)(
    "lets a second Enter while %s submit, queued behind the transcript",
    (phase) => {
      expect(enterFinishesDictation({ event: enter, phase, ...noKeyboard })).toBe(false);
      expect(composerSubmissionIntentForKey({ ...submit, event: enter })).toBe("foreground");
    },
  );

  it.each([
    ["an IME confirmation", { keyCode: 229 }, noKeyboard],
    ["a composing key", { isComposing: true }, noKeyboard],
    ["a held key repeat", { repeat: true }, noKeyboard],
    ["Shift+Enter", { shiftKey: true }, noKeyboard],
    ["Alt+Enter", { altKey: true }, noKeyboard],
    // A deliberate send: like the send button, it finishes and sends in one go.
    ["Cmd+Enter", { metaKey: true }, noKeyboard],
    ["Ctrl+Enter", { ctrlKey: true }, noKeyboard],
    ["the open on-screen keyboard's Enter", {}, { ...noKeyboard, isSoftwareKeyboardOpen: true }],
    [
      "an on-screen keyboard's Enter with no physical key behind it",
      { code: "" },
      { ...noKeyboard, hasSoftwareKeyboard: true },
    ],
  ] as const)("leaves %s alone while recording", (_label, overrides, keyboard) => {
    expect(
      enterFinishesDictation({
        event: { ...enter, ...overrides },
        phase: "recording",
        ...keyboard,
      }),
    ).toBe(false);
  });

  it("still finishes on an injected Enter where there is no software keyboard", () => {
    // Dictation and macro tools on a computer send Enter with an empty `code`; theirs counts.
    expect(
      enterFinishesDictation({ event: { ...enter, code: "" }, phase: "recording", ...noKeyboard }),
    ).toBe(true);
  });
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
