import { Editor } from "@tiptap/core";
import { EditorState, type Plugin, type Transaction } from "@tiptap/pm/state";
import type { DecorationSet, EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { ComposerCodeBlockExtension } from "@t2code/client-runtime/composer-editor/rich-text-doc";
import type { DiffThemeName } from "~/lib/diffRendering";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

import {
  codeBlockHighlight,
  composerCodeBlockHighlight,
  tokenizeBlock,
} from "./composerCodeBlockHighlight";

vi.mock("~/lib/syntaxHighlighting", () => ({ getSyntaxHighlighterPromise: vi.fn() }));

const THEME = "pierre-dark" as DiffThemeName;

function fakeHighlighter(colorFor: (content: string) => string | undefined) {
  return {
    codeToTokens(code: string) {
      return {
        tokens: code.split(/\r?\n/).map((line) =>
          line
            .split(/(\s+)/)
            .filter((part) => part.length > 0)
            .map((content) => ({ content, color: colorFor(content) })),
        ),
      };
    },
  } as unknown as Parameters<typeof tokenizeBlock>[0];
}

describe("composer code block highlighting", () => {
  it("accounts for both characters of a CRLF line break", () => {
    const highlighter = fakeHighlighter((content) => (content === "two" ? "#00ff00" : undefined));

    const decorations = tokenizeBlock(highlighter, "one\r\ntwo", "ts", THEME);

    expect(decorations).toEqual([{ from: 5, to: 8, color: "#00ff00" }]);
  });
});

describe("highlighting edited fences", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mountFence(
    text: string,
    resolveTheme = () => THEME,
    variant: string | boolean = "ts",
  ) {
    const language = typeof variant === "string" ? variant : "ts";
    const nested = variant === true;
    vi.useFakeTimers();
    const highlighter = fakeHighlighter((content) =>
      content.startsWith("x") ? "#ff0000" : undefined,
    );
    const tokenize = vi.spyOn(highlighter, "codeToTokens");
    vi.mocked(getSyntaxHighlighterPromise).mockResolvedValue(highlighter);
    const fence = {
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [{ type: "text", text }],
    };
    const editor = new Editor({
      extensions: [
        StarterKit.configure({ codeBlock: false, trailingNode: false }),
        ComposerCodeBlockExtension,
        nested
          ? codeBlockHighlight({
              name: "nestedCodeHighlight",
              isCode: (node) => node.type.name === "codeBlock",
              language: () => "from-getter",
              nested: true,
              resolveTheme,
            })
          : composerCodeBlockHighlight({ resolveTheme }),
      ],
      content: {
        type: "doc",
        content: nested
          ? [{ type: "bulletList", content: [{ type: "listItem", content: [fence] }] }]
          : [{ type: "codeBlock", attrs: { language }, content: [{ type: "text", text }] }],
      },
    });
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal(
      "MutationObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const plugin = editor.extensionManager.plugins.find((candidate) =>
      (candidate as unknown as { key: string }).key.startsWith(
        nested ? "nestedCodeHighlight" : "composerCodeBlockHighlight",
      ),
    ) as Plugin<DecorationSet>;
    // A headless editor holds no plugins in its state, so give this one its own.
    let state = EditorState.create({ doc: editor.state.doc, plugins: [plugin] });
    // Like a real view, every dispatch updates the plugin's view.
    let pluginView: ReturnType<NonNullable<typeof plugin.spec.view>> | undefined;
    const view = {
      get state() {
        return state;
      },
      dispatch: (transaction: Transaction) => {
        const previous = state;
        state = state.apply(transaction);
        pluginView?.update?.(view, previous);
      },
    } as unknown as EditorView;
    pluginView = plugin.spec.view!(view);
    onTestFinished(() => {
      pluginView?.destroy?.();
      editor.destroy();
    });
    await vi.advanceTimersByTimeAsync(0);
    return {
      tokenize,
      ranges: () =>
        plugin
          .getState(state)!
          .find()
          .map(({ from, to }) => [from, to]),
      edit: async (change: (transaction: Transaction) => Transaction) => {
        view.dispatch(change(state.tr));
        await vi.advanceTimersByTimeAsync(0);
      },
      // Switching drafts builds a fresh doc and plugin list, so the view recreates the plugin view.
      replaceState: async () => {
        pluginView?.destroy?.();
        state = EditorState.create({
          doc: state.schema.nodeFromJSON(state.doc.toJSON()),
          plugins: [plugin],
        });
        pluginView = plugin.spec.view!(view);
        await vi.advanceTimersByTimeAsync(0);
      },
      recreateState: () => {
        state = EditorState.create({ doc: state.doc, plugins: [...state.plugins] });
      },
      colored: () =>
        plugin
          .getState(state)!
          .find()
          .map((decoration) => state.doc.textBetween(decoration.from, decoration.to)),
    };
  }

  it("clips a split token to its fences without coloring the paragraph between them", async () => {
    const fence = await mountFence("x".repeat(6_000));

    await fence.edit((tr) =>
      tr
        .split(3_001)
        .insert(
          3_002,
          tr.doc.type.schema.node("paragraph", null, [tr.doc.type.schema.text("plain")]),
        ),
    );

    expect(fence.tokenize).toHaveBeenCalledTimes(1);
    expect(fence.ranges()).toEqual([
      [1, 3_001],
      [3_010, 6_010],
    ]);
    expect(fence.colored()).toEqual(["x".repeat(3_000), "x".repeat(3_000)]);
  });

  it("keeps colors when a new state holds an already highlighted fence", async () => {
    const fence = await mountFence("x = 1");

    await fence.replaceState();

    expect(fence.colored()).toEqual(["x"]);
  });

  it("highlights a gitignore fence with the ini grammar, as chat does", async () => {
    await mountFence("*.log\n!keep.log", () => THEME, 'gitignore title=".gitignore"');

    expect(vi.mocked(getSyntaxHighlighterPromise)).toHaveBeenLastCalledWith("ini");
  });

  it("keeps colors when the editor state is recreated from the same doc", async () => {
    const fence = await mountFence("x".repeat(3));
    expect(fence.colored()).toEqual(["xxx"]);

    fence.recreateState();

    expect(fence.colored()).toEqual(["xxx"]);
  });

  it("highlights a code node nested in a list item, reading its language through the getter", async () => {
    const fence = await mountFence("x".repeat(3), () => THEME, true);

    expect(vi.mocked(getSyntaxHighlighterPromise)).toHaveBeenLastCalledWith("from-getter");
    expect(fence.colored()).toEqual(["xxx"]);
  });
});
