import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { isTriggerAtPromptStart } from "@t3tools/shared/composerTrigger";
import { assert, it } from "@effect/vitest";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  activeTrigger,
  buildMenuItems,
  editForEnter,
  editForTab,
  menuEmptyState,
  triggerKey,
  triggerStateAfterCaretMove,
  triggerStateAfterEdit,
} from "./composerLogic.ts";
import { DEFAULT_COMPOSER_SETTINGS } from "./composerSchemas.ts";

const open = (
  text: string,
  state: { dismissedTrigger: string | null; caretClosedTrigger: string | null },
) => activeTrigger(text, text.length, state.dismissedTrigger, state.caretClosedTrigger);

it("keeps an Escape-dismissed mention closed as its query grows, as apps/web", () => {
  const dismissed = triggerKey(activeTrigger("see @", 5, null)!);
  const state = triggerStateAfterEdit("see @src", 8, dismissed);
  assert.isNull(open("see @src", state));
  // A new trigger elsewhere opens again.
  assert.isNotNull(open("see @src and @", triggerStateAfterEdit("see @src and @", 14, dismissed)));
});

it("never opens a menu on a caret move alone, but the next edit there does", () => {
  const text = "see @src then";
  const state = triggerStateAfterCaretMove(text, text.length, 8, {
    dismissedTrigger: null,
    caretClosedTrigger: null,
    continuedTrigger: null,
  });
  assert.isNull(activeTrigger(text, 8, state.dismissedTrigger, state.caretClosedTrigger));
  const edited = "see @srcs then";
  const after = triggerStateAfterEdit(edited, 9, state.dismissedTrigger);
  assert.isNotNull(activeTrigger(edited, 9, after.dismissedTrigger, after.caretClosedTrigger));
});

it("says why the # list is empty when the project has no readable pull requests, as apps/web", () => {
  const trigger = activeTrigger("see #", 5, null);
  assert.strictEqual(
    menuEmptyState(trigger, undefined, "unavailable"),
    "Pull requests are not available for this project.",
  );
  assert.strictEqual(
    menuEmptyState(trigger, undefined, "failed"),
    "Pull requests could not be read for this project.",
  );
});

it("matches slash command descriptions whose accents are decomposed or left out, as apps/web (#63227)", () => {
  const menuFor = (text: string) =>
    buildMenuItems(activeTrigger(text, text.length, null), {
      fileResults: [],
      threadResults: [],
      projectResults: [],
      environmentResults: [],
      pullRequestResults: [],
      modelOptions: [],
      currentThreadId: undefined,
      sideChatAvailable: false,
      sideChatDisabledReason: null,
      provider: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        supportedRuntimeModes: [],
        showInteractionModeToggle: false,
        models: [],
        skills: [],
        slashCommands: [{ name: "recap", description: "R\u00e9sum\u00e9 de la session" }],
        enabled: true,
        pickerReady: true,
        offersSetup: false,
        statusMessage: "",
      },
      settings: DEFAULT_COMPOSER_SETTINGS,
      freshContextAvailable: false,
      forkAvailable: false,
      compactAvailable: false,
      slashCommandAtPromptStart: true,
    });
  for (const text of ["/Re\u0301sume\u0301", "/resume"]) {
    assert.deepStrictEqual(
      menuFor(text).map((item) => item.id),
      ["provider-command:recap"],
    );
  }
});

it("matches skill names across decomposed and composed spellings, as apps/web (#51972)", () => {
  const menuFor = (text: string) =>
    buildMenuItems(activeTrigger(text, text.length, null), {
      fileResults: [],
      threadResults: [],
      projectResults: [],
      environmentResults: [],
      pullRequestResults: [],
      modelOptions: [],
      currentThreadId: undefined,
      sideChatAvailable: false,
      sideChatDisabledReason: null,
      provider: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        supportedRuntimeModes: [],
        showInteractionModeToggle: false,
        models: [],
        skills: [
          {
            name: "hangul-review",
            displayName: "\ud55c\uae00 \ub9ac\ubdf0".normalize("NFD"),
            path: "/skills/hangul-review/SKILL.md",
            enabled: true,
          },
          {
            name: "notes",
            description: "R\u00e9sum\u00e9 du caf\u00e9".normalize("NFD"),
            path: "/skills/notes/SKILL.md",
            enabled: true,
          },
        ],
        slashCommands: [],
        enabled: true,
        pickerReady: true,
        offersSetup: false,
        statusMessage: "",
      },
      settings: DEFAULT_COMPOSER_SETTINGS,
      freshContextAvailable: false,
      forkAvailable: false,
      compactAvailable: false,
      slashCommandAtPromptStart: true,
    }).map((item) => item.id);
  assert.deepStrictEqual(menuFor("$\ud55c\uae00"), ["skill:hangul-review"]);
  assert.deepStrictEqual(menuFor("$caf\u00e9"), ["skill:notes"]);
  assert.deepStrictEqual(menuFor("$caf\u00e9".normalize("NFD")), ["skill:notes"]);
});

