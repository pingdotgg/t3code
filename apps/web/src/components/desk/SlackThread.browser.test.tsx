import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { WorkspaceTitlebarControls } from "../chat/PanelLayoutControls";
import { SlackColumn } from "./DeskPanel";

it("opens the selected Slack history, closes it and switches cards without navigating the hour", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1070, 560);
  const submissions: FormData[] = [];
  const reactions: FormData[] = [];
  using requests = vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "POST") {
      if (!(init.body instanceof FormData)) throw new Error("Missing draft");
      if (input === "/desk-api/slack/reaction") {
        reactions.push(init.body);
        if (reactions.length === 2) return new Response(null, { status: 502 });
        return Response.json(
          reactions.length === 1
            ? [{ name: "eyes", count: 1, mine: false }]
            : [
                { name: "eyes", count: 1, mine: false },
                { name: "heart", count: 1, mine: true },
              ],
        );
      }
      submissions.push(init.body);
      return new Response(null, { status: submissions.length === 1 ? 502 : 204 });
    }
    const params = new URL(String(input), location.origin).searchParams;
    const id = params.get("id");
    if (id === "missing") return new Response(null, { status: 502 });
    return Response.json({
      channelName: "team",
      users: { U1: { name: "Ada" }, U2: { name: "Mina" } },
      hasOlder: false,
      messages: [
        {
          ts: "100.0",
          user: "U1",
          text: "&gt; Can you check the *quote* that expired after the deposit landed?",
          reactions: [],
        },
        {
          ts: "201.0",
          user: "U2",
          text: "Reply " + id,
          reactions: [{ name: "eyes", count: 2, mine: true }],
        },
      ],
    });
  });
  const navigate = vi.fn();
  const items = ["first", "second", "missing"].map((id) => ({
    id,
    title: "Question " + id,
    channelName: "team",
    sender: {
      name: id === "first" ? "Ada Winters" : "Mina",
    },
    reason: "Slack",
    channel: "C1",
    threadTs: "100.0",
  }));
  await using screen = await render(
    <>
      <WorkspaceTitlebarControls
        showMaximizeControl
        rightPanelOpen
        animationsActive={false}
        maximized={false}
        onToggleMaximized={() => {}}
        maximizeShortcutLabel={null}
      >
        <button type="button">Panel</button>
      </WorkspaceTitlebarControls>
      <SlackColumn
        isSlack
        result={{ show: true, threadId: "slack-hour", items }}
        onOpen={navigate}
      />
    </>,
  );
  await expect.element(screen.getByText("Ada Winters")).toBeVisible();
  expect(screen.getByText("#team").all()).toHaveLength(3);
  await screen.getByText("Question first").click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("Reply first")).toBeVisible();
  await expect.element(dialog.getByRole("heading", { name: "#team", exact: true })).toBeVisible();
  const controls = document.querySelector("[data-workspace-titlebar-controls]")!;
  const viewportLayer = dialog.element().closest('[data-slot="sheet-viewport"]')!;
  expect(Number(getComputedStyle(viewportLayer).zIndex)).toBeGreaterThan(
    Number(getComputedStyle(controls).zIndex),
  );
  expect(dialog.getByText(/expired after the deposit landed/).all()).toHaveLength(1);
  await expect.element(dialog.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  expect(
    dialog
      .getByText(/expired after the deposit landed/)
      .element()
      .closest("blockquote"),
  ).toBeTruthy();
  const eyes = dialog.getByRole("button", { name: "eyes 2" });
  await expect.element(eyes).toHaveAttribute("aria-pressed", "true");
  await eyes.click();
  const remaining = dialog.getByRole("button", { name: "eyes 1" });
  await expect.element(remaining).toHaveAttribute("aria-pressed", "false");
  expect(reactions[0]?.get("ts")).toBe("201.0");
  expect(reactions[0]?.get("action")).toBe("remove");
  await remaining.click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  await expect.element(remaining).toHaveAttribute("aria-pressed", "false");
  const reply = dialog.getByText("Reply first").element().closest("article")!;
  await page.elementLocator(reply).getByRole("button", { name: "Add reaction" }).click();
  await expect.element(page.getByRole("button", { name: "heart", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "heart", exact: true }).click();
  await expect
    .element(dialog.getByRole("button", { name: "heart 1" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(reactions[2]?.get("action")).toBe("add");
  expect(reactions[2]?.get("name")).toBe("heart");
  const editor = dialog.getByRole("textbox", { name: "Message #team" });
  await editor.click();
  await userEvent.keyboard("Draft ");
  await dialog.getByRole("button", { name: "Bold", exact: true }).click();
  await userEvent.keyboard("only");
  await expect.element(editor).toHaveTextContent("Draft only");
  expect(editor.element().querySelector("strong")?.textContent).toBe("only");
  await dialog.getByRole("button", { name: "Quote", exact: true }).click();
  expect(editor.element().querySelector("blockquote")?.textContent).toBe("Draft only");
  await dialog.getByRole("button", { name: "Toggle formatting" }).click();
  await expect.element(dialog.getByRole("toolbar")).not.toBeInTheDocument();
  await dialog.getByRole("button", { name: "Toggle formatting" }).click();
  await expect.element(dialog.getByRole("toolbar")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await screen.getByText("Question second").click();
  await expect.element(dialog.getByText("Reply second")).toBeVisible();
  await expect.element(dialog.getByText("Reply first")).not.toBeInTheDocument();
  await expect.element(editor).not.toHaveTextContent("Draft only");
  await dialog.getByRole("button", { name: "Close" }).click();
  await screen.getByText("Question first").click();
  await expect.element(editor).toHaveTextContent("Draft only");
  expect(submissions).toHaveLength(0);
  const upload = page.elementLocator(dialog.element().querySelector('input[type="file"]')!);
  await upload.upload(new File(["example"], "note.txt", { type: "text/plain" }));
  const send = dialog.getByRole("button", { name: "Send", exact: true });
  await send.click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  expect(submissions[0]?.get("id")).toBe("first");
  await expect.element(dialog.getByText("note.txt")).toBeVisible();
  await expect.element(editor).toHaveTextContent("Draft only");
  await send.click();
  await expect.element(send).toBeDisabled();
  await expect.element(editor).not.toHaveTextContent("Draft only");
  expect(submissions).toHaveLength(2);
  expect(submissions[1]?.get("file")).toMatchObject({ name: "note.txt" });
  await expect.element(dialog.getByText("note.txt")).not.toBeInTheDocument();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await screen.getByText("Question missing").click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  await expect.element(dialog.getByText("Reply second")).not.toBeInTheDocument();
  const viewport = document.querySelector('[data-slot="sheet-viewport"]')!;
  await page.elementLocator(viewport).click({ position: { x: 10, y: 100 } });
  await expect.element(dialog).not.toBeInTheDocument();
  expect(navigate).not.toHaveBeenCalled();
  expect(requests).toHaveBeenCalled();
});

it("rates an ask on the card, finishes it in the thread and reverses a rejection without a Slack write", async () => {
  const actions: string[] = [];
  const states = [
    { status: "active", rating: "valuable" },
    { status: "active", rating: "valuable", note: "My decision" },
    { status: "done", rating: "valuable", note: "My decision" },
    { status: "active", rating: "valuable", note: "My decision" },
    { status: "rejected", rating: "irrelevant" },
    { status: "active", rating: "valuable", note: "My decision" },
    { status: "active", rating: null },
  ];
  using requests = vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    if (init?.method !== "POST")
      return Response.json({
        channelName: "launch",
        users: { U1: { name: "Ada Winters" } },
        messages: [
          {
            ts: "101.0",
            user: "U1",
            text: "Could you review the launch plan before Friday?",
            reactions: [],
          },
        ],
        hasOlder: false,
      });
    if (input !== "/desk-api/slack/feedback" || !(init.body instanceof FormData))
      throw new Error("Unexpected write");
    const form = init.body;
    expect(form.get("id")).toBe("item");
    expect(form.get("messageTs")).toBe("101.0");
    expect(form.get("version")).toBe(String(actions.length));
    if (form.get("action") === "note") expect(form.get("note")).toBe("My decision");
    const next = states[actions.length];
    if (!next) return new Response(null, { status: 409 });
    actions.push(String(form.get("action")));
    return Response.json({ note: "", ...next, version: actions.length });
  });
  const item = {
    id: "item",
    title: "Could you review the launch plan before Friday?",
    watch: "context" as const,
    reason: "Planning or launch",
    sender: { name: "Ada Winters" },
    channelName: "launch",
    channel: "C1",
    threadTs: "100.0",
    messageTs: "101.0",
  };
  await using screen = await render(
    <div className="flex w-64 flex-col gap-2 p-2">
      <SlackColumn
        isSlack
        result={{ show: true, threadId: "slack-hour", items: [item] }}
        onOpen={vi.fn()}
      />
    </div>,
  );
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  const thread = page.getByRole("dialog");
  await expect.element(screen.getByText("Planning or launch")).toBeVisible();
  const valuable = button("Valuable");
  await valuable.click();
  await expect.element(valuable).toHaveAttribute("aria-pressed", "true");
  await screen.getByText(item.title).click();
  await expect
    .element(thread.getByRole("button", { name: "Valuable" }))
    .toHaveAttribute("aria-pressed", "true");
  await thread.getByRole("button", { name: "Feedback note" }).click();
  await thread.getByRole("textbox", { name: "Private feedback note" }).fill("My decision");
  await thread.getByRole("button", { name: "Save note" }).click();
  await thread.getByRole("button", { name: "Done", exact: true }).click();
  await expect.element(thread).not.toBeInTheDocument();
  await expect.element(screen.getByText("Nothing needs you")).toBeVisible();
  await screen.getByText("Cleared (1)").click();
  await button("Restore").click();
  await expect.element(valuable).toHaveAttribute("aria-pressed", "true");
  await button("Not relevant").click();
  await expect.element(button("Undo")).toBeVisible();
  await button("Undo").click();
  await expect.element(valuable).toHaveAttribute("aria-pressed", "true");
  await valuable.click();
  await expect.element(valuable).toHaveAttribute("aria-pressed", "false");
  await button("Done").click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(screen.getByText(item.title)).toBeVisible();
  expect(actions).toEqual(["valuable", "note", "done", "restore", "reject", "undo", "clear"]);
  expect(
    requests.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url),
  ).toEqual(Array(8).fill("/desk-api/slack/feedback"));
});
