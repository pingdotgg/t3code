import { buildKinFeedRows } from "@t3tools/client-runtime/kin/kinChatFeed";
import { KIN_CARD_REREAD_COPY } from "@t3tools/client-runtime/kin/kinChoicePresentation";
import { makeKinFixtureMessages } from "@t3tools/client-runtime/kin/kinChatFixtures";
import {
  EnvironmentId,
  KinMessageId,
  KinPersonId,
  type KinMessage,
  type KinWidget,
  type KinWidgetsActInput,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { KinMessageRow } from "./KinMessageRows";

const state = vi.hoisted(() => ({
  /** What `kin.asks.get` gives this reader, by ask id; any other id is a line. */
  asks: new Map<string, unknown>(),
  reads: [] as Array<string>,
  acted: [] as Array<KinWidgetsActInput>,
  /** How each tap is answered, in order: a refusal in the host's words, or none for done. */
  refusals: [] as Array<string>,
}));

vi.mock(import("~/state/use-atom-command"), async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: (() => async (value: { readonly input: KinWidgetsActInput }) => {
      state.acted.push(value.input);
      const refused = state.refusals.shift();
      if (refused === undefined) return AsyncResult.success({});
      const { Cause } = await import("effect");
      const { KinChatError } = await import("@t3tools/contracts");
      return AsyncResult.failure(
        Cause.fail(new KinChatError({ reason: "widget_changed", message: refused })),
      );
    }) as never,
  };
});
vi.mock(import("./kinClient"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const people = Atom.make(
    AsyncResult.success({ people: [{ personId: "zoya", displayName: "Zoya Sheikh" }] }),
  );
  const cards = new Map<string, Atom.Atom<unknown>>();
  return {
    ...actual,
    kinClient: {
      ...actual.kinClient,
      widgetAction: { label: "kin:widget:act", permissionAtom: () => allowed },
      people: () => people,
      askCard: (target: { readonly input: { readonly askId: string } }) => {
        const id = target.input.askId;
        const key = JSON.stringify(target.input);
        const card =
          cards.get(key) ??
          Atom.make(() => {
            state.reads.push(id);
            const ask = state.asks.get(id);
            return AsyncResult.success(
              ask === undefined ? { kind: "line" } : { kind: "card", ask },
            );
          });
        cards.set(key, card);
        return card;
      },
    },
  } as never;
});
vi.mock(import("../connection/catalog"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: { catalogValueAtom: Atom.make({ isReady: false, entries: new Map() }) },
  } as never;
});
vi.mock(import("./useKinOwnerLevel"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinOwnerLevelKnown: () => false,
}));

// Ambermill, invented: Zoya's morning page, as Kin writes it at 08:00 her time.
const zoya = KinPersonId.make("ambermill-zoya");
const page8 = {
  ...makeKinFixtureMessages(1)[0]!,
  messageId: KinMessageId.make("kin-holder-morning-1"),
  author: { _tag: "system" },
  kind: "system",
  form: "brief",
  widgetId: null,
  createdAt: new Date(2026, 10, 23, 8).toISOString(),
  body: [
    "Clients:",
    "- Follow-ups today: 1.",
    "- Corran rollout for Corran Tiles has no next step.",
    "",
    "Coming up:",
    "- Juniper launch for Juniper Loom is expected by Mon 23 Nov.",
  ].join("\n"),
} as const;

describe("Kin's morning page in a chat", () => {
  it("reads Good morning, Zoya over real headings and lists, never ## or hyphens", async () => {
    const [row] = buildKinFeedRows(
      [page8],
      { personId: zoya, agentNames: new Map() },
      new Set(),
    ).filter((one) => one.type === "message");
    expect(row?.type).toBe("message");
    if (row?.type !== "message") return;
    await using _screen = await render(
      <KinMessageRow
        row={row}
        head={null}
        direct
        widget={undefined}
        environmentId={EnvironmentId.make("env-1")}
        orgId="ambermill"
        viewerPersonId={zoya}
        heldFor={null}
        reactions={[]}
        onReact={null}
        previewKey="page"
        firstName="Zoya"
        connected
      />,
    );
    await expect
      .element(page.getByRole("heading", { level: 2, name: "Good morning, Zoya" }))
      .toBeVisible();
    expect(
      page
        .getByRole("heading", { level: 3 })
        .elements()
        .map((heading) => heading.textContent),
    ).toEqual(["Clients", "Coming up"]);
    await expect
      .element(
        page
          .getByRole("listitem")
          .filter({ hasText: "Corran rollout for Corran Tiles has no next step." }),
      )
      .toBeVisible();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("##");
    expect(text).not.toContain("- Corran");
    expect(text).not.toContain("Clients:");
  });
});