it("hides Claude's skill commands when skills are hidden from /, as apps/web", () => {
  const menu = buildMenuItems(activeTrigger("/", 1, null), {
    fileResults: [],
    threadResults: [],
    projectResults: [],
    environmentResults: [],
    pullRequestResults: [],
    modelOptions: [],
    currentThreadId: undefined,
    sideChatAvailable: false,
    sideChatDisabledReason: null,
    provider: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      supportedRuntimeModes: [],
      showInteractionModeToggle: false,
      models: [],
      skills: [{ name: "pstack:bro", path: "/plugins/pstack/skills/bro/SKILL.md", enabled: true }],
      slashCommands: [{ name: "pstack:bro", description: "(pstack) bro" }, { name: "recap" }],
      enabled: true,
      pickerReady: true,
      offersSetup: false,
      statusMessage: "",
    },
    settings: { ...DEFAULT_COMPOSER_SETTINGS, showSkillsInSlashMenu: false },
    freshContextAvailable: false,
    forkAvailable: false,
    compactAvailable: false,
    slashCommandAtPromptStart: true,
  });
  assert.deepStrictEqual(
    menu.filter((item) => item.kind !== "builtin").map((item) => item.id),
    ["provider-command:recap"],
  );
});

it("keeps Antigravity's native command over a skill of the same name, as apps/web (#54145)", () => {
  const menu = buildMenuItems(activeTrigger("/", 1, null), {
    fileResults: [],
    threadResults: [],
    projectResults: [],
    environmentResults: [],
    pullRequestResults: [],
    modelOptions: [],
    currentThreadId: undefined,
    sideChatAvailable: false,
    sideChatDisabledReason: null,
    provider: {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      supportedRuntimeModes: [],
      showInteractionModeToggle: false,
      models: [],
      skills: [{ name: "review", path: "/skills/review/SKILL.md", enabled: true }],
      slashCommands: [{ name: "review" }],
      enabled: true,
      pickerReady: true,
      offersSetup: false,
      statusMessage: "",
    },
    settings: DEFAULT_COMPOSER_SETTINGS,
    freshContextAvailable: false,
    forkAvailable: false,
    compactAvailable: false,
    slashCommandAtPromptStart: true,
  });
  assert.deepStrictEqual(
    menu.filter((item) => item.kind !== "builtin").map((item) => item.id),
    ["provider-command:review"],
  );
});

it("offers /side and provider commands after a leading space, as apps/web (#54329)", () => {
  const text = "  /";
  const trigger = activeTrigger(text, text.length, null);
  const menu = buildMenuItems(trigger, {
    fileResults: [],
    threadResults: [],
    projectResults: [],
    environmentResults: [],
    pullRequestResults: [],
    modelOptions: [],
    currentThreadId: undefined,
    sideChatAvailable: true,
    sideChatDisabledReason: null,
    provider: {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "Codex",
      supportedRuntimeModes: [],
      showInteractionModeToggle: false,
      models: [],
      skills: [],
      slashCommands: [{ name: "recap" }],
      enabled: true,
      pickerReady: true,
      offersSetup: false,
      statusMessage: "",
    },
    settings: DEFAULT_COMPOSER_SETTINGS,
    freshContextAvailable: false,
    forkAvailable: false,
    compactAvailable: false,
    slashCommandAtPromptStart: trigger !== null && isTriggerAtPromptStart(text, trigger),
  });
  const ids = menu.map((item) => item.id);
  assert.include(ids, "slash:side");
  assert.include(ids, "provider-command:recap");
});

it("keeps a ten-digit number literal instead of continuing it as a list, as apps/web", () => {
  assert.isNull(editForEnter("1234567890. foo", 15, 15));
  assert.deepStrictEqual(editForEnter("123456789. foo", 14, 14), {
    text: "123456789. foo\n123456790. ",
    cursor: 26,
  });
});

it("Shift+Tab on selected items keeps nested items under a parent renumbered to 10, as apps/web (#55245, #55501)", () => {
  const children = "9. a\n   1. b\n      - c";
  assert.strictEqual(
    editForTab(children, children.indexOf("b"), children.length, true)?.text,
    "9. a\n10. b\n    - c",
  );
  const sibling = "8. Plan\n   1. Review\n9. Build\n   - Test";
  const start = sibling.indexOf("Review");
  assert.strictEqual(
    editForTab(sibling, start, start + "Review".length, true)?.text,
    "8. Plan\n9. Review\n10. Build\n    - Test",
  );
});

