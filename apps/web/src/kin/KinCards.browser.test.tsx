import {
  EnvironmentId,
  KinChatError,
  KinOrgId,
  KinPersonId,
  type KinConnectionSaveEditedInput,
  type KinConnectionSendEditedInput,
  type KinWaitingItem,
  type KinWidget,
  type KinWidgetsActInput,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import {
  KIN_MAIL_CANCEL_UNDO_MS,
  kinSendEditHeldKey,
  kinSendEditHold,
} from "@t3tools/client-runtime/kin/kinChoicePresentation";
import { kinWaitingAskView } from "@t3tools/client-runtime/kin/kinWaitingAsk";

import { fakeTimers, render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { KinCard } from "./KinCards";
import { KinWaitingAsk } from "./KinWaitingAsk";

const POSTED = Date.parse("2026-11-19T09:00:00.000Z");
const state = vi.hoisted(() => ({
  /** Whether this session may send an edited mail; the card reads it as it would a grant. */
  canEdit: null as Atom.Writable<boolean> | null,
  sent: [] as Array<KinConnectionSendEditedInput>,
  saved: [] as Array<KinConnectionSaveEditedInput>,
  /** Each tap on a card's option, as posted. */
  acted: [] as Array<KinWidgetsActInput>,
  /** How each send is answered, in order: a refusal in the host's words, or null for done. */
  answers: [] as Array<{
    reason: "invalid_state" | "widget_changed" | "conflict";
    message: string;
    mayHaveGone?: { tryId: string; at: string };
  } | null>,
  /** How each save is answered, in the same way. */
  saveAnswers: [] as Array<{ reason: "widget_changed"; message: string } | null>,
  /** Each Keep from a bills card, as sent, and how each is answered once `keepGate` opens. */
  kept: [] as Array<Record<string, unknown>>,
  keepAnswers: [] as Array<"kept" | "changed" | "refused">,
  keepGate: null as Promise<void> | null,
  /** What `kin.asks.get` gives this reader, by ask id; any other id is a line. */
  asks: new Map<string, { readonly chatId: string; readonly widget: KinWidget }>(),
  askReads: [] as Array<string>,
}));

vi.mock(import("~/state/use-atom-command"), async () => {
  const { Cause } = await import("effect");
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: ((command: { readonly label: string }) =>
      async (value: {
        readonly input:
          | KinConnectionSendEditedInput
          | KinConnectionSaveEditedInput
          | KinWidgetsActInput;
      }) => {
        if (command.label === "kin:bills:keepRead") {
          state.kept.push(value.input as never);
          await state.keepGate;
          const answer = state.keepAnswers.shift() ?? "kept";
          if (answer === "kept") return AsyncResult.success({ kept: [], skipped: [] });
          const { KinBillsKeepReadChanged } = await import("@t3tools/contracts");
          return AsyncResult.failure(
            Cause.fail(
              answer === "changed"
                ? new KinBillsKeepReadChanged({ message: "The clean set changed." })
                : new KinChatError({ reason: "invalid_state", message: "Avalon Flow is busy." }),
            ),
          );
        }
        if (command.label === "kin:widget:act" && "actionId" in value.input) {
          state.acted.push(value.input);
          return AsyncResult.success({});
        }
        if ("edit" in value.input) {
          state.saved.push(value.input);
          const refused = state.saveAnswers.shift() ?? null;
          return refused === null
            ? AsyncResult.success({ revision: value.input.revision + 1 })
            : AsyncResult.failure(Cause.fail(new KinChatError(refused)));
        }
        if (command.label !== "kin:connection:sendEdited")
          return AsyncResult.failure(Cause.fail("unused"));
        state.sent.push(value.input as KinConnectionSendEditedInput);
        const refusal = state.answers.shift() ?? null;
        return refusal === null
          ? AsyncResult.success({ widgetId: "choice:m2" })
          : AsyncResult.failure(Cause.fail(new KinChatError(refusal)));
      }) as never,
  };
});
vi.mock(import("./kinClient"), async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const people = Atom.make(
    AsyncResult.success({
      people: [
        { personId: "rhea", displayName: "Rhea Kapoor" },
        { personId: "meera", displayName: "Meera Shah" },
      ],
    }),
  );
  const askCards = new Map<string, Atom.Atom<unknown>>();
  state.canEdit = Atom.make(true).pipe(Atom.keepAlive);
  const canEdit = state.canEdit;
  return {
    markKinHostKnown: () => {},
    kinClient: {
      widgetAction: { label: "kin:widget:act", permissionAtom: () => allowed },
      connectionSetSendFrom: { label: "kin:connection:setSendFrom", permissionAtom: () => allowed },
      connectionSendEdited: { label: "kin:connection:sendEdited", permissionAtom: () => canEdit },
      connectionSaveEdited: { label: "kin:connection:saveEdited", permissionAtom: () => canEdit },
      billsKeepRead: { label: "kin:bills:keepRead", permissionAtom: () => allowed },
      people: () => people,
      askCard: (target: { readonly input: { readonly askId: string } }) => {
        const id = target.input.askId;
        const known =
          askCards.get(id) ??
          Atom.make(() => {
            state.askReads.push(id);
            const ask = state.asks.get(id);
            return AsyncResult.success(
              ask === undefined ? { kind: "line" } : { kind: "card", ask: { askId: id, ...ask } },
            );
          });
        askCards.set(id, known);
        return known;
      },
    },
    // Imported by the pages a card can open; no test here reaches them.
    refreshKinAgents: () => {},
    refreshKinHost: () => {},
    retryKinAccess: () => {},
    kinReads: {},
  } as never;
});
vi.mock(import("../connection/catalog"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: { catalogValueAtom: Atom.make({ isReady: false, entries: new Map() }) },
  } as never;
});
vi.mock(import("./useKinOwnerLevel"), () => ({ useKinOwnerLevelKnown: () => true }) as never);
vi.mock(import("./useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinHostConnected: () => true,
}));
vi.mock(import("./useKinClock"), () => ({ useNowMinuteMs: () => POSTED + 60_000 }) as never);

