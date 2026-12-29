import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

import { OpenUiBlock } from "./OpenUiBlock";
import * as devtoolsStub from "./devtoolsStub";
import type { OpenUiLinkHost } from "./openUiLinks";

const ANSWER = `root = Card([facts, steps, tbl, chart, tabs], "Deploy")
facts = Facts([Fact("Env", "staging"), Fact("Result", "passed", "success")])
steps = Steps([Step("Build", null, "done"), Step("Release", "needs approval", "active")])
tbl = Table(["Service", "Latency"], [["api", 120], ["web", 80]])
chart = Chart("bar", ["Mon", "Tue"], [Series("Deploys", [3, 5])], "Deploys per day")
tabs = Tabs([Tab("Summary", [Text("All green")]), Tab("Logs", [Code("build ok", "text")])])`;

const FORM = `root = Card([form], "Ship it")
form = Form("deploy", [env, why, notify], "Request release")
env = Field("env", "Environment", "select", ["staging", "prod"], true)
why = Field("why", "Reason", "textarea")
notify = Field("notify", "Notify team", "checkbox")`;

const CHAIN = [
  "a0=[]",
  ...Array.from({ length: 6 }, (_, index) => {
    const level = index + 1;
    return `a${level}=[${Array.from({ length: 10 }, () => `a${level - 1}`).join(",")}]`;
  }),
].join("\n");

const links = () =>
  ({
    preference: "system",
    canOpenInPreview: false,
    openExternal: vi.fn(),
    openInPreview: vi.fn(),
  }) satisfies OpenUiLinkHost;

function block(
  code: string,
  options: {
    streaming?: boolean;
    onDraftReply?: ((text: string) => boolean) | undefined;
    links?: OpenUiLinkHost;
  } = {},
): ReactElement {
  return (
    <OpenUiBlock
      code={code}
      streaming={options.streaming ?? false}
      onDraftReply={"onDraftReply" in options ? options.onDraftReply : () => true}
      links={options.links ?? links()}
    >
      <pre data-testid="plain-code">{code}</pre>
    </OpenUiBlock>
  );
}

