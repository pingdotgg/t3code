import { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import type { BotTarget, HandoffPlan } from "./sendToBot.logic";
import {
  SendToBotDialogView,
  SendToBotPortProvider,
  SendToBotSelectionArea,
  type HandoffDelivery,
  type SendToBotPort,
} from "./SendToBot";

const ENV = EnvironmentId.make("env-fixture");

const local = (id: string, name: string, extra: Partial<BotTarget> = {}): BotTarget =>
  ({
    kind: "local",
    id: `local:${ENV}:${id}`,
    environmentId: ENV,
    botId: BotId.make(id),
    name,
    botKind: "personal",
    detail: { server: id === "bot-a" ? "Home Mac" : "Laptop" },
    ineligible: null,
    ...extra,
  }) as BotTarget;

const relay = (pubkey: string, name: string, extra: Partial<BotTarget> = {}): BotTarget =>
  ({
    kind: "relay",
    id: `relay:${ENV}:${pubkey}`,
    environmentId: ENV,
    pubkey,
    name,
    botKind: "team",
    detail: { owner: "Fixture Owner", mine: false, host: "abcd1234" },
    ineligible: null,
    ...extra,
  }) as BotTarget;

const HANDOFF = {
  source: {
    area: "Work",
    module: "Tickets",
    itemRef: "#9001",
    title: "Fixture ticket",
    section: "Description",
    links: [],
  },
  selectedText: "Exact   spacing\nkept",
};

function fakePort(
  targets: ReadonlyArray<BotTarget>,
  options: {
    readonly drafts?: Readonly<Record<string, string>>;
    readonly results?: HandoffDelivery[];
  } = {},
) {
  const calls: Array<{ target: string; plan: HandoffPlan; operationId: string }> = [];
  const results = [...(options.results ?? [])];
  const port: SendToBotPort = {
    targets,
    loading: false,
    loadErrors: [],
    readDraft: (target) => (target.kind === "local" ? (options.drafts?.[target.id] ?? "") : null),
    deliver: async (target, plan, operationId) => {
      calls.push({ target: target.id, plan, operationId });
      return results.shift() ?? { ok: true, sent: plan.send !== null };
    },
  };
  return { port, calls };
}

const view = (port: SendToBotPort) => (
  <SendToBotDialogView open onOpenChange={() => {}} handoff={HANDOFF} port={port} />
);

describe("SendToBotDialogView", () => {
  it("sends nothing until a bot is picked and Send is pressed, then sends to that bot's id", async () => {
    const { port, calls } = fakePort([local("bot-a", "Scout"), local("bot-b", "Scout")]);
    await using _ = await render(view(port));
    await expect
      .element(page.getByLabelText("Text to send"))
      .toHaveTextContent("Exact spacing kept");
    await expect.element(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    expect(calls).toEqual([]);

    await expect.element(page.getByText("On Laptop")).toBeVisible();
    await page.getByRole("radio").nth(1).click();
    await page.getByRole("textbox").fill("Summarize this");
    await page.getByRole("button", { name: "Send to Scout" }).click();

    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Sent to Scout. It's open beside Work and starts on it now.");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.target).toBe(`local:${ENV}:bot-b`);
    expect(calls[0]?.plan.send).toContain("Summarize this");
    expect(calls[0]?.plan.send).toContain("```text\nExact   spacing\nkept\n```");
  });

  it("shows why a bot can't be picked and keeps it disabled", async () => {
    const { port } = fakePort([
      local("bot-a", "Off bot", { ineligible: "bot-disabled" }),
      relay("pk-1", "Pending bot", { ineligible: "relay-bot-pending" }),
    ]);
    await using _ = await render(view(port));
    await expect
      .element(page.getByText("Turned off. Turn it on in its settings to send to it."))
      .toBeVisible();
    await expect.element(page.getByText("Waiting for an admin's approval.")).toBeVisible();
    await expect.element(page.getByRole("radio").first()).toBeDisabled();
  });

  it("keeps an existing draft and lets the person add the handoff to it instead of sending", async () => {
    const target = local("bot-a", "Scout");
    const { port, calls } = fakePort([target], { drafts: { [target.id]: "half-written idea" } });
    await using _ = await render(view(port));
    await page.getByRole("radio", { name: /Scout/ }).click();
    await expect.element(page.getByText("Scout already has an unsent draft")).toBeVisible();
    await page.getByText("Don't send yet: add this to the end of my draft").click();
    await page.getByRole("button", { name: "Add to Scout's draft" }).click();

    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent(
        "Added to your draft for Scout. Nothing was sent; review it beside Work and send when ready.",
      );
    expect(calls[0]?.plan.send).toBeNull();
    expect(calls[0]?.plan.draft.startsWith("half-written idea\n\n")).toBe(true);
  });

  it("shows a refused or failed delivery and retries with the same operation id", async () => {
    const { port, calls } = fakePort([local("bot-a", "Helpdesk")], {
      results: [
        {
          ok: false,
          message: "Helpdesk did not get the message: server down",
        },
        { ok: true, sent: true },
      ],
    });
    await using _ = await render(view(port));
    await page.getByRole("radio", { name: /Helpdesk/ }).click();
    await page.getByRole("button", { name: "Send to Helpdesk" }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Helpdesk did not get the message: server down");
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Send to Helpdesk" }).click();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Sent to Helpdesk. It's open beside Work and starts on it now.");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.operationId).toBe(calls[0]?.operationId);
  });

  it("keeps internal-note text from team bots and warns before sending it to my own bot", async () => {
    const { port, calls } = fakePort([
      local("bot-a", "Mine"),
      local("bot-b", "Shared", { botKind: "team" }),
    ]);
    await using _ = await render(
      <SendToBotDialogView
        open
        onOpenChange={() => {}}
        handoff={{ ...HANDOFF, internal: true }}
        port={port}
      />,
    );
    await expect
      .element(page.getByText("Has internal-note text. Only your own bots can get it."))
      .toBeVisible();
    await expect.element(page.getByRole("radio", { name: /Shared/ })).toBeDisabled();
    await page.getByRole("radio", { name: /Mine/ }).click();
    await expect
      .element(page.getByRole("note"))
      .toHaveTextContent(
        "This includes internal notes. They'll stay in Mine's conversation history.",
      );
    await page.getByRole("button", { name: "Send to Mine" }).click();
    await expect.element(page.getByRole("status")).toBeVisible();
    expect(calls.map((call) => call.target)).toEqual([`local:${ENV}:bot-a`]);
  });

  it("adds a whole item's internal notes only for my own bot and says when they're left out", async () => {
    const { port, calls } = fakePort([
      local("bot-a", "Mine"),
      local("bot-b", "Shared", { botKind: "team" }),
    ]);
    const item = {
      ...HANDOFF,
      selectedText: null,
      itemText: "Public replies",
      internalText: "Internal notes (staff only):\nSecret note",
    };
    await using _ = await render(
      <SendToBotDialogView open onOpenChange={() => {}} handoff={item} port={port} />,
    );
    await page.getByRole("radio", { name: /Shared/ }).click();
    await expect
      .element(page.getByText("Internal notes are left out: only your own bots can get them."))
      .toBeVisible();
    await page.getByRole("button", { name: "Send to Shared" }).click();
    await expect.element(page.getByRole("status")).toBeVisible();
    expect(calls[0]?.plan.send).toContain("Public replies");
    expect(calls[0]?.plan.send).not.toContain("Secret note");
  });

  it("sends my own bot a whole item's internal notes, with the warning", async () => {
    const { port, calls } = fakePort([local("bot-a", "Mine")]);
    const item = {
      ...HANDOFF,
      selectedText: null,
      itemText: "Public replies",
      internalText: "Internal notes (staff only):\nSecret note",
    };
    await using _ = await render(
      <SendToBotDialogView open onOpenChange={() => {}} handoff={item} port={port} />,
    );
    await page.getByRole("radio", { name: /Mine/ }).click();
    await expect
      .element(page.getByRole("note"))
      .toHaveTextContent(
        "This includes internal notes. They'll stay in Mine's conversation history.",
      );
    await page.getByRole("button", { name: "Send to Mine" }).click();
    await expect.element(page.getByRole("status")).toBeVisible();
    expect(calls[0]?.plan.send).toContain("Secret note");
  });

  it("says before sending when the text will be cut to fit", async () => {
    const { port, calls } = fakePort([local("bot-a", "Scout")]);
    const long = { ...HANDOFF, selectedText: "y".repeat(20_000) };
    await using _ = await render(
      <SendToBotDialogView open onOpenChange={() => {}} handoff={long} port={port} />,
    );
    await expect
      .element(
        page.getByText(/^Too long for one message: the bot gets the first \d+ of 20000 characters/),
      )
      .toBeVisible();
    await page.getByRole("radio", { name: /Scout/ }).click();
    await page.getByRole("button", { name: "Send to Scout" }).click();
    await expect.element(page.getByRole("status")).toBeVisible();
    expect(calls[0]?.plan.send).toContain("[Cut to fit: the first");
  });

  it("lists Messaging bots with the reason a handoff can't reach them", async () => {
    const { port } = fakePort([
      relay("pk-1", "Helpdesk", { ineligible: "relay-new-conversation" }),
    ]);
    await using _ = await render(view(port));
    await expect
      .element(
        page.getByText(
          "Over Messaging this would continue your old conversation. A handoff always starts a new one; message it from Messaging instead.",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByRole("radio").first()).toBeDisabled();
  });
});

describe("SendToBotSelectionArea", () => {
  it("offers the exact selected text with its section and item context", async () => {
    const { port, calls } = fakePort([local("bot-a", "Scout")]);
    await using _ = await render(
      <SendToBotPortProvider port={port}>
        <SendToBotSelectionArea
          source={{
            area: "Work",
            module: "Tickets",
            itemRef: "TKT-7",
            title: "Fixture",
            links: [],
          }}
          defaultSection="Ticket"
        >
          <p data-bot-handoff-section="Description" style={{ whiteSpace: "pre-wrap" }}>
            {"Before the fixture  passage\n\tindented after."}
          </p>
          <p data-bot-handoff-section="Reply by Fixture Person">Unrelated reply.</p>
        </SendToBotSelectionArea>
      </SendToBotPortProvider>,
    );
    const paragraph = document.querySelector('[data-bot-handoff-section="Description"]')!;
    const text = paragraph.firstChild!;
    const range = document.createRange();
    range.setStart(text, 7);
    range.setEnd(text, 36);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);

    await page.getByRole("toolbar", { name: "Selection actions" }).getByRole("button").click();
    await expect.element(page.getByText("Tickets TKT-7 · Description")).toBeVisible();
    await page.getByRole("radio", { name: /Scout/ }).click();
    await page.getByRole("button", { name: "Send to Scout" }).click();

    await expect.element(page.getByRole("status")).toBeVisible();
    expect(calls[0]?.plan.send).toContain("Section: Description");
    expect(calls[0]?.plan.send).toContain("Work · Tickets TKT-7: Fixture");
    expect(calls[0]?.plan.send).toContain(
      `\`\`\`text\n${paragraph.textContent!.slice(7, 36)}\n\`\`\``,
    );
    expect(paragraph.textContent!.slice(7, 36)).toBe("the fixture  passage\n\tindente");
  });

  it("marks a selection that crosses an internal note, so team bots can't take it", async () => {
    const { port } = fakePort([local("bot-b", "Shared", { botKind: "team" })]);
    await using _ = await render(
      <SendToBotPortProvider port={port}>
        <SendToBotSelectionArea
          source={{
            area: "Work",
            module: "Tickets",
            itemRef: "TKT-8",
            title: "Fixture",
            links: [],
          }}
          defaultSection="Ticket"
        >
          <p data-bot-handoff-section="Description">Start of the description.</p>
          <p data-bot-handoff-section="Internal note" data-bot-handoff-internal="">
            Staff only.
          </p>
          <p data-bot-handoff-section="Reply">End reply.</p>
        </SendToBotSelectionArea>
      </SendToBotPortProvider>,
    );
    const first = document.querySelector('[data-bot-handoff-section="Description"]')!.firstChild!;
    const last = document.querySelector('[data-bot-handoff-section="Reply"]')!.firstChild!;
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(last, 3);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);

    await page.getByRole("toolbar", { name: "Selection actions" }).getByRole("button").click();
    await expect.element(page.getByRole("radio", { name: /Shared/ })).toBeDisabled();
  });
});