function setup() {
  appAtomRegistry.set(state.canEdit!, true);
  state.sent.length = 0;
  state.saved.length = 0;
  state.acted.length = 0;
  state.answers.length = 0;
  state.saveAnswers.length = 0;
  state.kept.length = 0;
  state.keepAnswers.length = 0;
  state.keepGate = null;
  state.asks.clear();
  state.askReads.length = 0;
  kinSendEditHold(kinSendEditHeldKey("env-1", KinPersonId.make("rhea"), "choice:m1"), null);
}

/** The tab goes to the background, as when a person switches to another. */
function hideTab() {
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  return hidden;
}

const RHEA = "rhea@ambermill.example";
const BILLING = "billing@ambermill.example";

// Ambermill's Chief of staff drafted this mail to an invented client.
const mail = (change: { revision?: number; send?: Record<string, unknown> } = {}): KinWidget =>
  ({
    orgId: KinOrgId.make("org-1"),
    chatId: "cos-rhea",
    widgetId: "choice:m1",
    messageId: "m1",
    widgetClass: "native",
    type: "choice",
    revision: change.revision ?? 2,
    state: {
      question: "Send this email from Gmail?",
      detail: null,
      options: [
        { optionId: "option-1", label: "Confirm", kind: "yes" },
        { optionId: "option-2", label: "Cancel", kind: "no" },
      ],
      send: {
        service: "Gmail",
        action: "email",
        from: RHEA,
        account: RHEA,
        to: ["anita@orbitdental.example"],
        cc: [],
        subject: "Invoice",
        body: "Hi Anita,\nThe invoice is attached.\nRhea",
        attachments: [{ name: "INV-26-27-004.pdf", label: null, bytes: 20_480 }],
        outcome: null,
        ...change.send,
      },
      answer: null,
    },
    source: null,
    feed: null,
    awaiting: [KinPersonId.make("rhea")],
    pinnedAt: null,
    closedAt: null,
    updatedAt: "2026-11-19T09:00:00.000Z",
  }) as never;

const view = (widget: KinWidget = mail()) => (
  <AppAtomRegistryProvider>
    <KinCard
      widget={widget}
      environmentId={EnvironmentId.make("env-1")}
      orgId="org-1"
      viewerPersonId={KinPersonId.make("rhea")}
      heldFor={null}
    />
  </AppAtomRegistryProvider>
);

/** The From line, as the card's term and its value. */
const fromLine = () => page.getByRole("definition").filter({ hasText: "ambermill.example" });