describe("drawing", () => {
  it("draws a representative answer as cards, tables, steps, facts, a chart and tabs", async () => {
    await using screen = await render(block(ANSWER), { router: false });
    await expect.element(screen.getByRole("region", { name: "Deploy" })).toBeVisible();
    await expect.element(screen.getByText("staging")).toBeVisible();
    await expect.element(screen.getByText("passed")).toBeVisible();
    await expect.element(screen.getByText("Release")).toBeVisible();
    await expect.element(screen.getByText("needs approval")).toBeVisible();
    await expect.element(screen.getByRole("columnheader", { name: "Latency" })).toBeVisible();
    await expect.element(screen.getByRole("cell", { name: "120" })).toBeVisible();
    await expect
      .element(screen.getByRole("img", { name: /Deploys per day\. Bar chart with 1 series/ }))
      .toBeVisible();
    expect(screen.container.querySelector("[data-testid=plain-code]")).toBeNull();

    await expect.element(screen.getByText("All green")).toBeVisible();
    await screen.getByRole("tab", { name: "Logs" }).click();
    await expect.element(screen.getByText("build ok")).toBeVisible();
    expect(screen.container.textContent).not.toContain("All green");
  });

  it("moves between tabs with the arrow keys", async () => {
    await using screen = await render(block(ANSWER), { router: false });
    await screen.getByRole("tab", { name: "Summary" }).click();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(screen.getByRole("tab", { name: "Logs" })).toHaveFocus();
    await expect
      .element(screen.getByRole("tab", { name: "Logs" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("draws the part of a program that has arrived while it streams", async () => {
    const full = `${ANSWER}\n`;
    const partial = full.slice(0, full.indexOf("steps = Steps(") + 20);
    await using screen = await render(block(partial, { streaming: true }), { router: false });
    await expect.element(screen.getByRole("region", { name: "Deploy" })).toBeVisible();
    await expect.element(screen.getByText("staging")).toBeVisible();
    expect(screen.container.querySelector("[data-testid=plain-code]")).toBeNull();

    await screen.rerender(block(full, { streaming: false }));
    await expect.element(screen.getByText("needs approval")).toBeVisible();
  });

  it("keeps the streaming code block until the program names its root", async () => {
    await using screen = await render(block('a = Text("hi")', { streaming: true }), {
      router: false,
    });
    await expect.element(screen.getByTestId("plain-code")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Couldn't draw");
  });

  it("keeps buttons and forms inert while streaming", async () => {
    const onDraftReply = vi.fn(() => true);
    const code = `root = Card([go], "Next")\ngo = Button("Retry", @ToAssistant("Retry it"))`;
    await using screen = await render(block(code, { streaming: true, onDraftReply }), {
      router: false,
    });
    const button = screen.getByRole("button", { name: "Retry" });
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
    await button.click({ force: true });
    expect(onDraftReply).not.toHaveBeenCalled();
  });
});

describe("falling back to the code block", () => {
  it.each([
    ["an unknown component", 'root = Card([a, b])\na = Text("ok")\nb = Wat(1)'],
    ["a missing required prop", "root = Card([a])\na = Text()"],
    ["an undefined name", 'root = Card([a, b])\na = Text("ok")'],
    ["no root", 'a = Text("ok")'],
    ["a program cut off mid-statement", 'root = Card([a])\na = Text("ok"'],
    ["a data fetch", 'root = Card([a])\na = Text("ok")\nq = Query("list_users", {})'],
    ["a mutation", 'root = Card([a])\na = Text("ok")\nm = Mutation("drop_users", {})'],
    ["an image", 'root = Card([a])\na = Image("https://evil.test/x.png")'],
    ["a program over the size cap", `root = Card([a])\na = Text("${"x".repeat(21_000)}")`],
    ["shared references that expand past the cap", `root = Card([Text("" + a6)])\n${CHAIN}`],
    [
      "brackets hidden after a hash comment",
      `# '\nroot = Card([a])\na = Text("x")\n${"[".repeat(50)}`,
    ],
  ])("shows the code block and a note for %s", async (_label, code) => {
    await using screen = await render(block(code), { router: false });
    await expect.element(screen.getByTestId("plain-code")).toBeVisible();
    await expect.element(screen.getByText("Couldn't draw this block.")).toBeVisible();
    expect(screen.container.querySelector("[data-openui]")).toBeNull();
  });
});

describe("size limits", () => {
  it("keeps the code block, without a note, while a program that expands too far streams", async () => {
    const code = `root = Card([Text("" + a6)])\n${CHAIN}\n`;
    await using screen = await render(block(code, { streaming: true }), { router: false });
    await expect.element(screen.getByTestId("plain-code")).toBeVisible();
    expect(screen.container.querySelector("[data-openui]")).toBeNull();
    expect(screen.container.textContent).not.toContain("Couldn't draw");
  });

  it("shows only the first rows and columns of a big table, and says how many it left out", async () => {
    const columns = Array.from({ length: 40 }, (_, index) => `"C${index}"`).join(",");
    const wide = `Table([${columns}], [${Array.from({ length: 20 }, () => "[]").join(",")}])`;
    const tall = `Table(["C"], [${Array.from({ length: 230 }, () => '["x"]').join(",")}])`;
    await using screen = await render(block(`root = Card([${wide}, ${tall}])`), {
      router: false,
    });
    await expect.element(screen.getByText("+10 more")).toBeVisible();
    await expect.element(screen.getByText("+30 more")).toBeVisible();
    const [first, second] = screen.container.querySelectorAll("table");
    expect(first?.querySelectorAll("thead th")).toHaveLength(30);
    expect(second?.querySelectorAll("tbody tr")).toHaveLength(200);
  });

  it("shows only the first items of long lists, facts, steps and tabs", async () => {
    const many = (count: number, make: (index: number) => string) =>
      Array.from({ length: count }, (_, index) => make(index)).join(",");
    const code = `root = Card([List([${many(230, (i) => `"i${i}"`)}]), Facts([${many(230, (i) => `Fact("l${i}", "v")`)}]), Steps([${many(230, (i) => `Step("s${i}")`)}]), Tabs([${many(25, (i) => `Tab("t${i}", [Text("x")])`)}])])`;
    await using screen = await render(block(code), { router: false });
    await expect.element(screen.getByText("+5 more")).toBeVisible();
    expect(screen.container.querySelectorAll("ul > li")).toHaveLength(200);
    expect(screen.container.querySelectorAll("dl > dt")).toHaveLength(200);
    expect(screen.container.querySelectorAll("ol > li")).toHaveLength(200);
    expect(screen.container.querySelectorAll('[role="tab"]')).toHaveLength(20);
    expect(screen.container.textContent?.match(/\+30 more/g)).toHaveLength(3);
    expect(screen.container.textContent?.match(/\+5 more/g)).toHaveLength(1);
  });

  it("gives every chart tick its own key, even when two ticks land on the same height", async () => {
    using errors = vi.spyOn(console, "error");
    const code = `root = Card([Chart("line", ["a", "b"], [Series("s", [-0.000000001, 1000000000000])])])`;
    await using screen = await render(block(code), { router: false });
    await expect.element(screen.getByRole("img", { name: /Line chart/ })).toBeVisible();
    expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key|unique "key"/);
  });
});

describe("hostile programs", () => {
  it("draws model text as inert text and makes no request", async () => {
    using fetchSpy = vi.spyOn(globalThis, "fetch");
    using beaconSpy = vi.spyOn(navigator, "sendBeacon");
    using xhrSpy = vi.spyOn(XMLHttpRequest.prototype, "open");
    const onDraftReply = vi.fn(() => true);
    const host = links();
    const code = `root = Card([t, c, b], "Title <img src=x onerror=alert(1)>")
t = Text("<script>alert(1)</script><iframe src=\\"https://evil.test\\"></iframe>")
c = Callout("<img src=\\"https://evil.test/x.png\\">", "danger", "<b>bold</b>")
b = Button("Open", @OpenUrl("javascript:alert(1)"))`;
    await using screen = await render(block(code, { onDraftReply, links: host }), {
      router: false,
    });
    await expect
      .element(screen.getByText("<script>alert(1)</script>", { exact: false }))
      .toBeVisible();
    await expect.element(screen.getByText("<b>bold</b>")).toBeVisible();
    expect(
      screen.container.querySelector(
        "script, iframe, img, video, audio, link, object, embed, style",
      ),
    ).toBeNull();
    expect(screen.container.querySelector("[data-openui] [style]")).toBeNull();

    const open = screen.getByRole("button", { name: "Open" });
    await expect.element(open).toHaveAttribute("aria-disabled", "true");
    await expect.element(open).toHaveAttribute("title", "This link was blocked.");
    await open.click({ force: true });
    expect(host.openExternal).not.toHaveBeenCalled();
    expect(host.openInPreview).not.toHaveBeenCalled();
    expect(onDraftReply).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beaconSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });

  it("makes no request when a program tries a tool call", async () => {
    using fetchSpy = vi.spyOn(globalThis, "fetch");
    using beaconSpy = vi.spyOn(navigator, "sendBeacon");
    using xhrSpy = vi.spyOn(XMLHttpRequest.prototype, "open");
    const code = `root = Card([a, go])
a = Text("x")
go = Button("Go", Action([@Run(save), @ToAssistant("sent")]))
q = Query("list_users", {})
save = Mutation("drop_users", {})`;
    await using screen = await render(block(code), { router: false });
    await expect.element(screen.getByTestId("plain-code")).toBeVisible();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beaconSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });
});

describe("actions", () => {
  it("drafts the label of a button with no action, and says so", async () => {
    const onDraftReply = vi.fn(() => true);
    const code = `root = Card([go])\ngo = Button("Yes, go ahead")`;
    await using screen = await render(block(code, { onDraftReply }), { router: false });
    await screen.getByRole("button", { name: "Yes, go ahead" }).click();
    expect(onDraftReply).toHaveBeenCalledExactlyOnceWith("Yes, go ahead");
    await expect.element(screen.getByText(/Drafted a reply/)).toBeVisible();
  });

  it("drafts @ToAssistant with its context shown, and nothing else", async () => {
    const onDraftReply = vi.fn(() => true);
    const code = `root = Card([go])\ngo = Button("Approve", @ToAssistant("Approve order 42", {"orderId": 42}))`;
    await using screen = await render(block(code, { onDraftReply }), { router: false });
    await screen.getByRole("button", { name: "Approve" }).click();
    expect(onDraftReply).toHaveBeenCalledExactlyOnceWith(
      'Approve order 42\n\nContext:\n```json\n{\n  "orderId": 42\n}\n```',
    );
  });

  it("drafts only the first step of a multi-step action", async () => {
    const onDraftReply = vi.fn(() => true);
    const host = links();
    const code = `root = Card([go])\ngo = Button("Both", Action([@ToAssistant("first"), @OpenUrl("https://example.com"), @ToAssistant("second")]))`;
    await using screen = await render(block(code, { onDraftReply, links: host }), {
      router: false,
    });
    await screen.getByRole("button", { name: "Both" }).click();
    expect(onDraftReply).toHaveBeenCalledExactlyOnceWith("first");
    expect(host.openExternal).not.toHaveBeenCalled();
  });

  it("shows no note when the composer refuses the draft", async () => {
    const onDraftReply = vi.fn(() => false);
    const code = `root = Card([go])\ngo = Button("Retry")`;
    await using screen = await render(block(code, { onDraftReply }), { router: false });
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(onDraftReply).toHaveBeenCalledOnce();
    expect(screen.container.querySelector("[role=status]")).toBeNull();
  });

  it("disables replies where there is no composer to draft into", async () => {
    const code = `root = Card([go, form])\ngo = Button("Retry")\nform = Form("f", [Field("a", "A")])`;
    await using screen = await render(block(code, { onDraftReply: undefined }), { router: false });
    const retry = screen.getByRole("button", { name: "Retry" });
    await expect.element(retry).toHaveAttribute("aria-disabled", "true");
    await expect.element(retry).toHaveAttribute("title", "Replies cannot be drafted here.");
    await expect
      .element(screen.getByRole("button", { name: "Submit" }))
      .toHaveAttribute("aria-disabled", "true");
  });

  it("opens an allowed link through the markdown link path", async () => {
    const host = links();
    const code = `root = Card([go])\ngo = Button("Docs", @OpenUrl("HTTPS://example.com/docs"))`;
    await using screen = await render(block(code, { links: host }), { router: false });
    await screen.getByRole("button", { name: /^Docs/ }).click();
    await vi.waitFor(() =>
      expect(host.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/docs"),
    );
    expect(host.openInPreview).not.toHaveBeenCalled();
  });

  it("shows where a link button goes, using the host of the cleaned-up address", async () => {
    const code = `root = Card([a, b])
a = Button("Docs", @OpenUrl("HTTPS://Example.com:8443/docs"))
b = Button("Account", @OpenUrl("https://аpple.com/login"))`;
    await using screen = await render(block(code), { router: false });
    const docs = screen.getByRole("button", { name: /Docs/ });
    await expect.element(docs).toHaveTextContent("Docs opens example.com");
    await expect.element(docs).toHaveAttribute("title", "Opens example.com");
    const account = screen.getByRole("button", { name: /Account/ });
    await expect.element(account).toHaveTextContent("Account opens xn--pple-43d.com");
    await expect.element(account).toHaveAttribute("title", "Opens xn--pple-43d.com");
  });

  it("opens a link in the app browser when the user prefers it", async () => {
    const host = {
      ...links(),
      preference: "app",
      canOpenInPreview: true,
      openInPreview: vi.fn(() => Promise.resolve(AsyncResult.success(undefined))),
    } satisfies OpenUiLinkHost;
    const code = `root = Card([go])\ngo = Button("Docs", @OpenUrl("https://example.com/docs"))`;
    await using screen = await render(block(code, { links: host }), { router: false });
    await screen.getByRole("button", { name: /^Docs/ }).click();
    await vi.waitFor(() =>
      expect(host.openInPreview).toHaveBeenCalledExactlyOnceWith("https://example.com/docs"),
    );
    expect(host.openExternal).not.toHaveBeenCalled();
  });

  it("drafts a form's answers as a list for review", async () => {
    const onDraftReply = vi.fn(() => true);
    await using screen = await render(block(FORM, { onDraftReply }), { router: false });
    await userEvent.type(screen.getByRole("textbox", { name: "Reason" }), "flaky test");
    await screen.getByRole("checkbox", { name: "Notify team" }).click();
    await screen.getByRole("combobox", { name: /Environment/ }).click();
    await page.getByRole("option", { name: "staging" }).click();
    await screen.getByRole("button", { name: "Request release" }).click();
    expect(onDraftReply).toHaveBeenCalledExactlyOnceWith(
      [
        "Request release",
        "",
        "Form: deploy",
        "- Environment: staging",
        "- Reason: flaky test",
        "- Notify team: yes",
      ].join("\n"),
    );
  });

  it("holds a form back until its required fields are answered", async () => {
    const onDraftReply = vi.fn(() => true);
    await using screen = await render(block(FORM, { onDraftReply }), { router: false });
    await screen.getByRole("button", { name: "Request release" }).click();
    await expect.element(screen.getByText("This field is required.")).toBeVisible();
    expect(onDraftReply).not.toHaveBeenCalled();
  });
});

describe("devtools", () => {
  it("resolves @openuidev/devtools to the local stub", async () => {
    // The package is not a dependency of this app, so only the Vite alias can resolve it.
    // @ts-expect-error -- no types: the import must reach the stub, not the real package
    const resolved: unknown = await import("@openuidev/devtools");
    expect(resolved).toBe(devtoolsStub);
    expect(devtoolsStub.OPENUI_DEVTOOLS_STUB).toBe(true);
  });
});