it("a reference after a closing code fence starts a new line, as apps/web", () => {
  const fenced = "```ts\nconst a = 1;\n```";
  assert.strictEqual(leadingBoundary(fenced, fenced.length), "\n");
  // Inside the block the fence opens, a space is all it needs.
  assert.strictEqual(leadingBoundary("```", 3), " ");
  assert.strictEqual(leadingBoundary("see", 3), " ");
  assert.strictEqual(leadingBoundary("see ", 4), "");
  assert.strictEqual(leadingBoundary("", 0), "");
});

it("a reference after a styled run's opener joins it, even after punctuation, as apps/web", () => {
  for (const [prompt, start] of [
    ["**bold**", 2],
    ["(**bold**)", 3],
    ["—**bold**—", 3],
    ["(`code`)", 2],
    ["😀**bold**", 4],
    ["重要**bold**", 4],
  ] as const) {
    assert.strictEqual(leadingBoundary(prompt, start), "", JSON.stringify([prompt, start]));
  }
  for (const [prompt, start] of [
    ["a**", 3],
    ["2*3", 2],
    ["**bold**", 8],
    ["hi**bold**", 4],
    ["\uFFFC**bold**", 3],
    ["```md\n**bold**\n```", 8],
    ["**` x ` bar**", 7],
  ] as const) {
    assert.strictEqual(leadingBoundary(prompt, start), " ", JSON.stringify([prompt, start]));
  }
});

it("Enter on an empty nested item lifts it and restarts the items it adopts, as apps/web", () => {
  for (const [value, expected] of [
    [
      "1. Plan\n   1. First\n   2. \n   3. Third\n2. Next",
      "1. Plan\n   1. First\n2. \n   1. Third\n3. Next",
    ],
    [
      "9. Plan\n   1. First\n   2. \n   3. Third\n      - Deep",
      "9. Plan\n   1. First\n10. \n    1. Third\n       - Deep",
    ],
  ] as const) {
    const cursor = value.indexOf(" \n   3") + 1;
    assert.strictEqual(editForEnter(value, cursor, cursor)?.text, expected);
  }
});

it("offers T3's /fork at the message start in place of the provider's, as apps/web (#56335)", () => {
  const menuFor = (text: string, forkAvailable: boolean) =>
    buildMenuItems(activeTrigger(text, text.length, null), {
      fileResults: [],
      threadResults: [],
      projectResults: [],
      environmentResults: [],
      pullRequestResults: [],
      modelOptions: [],
      currentThreadId: undefined,
      sideChatAvailable: false,
      sideChatDisabledReason: null,
      provider: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        supportedRuntimeModes: [],
        showInteractionModeToggle: false,
        models: [],
        skills: [],
        slashCommands: [{ name: "fork", description: "Fork the session" }],
        enabled: true,
        pickerReady: true,
        offersSetup: false,
        statusMessage: "",
      },
      settings: DEFAULT_COMPOSER_SETTINGS,
      freshContextAvailable: false,
      forkAvailable,
      compactAvailable: false,
      slashCommandAtPromptStart: !text.startsWith("Hi"),
    }).map((item) => item.id);
  assert.deepStrictEqual(menuFor("/fork", true), ["slash:fork"]);
  assert.deepStrictEqual(menuFor("/fork", false), []);
  assert.deepStrictEqual(menuFor("Hi /fork", true), []);
});

it("offers /secret anywhere in the message where keys can be saved, as apps/web (#60929)", () => {
  const menuFor = (text: string, secretAvailable: boolean) =>
    buildMenuItems(activeTrigger(text, text.length, null), {
      fileResults: [],
      threadResults: [],
      projectResults: [],
      environmentResults: [],
      pullRequestResults: [],
      modelOptions: [],
      currentThreadId: undefined,
      sideChatAvailable: false,
      sideChatDisabledReason: null,
      provider: undefined,
      settings: DEFAULT_COMPOSER_SETTINGS,
      freshContextAvailable: false,
      forkAvailable: false,
      secretAvailable,
      compactAvailable: false,
      slashCommandAtPromptStart: !text.startsWith("Hi"),
    }).map((item) => item.id);
  assert.deepStrictEqual(menuFor("/sec", true), ["slash:secret"]);
  assert.deepStrictEqual(menuFor("Hi /sec", true), ["slash:secret"]);
  assert.deepStrictEqual(menuFor("/sec", false), []);
});
