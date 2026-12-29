import { createParser } from "@openuidev/lang-core";
import { describe, expect, it } from "vite-plus/test";

import {
  createHubOpenUiLibrary,
  HUB_OPENUI_COMPONENT_NAMES,
  HUB_OPENUI_PROPS,
  HUB_OPENUI_ROOT,
  hubOpenUiPromptLibrary,
  type HubOpenUiComponentName,
} from "./library.ts";

describe("Hub OpenUI library", () => {
  it("offers exactly the components it names, rooted at a Card", () => {
    expect(Object.keys(hubOpenUiPromptLibrary.components).toSorted()).toEqual(
      [...HUB_OPENUI_COMPONENT_NAMES].toSorted(),
    );
    expect(Object.keys(HUB_OPENUI_PROPS).toSorted()).toEqual(
      [...HUB_OPENUI_COMPONENT_NAMES].toSorted(),
    );
    expect(hubOpenUiPromptLibrary.root).toBe(HUB_OPENUI_ROOT);
    expect(Object.keys(hubOpenUiPromptLibrary.toSpec().components).toSorted()).toEqual(
      [...HUB_OPENUI_COMPONENT_NAMES].toSorted(),
    );
  });

  it("hands each renderer to its own component, and refuses a map with one missing", () => {
    const renderers = Object.fromEntries(
      HUB_OPENUI_COMPONENT_NAMES.map((name) => [name, Symbol(name)]),
    ) as { [K in HubOpenUiComponentName]: symbol };
    const library = createHubOpenUiLibrary(renderers);
    for (const name of HUB_OPENUI_COMPONENT_NAMES) {
      expect(library.components[name]?.component).toBe(renderers[name]);
    }

    const { Card: _card, ...withoutCard } = renderers;
    // @ts-expect-error a client must draw every component a model is taught
    createHubOpenUiLibrary(withoutCard);
  });

  it("parses a program of every component, against the library the prompt is written from", () => {
    const parser = createParser(hubOpenUiPromptLibrary.toJSONSchema());
    const { meta, root } = parser.parse(
      [
        'root = Card([text, list, table, facts, steps, callout, chart, code, tabs, form, retry, docs], "All")',
        'text = Text("Hello", "muted")',
        'list = List(["a", "b"], true)',
        'table = Table(["Name", "Count"], [["x", 1], ["y", null]])',
        'facts = Facts([Fact("Env", "staging", "info")])',
        'steps = Steps([Step("Build", "ok", "done")])',
        'callout = Callout("Careful", "warning", "Heads up")',
        'chart = Chart("bar", ["a", "b"], [Series("n", [1, 2])], "Counts")',
        'code = Code("echo hi", "bash")',
        'tabs = Tabs([Tab("One", [Text("inside")])])',
        'form = Form("ask", [Field("who", "Who", "select", ["a", "b"], true)], "Send")',
        'retry = Button("Retry", @ToAssistant("Retry the deploy"))',
        'docs = Button("Docs", @OpenUrl("https://example.com"))',
      ].join("\n"),
    );
    expect(meta.errors).toEqual([]);
    expect(meta.unresolved).toEqual([]);
    expect(meta.orphaned).toEqual([]);
    expect(root).not.toBeNull();
  });
});