// Juniper Cold Chain's dispatch group: Dispatch asked Zoya privately; the group sees one line.
describe("a private ask's line in a group chat", () => {
  const zoyaId = KinPersonId.make("zoya");
  const arjunId = KinPersonId.make("arjun");
  const LINE = "Dispatch asked Zoya a question. The card is in Zoya's chat with Dispatch.";
  const line: KinMessage = {
    ...makeKinFixtureMessages(1)[0]!,
    messageId: KinMessageId.make("dispatch-line-9"),
    kind: "text",
    widgetId: null,
    body: LINE,
    askRef: { askId: "ask-9", personId: zoyaId },
  } as KinMessage;
  const card = {
    orgId: "juniper",
    chatId: "dispatch-zoya",
    widgetId: "choice:ask-9",
    messageId: "zoya-9",
    widgetClass: "native",
    type: "choice",
    revision: 4,
    state: {
      question: "Can you take the Pune cold run tomorrow?",
      detail: null,
      options: [
        { optionId: "take", label: "I'll take it" },
        { optionId: "cant", label: "I can't" },
      ],
      askId: "ask-9",
      untilAnswered: true,
      addressedTo: { kind: "person", personId: "zoya" },
      blocks: {
        v: 1,
        show: [{ type: "text", text: "Leaves 06:00 from Bhiwandi.", fallback: "Leaves 06:00." }],
        ask: [],
        buttons: [
          { id: "take", label: "I'll take it", does: "answer", main: true },
          { id: "cant", label: "I can't", does: "answer" },
        ],
      },
      answer: null,
    },
    source: null,
    feed: null,
    awaiting: [zoyaId],
    pinnedAt: null,
    closedAt: null,
    updatedAt: "2026-11-30T08:00:00.000Z",
  } as unknown as KinWidget;
  const rowFor = (personId: KinPersonId, message: KinMessage = line) => {
    const [row] = buildKinFeedRows(
      [message],
      { personId, agentNames: new Map() },
      new Set(),
    ).filter((one) => one.type === "message");
    if (row?.type !== "message") throw new Error("no message row");
    return (
      <AppAtomRegistryProvider>
        <KinMessageRow
          row={row}
          head={null}
          direct={false}
          widget={undefined}
          environmentId={EnvironmentId.make("env-1")}
          orgId="juniper"
          viewerPersonId={personId}
          heldFor={null}
          reactions={[]}
          onReact={null}
          previewKey="line"
          connected
        />
      </AppAtomRegistryProvider>
    );
  };

  it("in the dispatch group, Zoya sees the private ask inline where its line is and can tap it; Arjun sees only the line", async () => {
    state.asks.clear();
    state.reads.length = 0;
    state.acted.length = 0;
    state.asks.set("ask-9", { askId: "ask-9", chatId: "dispatch-zoya", widget: card });
    {
      await using screen = await render(rowFor(arjunId));
      await expect.element(screen.getByText(LINE)).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "I'll take it" }))
        .not.toBeInTheDocument();
      expect(state.reads).toEqual([]);
    }
    await using screen = await render(rowFor(zoyaId));
    await expect.element(screen.getByText(LINE)).toBeVisible();
    await expect.element(screen.getByText("For Zoya Sheikh")).toBeVisible();
    await expect.element(screen.getByText("Leaves 06:00 from Bhiwandi.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "I'll take it" }));
    expect(state.acted).toMatchObject([
      { widgetId: "choice:ask-9", revision: 4, actionId: "choose", value: "take" },
    ]);
    expect(state.reads[0]).toBe("ask-9");
  });

  const withdrawn = {
    ...card,
    revision: 5,
    closedAt: "2026-11-30T09:00:00.000Z",
    awaiting: [],
    state: {
      ...(card.state as object),
      outcome: { title: "Withdrawn", text: "Withdrawn by Dispatch." },
    },
  } as unknown as KinWidget;
  const ended = (ending: string) =>
    ({
      ...line,
      askRef: {
        askId: "ask-9",
        personId: zoyaId,
        ended: { ending, at: "2026-11-30T09:00:00.000Z" },
      },
    }) as KinMessage;

  it("when Dispatch withdraws it, Zoya's inline card drops its buttons as the line updates", async () => {
    state.asks.clear();
    state.reads.length = 0;
    state.asks.set("ask-9", { askId: "ask-9", chatId: "dispatch-zoya", widget: card });
    await using screen = await render(rowFor(zoyaId));
    await expect.element(page.getByRole("button", { name: "I'll take it" })).toBeVisible();
    state.asks.set("ask-9", { askId: "ask-9", chatId: "dispatch-zoya", widget: withdrawn });
    await screen.rerender(rowFor(zoyaId, ended("withdrawn")));
    await expect.element(screen.getByText("Withdrawn by Dispatch.")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "I'll take it" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Withdrawn", { exact: true })).toBeVisible();
  });

  it("a stale tap that still reaches Kin shows its refusal on the card", async () => {
    state.asks.clear();
    state.reads.length = 0;
    state.acted.length = 0;
    state.refusals.length = 0;
    state.asks.set("ask-9", { askId: "ask-9", chatId: "dispatch-zoya", widget: card });
    await using screen = await render(rowFor(zoyaId));
    await expect.element(page.getByRole("button", { name: "I'll take it" })).toBeVisible();
    // Withdrawn before this screen heard of it.
    state.asks.set("ask-9", { askId: "ask-9", chatId: "dispatch-zoya", widget: withdrawn });
    state.refusals.push("This card changed or was answered. Look at it again.");
    await userEvent.click(page.getByRole("button", { name: "I'll take it" }));
    // The host refused it as behind; the card says it is settled, then shows how.
    await expect.element(screen.getByText(KIN_CARD_REREAD_COPY.settled)).toBeVisible();
    await expect.element(screen.getByText("Withdrawn by Dispatch.")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "I'll take it" }))
      .not.toBeInTheDocument();
  });

  it("once answered, Arjun's line says so and nothing of the answer", async () => {
    state.asks.clear();
    state.reads.length = 0;
    const answered = {
      ...line,
      askRef: {
        askId: "ask-9",
        personId: zoyaId,
        ended: { ending: "answered", at: "2026-11-30T09:00:00.000Z" },
      },
    } as KinMessage;
    await using screen = await render(rowFor(arjunId, answered));
    await expect.element(screen.getByText(LINE)).toBeVisible();
    await expect.element(screen.getByText("Answered", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("I'll take it")).not.toBeInTheDocument();
    expect(state.reads).toEqual([]);
  });
});