describe("a mail card's Edit", () => {
  it("edits the mail in place, says what the host refused, and sends the edited mail", async () => {
    setup();
    state.answers.push(
      {
        reason: "invalid_state",
        message: "anita at orbit in To isn't a plain address such as ana@example.com.",
      },
      {
        reason: "conflict",
        message: "An earlier try at this mail may already have gone, so nothing was sent.",
        mayHaveGone: { tryId: "ask-a", at: "2026-11-19T08:30:00.000Z" },
      },
      null,
    );
    await using screen = await render(view());
    await userEvent.click(page.getByRole("button", { name: "Edit" }));

    const to = page.getByLabelText("To");
    await expect.element(to).toHaveValue("anita@orbitdental.example");
    await expect
      .element(page.getByLabelText("Mail message", { exact: true }))
      .toHaveValue("Hi Anita,\nThe invoice is attached.\nRhea");
    // The account it goes from and the file are shown, not editable.
    await expect.element(fromLine()).toHaveTextContent(RHEA);
    await expect.element(screen.getByText("INV-26-27-004.pdf")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Confirm" })).not.toBeInTheDocument();

    await userEvent.clear(to);
    await userEvent.type(to, "anita at orbit");
    await userEvent.click(page.getByRole("button", { name: "Send edited mail" }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("anita at orbit in To isn't a plain address such as ana@example.com.");
    await expect.element(to).toHaveValue("anita at orbit");

    await userEvent.clear(to);
    await userEvent.type(to, "anita@orbitdental.example, dev@orbitdental.example");
    await userEvent.fill(
      page.getByLabelText("Mail message", { exact: true }),
      "Hi Anita,\nThe invoice is attached.\nRhea\nPS: GST is on page 2.",
    );
    await userEvent.click(page.getByRole("button", { name: "Send edited mail" }));
    // An earlier try reached those people: the refusal brings the tick, for that try, here.
    await expect
      .element(screen.getByRole("status").filter({ hasText: /may already have gone/ }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Send edited mail" })).toBeDisabled();
    await userEvent.click(page.getByRole("checkbox", { name: "I've checked the sent mail" }));
    await userEvent.click(page.getByRole("button", { name: "Send edited mail" }));

    await expect.element(page.getByLabelText("To")).not.toBeInTheDocument();
    expect(state.sent).toHaveLength(3);
    expect(state.sent[1]).not.toHaveProperty("checkedSent");
    expect(state.sent[2]).toMatchObject({
      checkedSent: { tryId: "ask-a", at: "2026-11-19T08:30:00.000Z" },
    });
    expect(state.sent[2]).toMatchObject({
      orgId: "org-1",
      widgetId: "choice:m1",
      revision: 2,
      to: ["anita@orbitdental.example", "dev@orbitdental.example"],
      cc: [],
      subject: "Invoice",
      body: "Hi Anita,\nThe invoice is attached.\nRhea\nPS: GST is on page 2.",
    });
    // Each press is its own; a retry of one would carry its id.
    expect(state.sent[1]!.clientActionId).not.toBe(state.sent[0]!.clientActionId);
    expect(state.sent[2]!.clientActionId).not.toBe(state.sent[1]!.clientActionId);
  });

  it("saves or discards edits without sending, and isn't offered to one who can't send", async () => {
    setup();
    await using screen = await render(view());
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.type(page.getByLabelText("Subject"), " for November");
    await userEvent.click(page.getByRole("button", { name: "Discard edits" }));
    await expect.element(page.getByRole("button", { name: "Confirm" })).toBeVisible();
    await expect.element(screen.getByText("Invoice", { exact: true })).toBeVisible();
    expect(state.sent).toHaveLength(0);
    expect(state.saved).toHaveLength(0);

    // Save keeps the words on the card for its Confirm; nothing is sent.
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.type(page.getByLabelText("Subject"), " for November");
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await expect.element(page.getByLabelText("Subject")).not.toBeInTheDocument();
    expect(state.saved).toEqual([
      {
        orgId: "org-1",
        widgetId: "choice:m1",
        revision: 2,
        edit: {
          to: ["anita@orbitdental.example"],
          cc: [],
          subject: "Invoice for November",
          body: "Hi Anita,\nThe invoice is attached.\nRhea",
        },
      },
    ]);
    expect(state.sent).toHaveLength(0);
    // Edit again before the saved card's update arrives: the saved words open, and Discard edits
    // resets the card the save made, however late that update is.
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await expect.element(page.getByLabelText("Subject")).toHaveValue("Invoice for November");
    await userEvent.click(page.getByRole("button", { name: "Discard edits" }));
    await expect.element(page.getByLabelText("Subject")).not.toBeInTheDocument();
    expect(state.saved[1]).toEqual({
      orgId: "org-1",
      widgetId: "choice:m1",
      revision: 3,
      edit: null,
    });

    // The saved card shows the person's words as theirs; Discard edits puts the draft back.
    const edited = { personId: "rhea", name: "Rhea" };
    await screen.rerender(
      view(mail({ revision: 5, send: { subject: "Invoice for November", edited } })),
    );
    await expect.element(screen.getByText("Edited by you")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await expect.element(page.getByLabelText("Subject")).toHaveValue("Invoice for November");
    await userEvent.click(page.getByRole("button", { name: "Discard edits" }));
    await expect.element(page.getByLabelText("Subject")).not.toBeInTheDocument();
    expect(state.saved[2]).toEqual({
      orgId: "org-1",
      widgetId: "choice:m1",
      revision: 5,
      edit: null,
    });

    // Hiding the tab saves the words and the editor stays. The save's answer lands before the
    // card's update does, and Discard edits still puts the draft back on the saved card.
    await screen.rerender(view(mail({ revision: 6 })));
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.type(page.getByLabelText("Subject"), ", again");
    {
      using _hidden = hideTab();
      await vi.waitFor(() => expect(state.saved).toHaveLength(4));
    }
    expect(state.saved[3]).toMatchObject({ revision: 6, edit: { subject: "Invoice, again" } });
    await expect.element(page.getByLabelText("Subject")).toHaveValue("Invoice, again");
    await userEvent.click(page.getByRole("button", { name: "Discard edits" }));
    await expect.element(page.getByLabelText("Subject")).not.toBeInTheDocument();
    expect(state.saved[4]).toEqual({
      orgId: "org-1",
      widgetId: "choice:m1",
      revision: 7,
      edit: null,
    });

    // The grant goes, as a session's scopes change, and the open card follows.
    appAtomRegistry.set(state.canEdit!, false);
    await expect.element(page.getByRole("button", { name: "Confirm" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("holds Confirm and Send edited for the tick while an earlier try may have gone, then carries it", async () => {
    setup();
    await using screen = await render(
      view(mail({ send: { mayHaveGone: { tryId: "ask-a", at: "2026-11-19T08:30:00.000Z" } } })),
    );
    await expect.element(screen.getByText(/may already have gone/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Confirm" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeEnabled();
    const tick = page.getByRole("checkbox", { name: "I've checked the sent mail" });
    await userEvent.click(tick);
    await expect.element(page.getByRole("button", { name: "Confirm" })).toBeEnabled();
    // A later try becomes the reason: the tick was for the earlier one, so it clears.
    const later = "2026-11-19T08:45:00.000Z";
    await screen.rerender(
      view(mail({ revision: 3, send: { mayHaveGone: { tryId: "ask-b", at: later } } })),
    );
    await expect.element(tick).not.toBeChecked();
    await expect.element(page.getByRole("button", { name: "Confirm" })).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await expect.element(page.getByRole("button", { name: "Send edited mail" })).toBeDisabled();
    await userEvent.click(tick);
    await expect.element(tick).toBeChecked();
    await userEvent.fill(
      page.getByLabelText("Mail message", { exact: true }),
      "Hi Anita,\nResending the invoice.\nRhea",
    );
    await userEvent.click(page.getByRole("button", { name: "Send edited mail" }));
    await expect.element(page.getByLabelText("To")).not.toBeInTheDocument();
    expect(state.sent[0]).toMatchObject({
      widgetId: "choice:m1",
      checkedSent: { tryId: "ask-b", at: later },
    });
    // The plain Confirm carries the same tick.
    await userEvent.click(page.getByRole("button", { name: "Confirm" }));
    await vi.waitFor(() => expect(state.acted).toHaveLength(1));
    expect(state.acted[0]).toMatchObject({
      value: "option-1",
      checkedSent: { tryId: "ask-b", at: later },
    });
  });

  it("shows a reply's From and the quote that goes with it, and Enter in a field sends nothing", async () => {
    setup();
    const quoted = "On Mon, Anita wrote:\n> Could you resend the invoice?";
    await using screen = await render(
      view(
        mail({ send: { action: "reply", from: BILLING, fromName: "Ambermill Billing", quoted } }),
      ),
    );
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await expect.element(fromLine().first()).toHaveTextContent(`Ambermill Billing <${BILLING}>`);
    await expect.element(screen.getByText("Account", { exact: true })).toBeVisible();
    await expect
      .element(page.getByLabelText("Quoted message"))
      .toHaveTextContent("On Mon, Anita wrote: > Could you resend the invoice?");

    const subject = page.getByLabelText("Subject");
    await userEvent.fill(subject, "Invoice for November");
    await userEvent.type(subject, "{Enter}");
    expect(state.sent).toHaveLength(0);
    await userEvent.type(page.getByLabelText("To"), "{Enter}");
    expect(state.sent).toHaveLength(0);
    await expect.element(subject).toHaveValue("Invoice for November");
  });

  it("keeps the words when the card changed underneath, shows its new From, and sends that card", async () => {
    setup();
    state.answers.push(
      {
        reason: "widget_changed",
        message: "This card changed or was answered. Look at it again.",
      },
      null,
    );
    await using screen = await render(view());
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.fill(
      page.getByLabelText("Mail message", { exact: true }),
      "Hi Anita,\nThe invoice is attached.\nRhea\nPS: GST is on page 2.",
    );

    // From changed on another device. The host knows first: its refusal lands before the card's
    // update does, so there is no newer card to send yet.
    const send = page.getByRole("button", { name: "Send edited mail" });
    await userEvent.click(send);
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("This card changed or was answered. Look at it again.");
    const words = "Hi Anita,\nThe invoice is attached.\nRhea\nPS: GST is on page 2.";
    await expect.element(page.getByLabelText("Mail message", { exact: true })).toHaveValue(words);
    expect(state.sent[0]).toMatchObject({ revision: 2, body: words });
    await expect.element(send).toBeDisabled();

    // The card arrives: who it goes from now is beside Send, and Send carries that card.
    await screen.rerender(view(mail({ revision: 3, send: { from: BILLING, account: BILLING } })));
    await expect.element(fromLine().last()).toHaveTextContent(BILLING);
    expect(fromLine().elements()).toHaveLength(2);
    await expect.element(send).toBeEnabled();
    await userEvent.click(send);
    await expect.element(page.getByLabelText("Subject")).not.toBeInTheDocument();
    expect(state.sent).toHaveLength(2);
    expect(state.sent[1]).toMatchObject({ revision: 3, body: words });
  });

  it("keeps words a save on leaving couldn't keep, and shows them with the change next time", async () => {
    setup();
    state.saveAnswers.push({
      reason: "widget_changed",
      message: "This card changed or was answered. Look at it again.",
    });
    {
      await using _left = await render(view());
      await userEvent.click(page.getByRole("button", { name: "Edit" }));
      await userEvent.type(page.getByLabelText("Subject"), " for November");
    }
    expect(state.saved).toEqual([
      expect.objectContaining({
        revision: 2,
        edit: expect.objectContaining({ subject: "Invoice for November" }),
      }),
    ]);

    // Back on the chat, the card changed meanwhile: the words are there with why they weren't
    // kept, and Save carries the card on screen only when pressed again.
    await using _back = await render(
      view(mail({ revision: 3, send: { from: BILLING, account: BILLING } })),
    );
    await expect.element(page.getByLabelText("Subject")).toHaveValue("Invoice for November");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("This card changed or was answered. Look at it again.");
    await expect.element(fromLine().last()).toHaveTextContent(BILLING);
    expect(state.saved).toHaveLength(1);
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await expect.element(page.getByLabelText("Subject")).not.toBeInTheDocument();
    expect(state.saved[1]).toMatchObject({
      revision: 3,
      edit: { subject: "Invoice for November" },
    });
  });
});

// Chief of staff asked Rhea whether to close a task, and marks it done if nobody answers.
const asked = (change: Record<string, unknown> = {}): KinWidget =>
  ({
    ...mail(),
    widgetId: "choice:q1",
    messageId: "q1",
    revision: 1,
    state: {
      question: "Can we close Design the booking flow screens?",
      detail: null,
      options: [
        { optionId: "option-1", label: "Keep open" },
        { optionId: "option-2", label: "Mark W-1 done" },
      ],
      untilAnswered: true,
      answer: null,
    },
    ...change,
  }) as never;
describe("an agent's open question", () => {
  it("marks a taken default's note Undone, with who and when, once it is put back", async () => {
    setup();
    const note = (personId: string, name: string) =>
      asked({
        closedAt: "2026-11-19T09:00:30.000Z",
        state: {
          question: "Nobody answered, so I went with “Mark W-1 done” for W-1 Design the screens.",
          detail: null,
          options: [
            { optionId: "option-1", label: "Undo" },
            { optionId: "option-2", label: "Keep it" },
          ],
          untilAnswered: true,
          outcome: {
            title: "Undone",
            text: "Put W-1 “Design the screens” back as it was.",
            undone: { personId, name, at: "2026-11-19T09:00:30.000Z" },
          },
          answer: null,
        },
      });
    await using screen = await render(view(note("rhea", "Rhea Kapoor")));
    await expect.element(page.getByText(/^Undone by you at .+\.$/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    await screen.rerender(view(note("zoya", "Zoya Sheikh")));
    await expect.element(page.getByText(/^Undone by Zoya Sheikh at .+\.$/)).toBeVisible();
  });

  it("dismisses without choosing, collapses to Dismissed with Undo, and opens again on Undo", async () => {
    setup();
    const question = "Can we close Design the booking flow screens?";
    const dismissed = (personId: string, name: string) =>
      asked({
        revision: 2,
        awaiting: [],
        closedAt: "2026-11-19T09:00:30.000Z",
        state: {
          ...(asked().state as object),
          dismissed: { personId, name, at: "2026-11-19T09:00:30.000Z" },
        },
      });
    await using screen = await render(view(asked()));
    await userEvent.click(
      page.getByRole("button", { name: "Dismiss this question without choosing" }),
    );
    expect(state.acted).toMatchObject([
      { widgetId: "choice:q1", revision: 1, actionId: "dismiss" },
    ]);
    await screen.rerender(view(dismissed("rhea", "Rhea Rao")));
    await expect.element(page.getByText("Dismissed", { exact: true })).toBeVisible();
    await expect.element(page.getByText(question, { exact: false })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Keep open" })).not.toBeInTheDocument();
    await userEvent.click(
      page.getByRole("button", { name: "Undo dismiss and show the question again" }),
    );
    expect(state.acted.at(-1)).toMatchObject({ revision: 2, actionId: "undismiss" });
    await screen.rerender(view(asked({ revision: 3 })));
    await expect.element(page.getByRole("button", { name: "Keep open" })).toBeVisible();
    // Someone else's copy reads who dismissed it, with no Undo; a mail's Confirm has no Dismiss.
    await screen.rerender(view(dismissed("zoya", "Zoya Sheikh")));
    await expect.element(page.getByText("Dismissed by Zoya Sheikh")).toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
    await screen.rerender(view(mail()));
    await expect.element(page.getByRole("button", { name: "Confirm" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Dismiss/ })).not.toBeInTheDocument();
  });

  it("asks before a mail's Cancel, holds it for Undo, and sends it once when the wait ends or the card leaves", async () => {
    setup();
    const dontSend = async () => {
      await userEvent.click(page.getByRole("button", { name: "Cancel" }));
      await expect
        .element(page.getByRole("alertdialog").getByText("Don't send this mail?"))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Keep it" })).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Don't send" }));
      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      await expect.element(page.getByRole("status")).toHaveTextContent("This mail won't be sent.");
      await expect.element(page.getByRole("button", { name: "Undo" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    };
    {
      await using _screen = await render(view());
      using _timers = fakeTimers();
      await dontSend();
      expect(state.acted).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(KIN_MAIL_CANCEL_UNDO_MS);
      expect(state.acted).toMatchObject([{ widgetId: "choice:m1", value: "option-2" }]);
    }
    expect(state.acted).toHaveLength(1);

    {
      await using _screen = await render(view());
      using _timers = fakeTimers();
      await dontSend();
      await userEvent.click(page.getByRole("button", { name: "Undo" }));
      await expect.element(page.getByRole("button", { name: "Confirm" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
      await vi.advanceTimersByTimeAsync(KIN_MAIL_CANCEL_UNDO_MS);
    }
    expect(state.acted).toHaveLength(1);

    // Leaving the chat inside the wait sends the Cancel then.
    {
      await using _screen = await render(view());
      using _timers = fakeTimers();
      await dontSend();
    }
    await vi.waitFor(() => expect(state.acted).toHaveLength(2));
    expect(state.acted[1]).toMatchObject({ widgetId: "choice:m1", value: "option-2" });
  });
});

// Kin asked Rhea who takes what Zoya looked after when she left; Meera, a co-owner, has a copy.
const HELD = "1 open deal and 2 clients";
const leaver = (change: Record<string, unknown> = {}): KinWidget =>
  ({
    ...mail(),
    widgetId: "choice:l1",
    messageId: "l1",
    revision: 1,
    state: {
      question: `Zoya left the team and looked after ${HELD}. Who takes them?`,
      detail:
        "Until someone chooses, they stay in Zoya's name and can still be found.\n\nGive them to Arjun: Arjun looks after every one from now on, and is told once\nLeave them as they are: They stay in Zoya's name, and are Zoya's again if Zoya comes back",
      options: [
        {
          optionId: "option-1",
          label: "Give them to Arjun",
          action: { line: "Arjun looks after every one from now on, and is told once" },
        },
        {
          optionId: "option-2",
          label: "Leave them as they are",
          action: { line: "They stay in Zoya's name, and are Zoya's again if Zoya comes back" },
        },
      ],
      untilAnswered: true,
      answer: null,
    },
    ...change,
  }) as never;

describe("a leaver's card", () => {
  it("offers Give them to… and Leave them as they are with what each does, taps the one chosen, then says what happened", async () => {
    setup();
    await using screen = await render(view(leaver()));
    await expect
      .element(
        page.getByText("Arjun looks after every one from now on, and is told once", {
          exact: true,
        }),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Leave them as they are" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Give them to Arjun" }));
    expect(state.acted).toMatchObject([
      { widgetId: "choice:l1", revision: 1, actionId: "choose", value: "option-1" },
    ]);
    const given = `Arjun now looks after ${HELD} that Zoya looked after, and was told. To move one on, change who looks after it on its page.`;
    await screen.rerender(
      view(
        leaver({
          revision: 2,
          closedAt: "2026-11-19T09:00:30.000Z",
          state: {
            ...(leaver().state as object),
            outcome: { title: "Given to Arjun", text: given },
            answer: {
              optionId: "option-1",
              personId: "rhea",
              via: "tap",
              emoji: null,
              answeredAt: "2026-11-19T09:00:30.000Z",
            },
          },
        }),
      ),
    );
    await expect.element(page.getByText("Given to Arjun", { exact: true })).toBeVisible();
    await expect.element(page.getByText(given)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Give them to Arjun" }))
      .not.toBeInTheDocument();
    // Meera's copy, closed by Rhea's answer: what was chosen, and no buttons.
    const closed = `Rhea left them as they are. ${HELD} stay in Zoya's name. If Zoya comes back with a new link, they are Zoya's again.`;
    await screen.rerender(
      view(
        leaver({
          revision: 2,
          closedAt: "2026-11-19T09:00:30.000Z",
          awaiting: [],
          state: {
            ...(leaver().state as object),
            outcome: { title: "Left as they are", text: closed },
          },
        }),
      ),
    );
    await expect.element(page.getByText(closed)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Leave them as they are" }))
      .not.toBeInTheDocument();
  });
});

// Tidewater Freight's bills, read in Rhea's chat with Finance.
const bills = (state: Record<string, unknown> = {}, revision = 3): KinWidget =>
  ({
    orgId: KinOrgId.make("org-1"),
    chatId: "finance-rhea",
    widgetId: "bills:b-1",
    messageId: "m9",
    widgetClass: "native",
    type: "bill_batch",
    revision,
    state: {
      text: "48 bills from 17 photos: 41 read cleanly, 7 need you.",
      batchId: "b-1",
      status: "done",
      total: 17,
      done: 17,
      counts: { read: 41, duplicate: 1, unreadable: 6, already: 0 },
      addedBy: "rhea",
      totals: [
        {
          currency: "INR",
          categories: [
            { category: "Meals", amount: "4320" },
            { category: "No category", amount: "300" },
          ],
        },
      ],
      needs: [{ name: "Photo 3, bill 2", reason: "no date printed." }],
      needsMore: 6,
      keepable: { count: 41, revision: "0123456789abcdef01234567" },
      ...state,
    },
    source: null,
    feed: null,
    awaiting: [],
    pinnedAt: null,
    closedAt: null,
    updatedAt: "2026-11-19T09:00:00.000Z",
  }) as never;

describe("the bills card's Keep", () => {
  const keep = (count = 41) =>
    page.getByRole("button", { name: `Keep all ${count} that read cleanly` });

  it("keeps the set the card holds, once for two quick taps", async () => {
    setup();
    let open = () => {};
    state.keepGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await using _screen = await render(view(bills()));
    await expect.element(page.getByText("Meals ₹4,320 · No category ₹300")).toBeVisible();
    await expect.element(page.getByText("Photo 3, bill 2: no date printed.")).toBeVisible();
    await expect.element(page.getByText("And 6 more in Review.")).toBeVisible();
    const button = keep().element() as HTMLButtonElement;
    button.click();
    button.click();
    open();
    await expect.element(keep()).toBeEnabled();
    expect(state.kept).toEqual([
      {
        orgId: "org-1",
        batchId: "b-1",
        clientRequestId: expect.any(String),
        expect: { count: 41, revision: "0123456789abcdef01234567" },
      },
    ]);
  });

  it("says the bills changed and waits for the card to be drawn again; any other failure can be tried again", async () => {
    setup();
    state.keepAnswers.push("changed");
    await using screen = await render(view(bills()));
    await userEvent.click(keep());
    const stale = page.getByText("These bills changed since this card was drawn: look again.");
    await expect.element(stale).toBeVisible();
    await expect.element(keep()).toBeDisabled();
    // The host draws the card again: a new set, and Keep for it.
    await screen.rerender(
      view(bills({ keepable: { count: 40, revision: "fedcba9876543210fedcba98" } }, 4)),
    );
    await expect.element(stale).not.toBeInTheDocument();
    state.keepAnswers.push("refused");
    await userEvent.click(keep(40));
    await expect.element(page.getByText("Avalon Flow is busy.")).toBeVisible();
    await expect.element(keep(40)).toBeEnabled();
    // Tried again, the same snapshot is the same request.
    await userEvent.click(keep(40));
    await expect.element(page.getByText("Avalon Flow is busy.")).not.toBeInTheDocument();
    expect(state.kept.map((input) => input.clientRequestId)).toEqual([
      expect.any(String),
      state.kept[2]!.clientRequestId,
      state.kept[1]!.clientRequestId,
    ]);
    expect(state.kept[0]!.clientRequestId).not.toBe(state.kept[1]!.clientRequestId);
  });

  it("offers Review alone on a card an older host drew, and while it reads", async () => {
    setup();
    await using screen = await render(view(bills({ keepable: undefined })));
    await expect.element(page.getByRole("link", { name: "Review" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /that read cleanly$/ }))
      .not.toBeInTheDocument();
    await screen.rerender(
      view(bills({ status: "reading", text: "Reading 17 photos: 30 bills read so far." })),
    );
    await expect.element(page.getByText("Reading 17 photos: 30 bills read so far.")).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Review" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /that read cleanly$/ }))
      .not.toBeInTheDocument();
  });
});

// Finance asks the owners to correct an invented client's payment: a protected, sealed action.
const PAYMENT_LINE =
  "Takes back the ₹1,18,000 payment and records ₹1,16,820 with the fee, in one step.";
const paymentBlocks = {
  v: 1,
  show: [
    {
      type: "text",
      text: "The bank shows ₹1,16,820 arrived, not ₹1,18,000.",
      fallback: "The bank shows ₹1,16,820 arrived.",
    },
    {
      type: "table",
      rows: [
        { label: "Invoice", value: "INV/26-27/004 · Juniper Cold Chain" },
        { label: "Received", value: "₹1,16,820.00", was: "₹1,18,000.00" },
        { label: "Platform fee", value: "₹1,180.00" },
      ],
      fallback: "Received ₹1,16,820.00 (was ₹1,18,000.00).",
    },
  ],
  ask: [],
  buttons: [
    { id: "leave", label: "Leave it as recorded", does: "answer" },
    {
      id: "record",
      label: "Record correction",
      main: true,
      does: { action: "payment.correct" },
      protected: true,
      line: PAYMENT_LINE,
    },
  ],
  status: { text: "Owner or co-owner · due today" },
};
const oneAsk = (blocks: unknown, change: Record<string, unknown> = {}): KinWidget =>
  asked({
    chatId: "finance-rhea",
    widgetId: "choice:a1",
    messageId: "a1",
    awaiting: [],
    state: {
      question: "Correct the Juniper Cold Chain payment?",
      detail: "The bank shows ₹1,16,820 arrived, not ₹1,18,000.",
      options: [
        { optionId: "record", label: "Record correction" },
        { optionId: "leave", label: "Leave it as recorded" },
      ],
      askId: "ask-1",
      addressedTo: { kind: "owner_level" },
      blocks,
      answer: null,
      ...change,
    },
  });

describe("an ask card", () => {
  it("an ask with a protected button draws one primary button, first in one row, with its facts line above it", async () => {
    setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using screen = await render(view(oneAsk(paymentBlocks)));
    await expect.element(screen.getByText("For owner or co-owner")).toBeVisible();
    await expect.element(screen.getByText("Owner or co-owner · due today")).toBeVisible();
    const record = page.getByRole("button", { name: "Record correction" });
    const leave = page.getByRole("button", { name: "Leave it as recorded" });
    await expect.element(record).toHaveClass("bg-primary");
    await expect.element(leave).not.toHaveClass("bg-primary");
    await expect.element(record).toHaveAccessibleDescription(PAYMENT_LINE);
    const [main, quiet] = [record.element(), leave.element()].map((one) =>
      one.getBoundingClientRect(),
    );
    const line = screen.getByText(PAYMENT_LINE).element().getBoundingClientRect();
    // Main first, in one row with the quiet one, and the facts line read before either.
    expect(main!.left).toBeLessThan(quiet!.left);
    expect(main!.top).toBe(quiet!.top);
    expect(line.bottom).toBeLessThanOrEqual(main!.top);
    // The table's before and after are both there; the legacy detail is not drawn twice.
    await expect.element(screen.getByText("₹1,18,000.00")).toBeVisible();
    await expect.element(screen.getByText("₹1,16,820.00")).toBeVisible();
    await userEvent.click(record);
    expect(state.acted).toMatchObject([
      { widgetId: "choice:a1", revision: 1, actionId: "choose", value: "record" },
    ]);
  });

  it("a fill ask submits Rhea's typed amount", async () => {
    setup();
    const fill = {
      v: 1,
      show: [{ type: "text", text: "From their signed order.", fallback: "Signed order." }],
      ask: [
        {
          type: "value",
          id: "amount",
          label: "Amount received",
          value: "1,18,000",
          format: "amount",
          fallback: "Amount received",
        },
        { type: "value", id: "terms", label: "Payment terms", value: "30 days", fallback: "Terms" },
      ],
      buttons: [
        { id: "save", label: "Save to Juniper Cold Chain", does: "submit", main: true },
        { id: "not-now", label: "Not now", does: "answer" },
      ],
    };
    await using _screen = await render(
      view(
        oneAsk(fill, {
          addressedTo: { kind: "person", personId: "rhea" },
          askedBy: "Finance asks",
        }),
      ),
    );
    await expect.element(page.getByText("For Rhea Kapoor")).toBeVisible();
    const amount = page.getByLabelText("Amount received");
    await expect.element(amount).toHaveValue("1,18,000");
    await userEvent.clear(amount);
    await userEvent.type(amount, "1,16,820");
    await userEvent.click(page.getByRole("button", { name: "Save to Juniper Cold Chain" }));
    expect(state.acted).toMatchObject([
      {
        widgetId: "choice:a1",
        actionId: "submit",
        value: { button: "save", values: { amount: "1,16,820", terms: "30 days" } },
      },
    ]);
    await expect.element(page.getByLabelText("Amount received")).not.toBeInTheDocument();
  });

  it("a card with malformed blocks draws its legacy question and options", async () => {
    setup();
    // The same card with blocks this build draws them; malformed, it is today's card.
    await using screen = await render(view(oneAsk(paymentBlocks)));
    await expect.element(screen.getByText("For owner or co-owner")).toBeVisible();
    await screen.rerender(view(oneAsk({ v: 1, show: "not blocks", buttons: [] })));
    await expect.element(screen.getByText("Correct the Juniper Cold Chain payment?")).toBeVisible();
    await expect
      .element(screen.getByText("The bank shows ₹1,16,820 arrived, not ₹1,18,000."))
      .toBeVisible();
    for (const name of ["Record correction", "Leave it as recorded"])
      await expect.element(page.getByRole("button", { name })).not.toHaveClass("bg-primary");
    await expect.element(screen.getByText("For owner or co-owner")).not.toBeInTheDocument();
  });
});

describe("an ended ask card", () => {
  const closed = (change: Record<string, unknown>) => ({
    ...oneAsk(paymentBlocks, change),
    revision: 2,
    closedAt: "2026-11-19T09:30:00.000Z",
  });

  it("keeps what was asked and says who chose it, and who is told, in two quiet lines", async () => {
    setup();
    await using screen = await render(
      view(
        closed({
          answer: {
            optionId: "record",
            personId: "meera",
            via: "tap",
            emoji: null,
            answeredAt: "2026-11-19T09:30:00.000Z",
          },
          decidedBy: { personId: "meera", name: "Meera Shah" },
          outcome: { title: "Payment corrected", text: "Recorded ₹1,16,820 with the fee." },
          toldTo: "Dispatch",
        }),
      ),
    );
    const question = page.getByRole("button", { name: "Correct the Juniper Cold Chain payment?" });
    await expect.element(question).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(
        screen.getByText("Meera Shah chose “Record correction”. Recorded ₹1,16,820 with the fee."),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Dispatch is told Meera Shah answered.")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Leave it as recorded" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("₹1,18,000.00")).not.toBeInTheDocument();
    await userEvent.click(question);
    await expect.element(question).toHaveAttribute("aria-expanded", "true");
  });

  it("an answer in words keeps the person's own words", async () => {
    setup();
    await using screen = await render(
      view(
        closed({
          decidedBy: { personId: "rhea", name: "Rhea Kapoor" },
          answerWords: "Leave it, the fee is theirs to cover.",
          outcome: { title: "Answered", text: "Replied in words" },
        }),
      ),
    );
    await expect
      .element(screen.getByRole("button", { name: "Correct the Juniper Cold Chain payment?" }))
      .toBeVisible();
    await expect
      .element(screen.getByText("You replied: “Leave it, the fee is theirs to cover.”"))
      .toBeVisible();
    await expect.element(screen.getByText("Replied in words")).not.toBeInTheDocument();
  });
});

describe("an ask in Waiting on you", () => {
  it("Waiting on you shows the ask's status, its main button and Open", async () => {
    setup();
    const widget = oneAsk(paymentBlocks);
    state.asks.set("ask-1", { chatId: "finance-rhea", widget });
    const item = {
      waitingId: "waiting-1",
      orgId: "org-1",
      personId: "rhea",
      chatId: "finance-rhea",
      messageId: "a1",
      widgetId: "choice:a1",
      reason: "question",
      createdAt: "2026-11-19T02:30:00.000Z",
      resolvedAt: null,
      resolution: null,
      question: "Correct the Juniper Cold Chain payment?",
      askId: "ask-1",
      status: "Owner or co-owner",
      ask: {
        agent: "Finance",
        default: null,
        by: "2026-11-26T09:00:00.000Z",
        revision: 1,
        options: [
          { optionId: "record", label: "Record correction" },
          { optionId: "leave", label: "Leave it as recorded" },
        ],
      },
    } as unknown as KinWaitingItem;
    const ask = kinWaitingAskView(item, POSTED)!;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <KinWaitingAsk
          ask={ask}
          item={item}
          viewerPersonId={item.personId}
          environmentId={EnvironmentId.make("env-1")}
          onReread={() => {}}
        />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Owner or co-owner", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Told at");
    // Short: the main button with its facts line, and Open for the whole card.
    await expect.element(screen.getByText(PAYMENT_LINE)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Record correction" }))
      .toHaveClass("bg-primary");
    await expect
      .element(page.getByRole("button", { name: "Leave it as recorded" }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Open" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("For owner or co-owner")).toBeVisible();
    await expect
      .element(dialog.getByRole("button", { name: "Leave it as recorded" }))
      .toBeVisible();
    expect(state.askReads).toEqual(["ask-1"]);
  });
});
