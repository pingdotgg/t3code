import type { EnvironmentId, KinPersonId, KinWidget, KinWidgetsActInput } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Props = { readonly children?: ReactNode } & Record<string, unknown>;

const harness = vi.hoisted(() => ({
  atoms: {
    catalog: { atom: "catalog" },
    access: { atom: "access" },
    providers: { atom: "providers" },
    allowed: { atom: "allowed" },
    people: { atom: "people" },
  },
  /** What `kin.asks.get` gives this reader, by ask id; any other id reads as a line. */
  asks: new Map<string, KinWidget>(),
  askReads: [] as Array<string>,
  /** Each read's whole input, as the card's key. */
  askInputs: [] as Array<object>,
  posted: [] as Array<KinWidgetsActInput>,
  /** How each tap is answered, in order: a refusal in the host's words, or none for done. */
  refusals: [] as Array<string>,
}));

vi.mock("react-native", () => {
  const box =
    (tag: "div" | "span") =>
    ({ children, accessibilityRole, accessibilityLabel, accessibilityHint }: Props) => {
      const Tag = tag;
      return (
        <Tag
          role={accessibilityRole as string | undefined}
          aria-label={accessibilityLabel as string | undefined}
          aria-description={accessibilityHint as string | undefined}
        >
          {children}
        </Tag>
      );
    };
  return {
    Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
    StyleSheet: { flatten: () => ({}), create: <T,>(styles: T) => styles },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
    Alert: { alert: () => {} },
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    View: box("div"),
    Text: box("span"),
    ScrollView: box("div"),
    Pressable: ({ children, onPress, accessibilityRole }: Props) => (
      <div role={accessibilityRole as string | undefined} onClick={onPress as () => void}>
        {children}
      </div>
    ),
    TextInput: (props: Props) => (
      <input
        aria-label={props.accessibilityLabel as string}
        data-keyboard={props.keyboardType as string}
        value={props.value as string}
        onChange={(event) => (props.onChangeText as (text: string) => void)(event.target.value)}
      />
    ),
  };
});
vi.mock("@effect/atom-react", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomValue: (atom: object) => {
      const { atoms } = harness;
      if (atom === atoms.catalog) return { isReady: false, entries: new Map() };
      if (atom === atoms.access) return "owner";
      if (atom === atoms.providers) return [];
      if (atom === atoms.allowed) return true;
      if (atom === atoms.people)
        return AsyncResult.success({
          people: [
            { personId: "zoya", displayName: "Zoya Iyer" },
            { personId: "arjun", displayName: "Arjun Rao" },
          ],
        });
      if ("askId" in atom) {
        const askId = String(atom.askId);
        const widget = harness.asks.get(askId);
        return AsyncResult.success(
          widget === undefined
            ? { kind: "line" }
            : { kind: "card", ask: { askId, chatId: widget.chatId, widget } },
        );
      }
      throw new Error("An atom this test doesn't know");
    },
  };
});
vi.mock("../state/kinClient", () => {
  const command = { permissionAtom: () => harness.atoms.allowed };
  return {
    kinClient: {
      widgetAction: command,
      connectionSetSendFrom: command,
      connectionSendEdited: command,
      connectionSaveEdited: command,
      people: () => harness.atoms.people,
      askCard: ({ input }: { readonly input: { readonly askId: string } }) => {
        harness.askReads.push(input.askId);
        harness.askInputs.push(input);
        return { askId: input.askId };
      },
    },
  };
});
vi.mock("../../../state/use-atom-command", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: () => async (args: { readonly input: KinWidgetsActInput }) => {
      harness.posted.push(args.input);
      const refused = harness.refusals.shift();
      if (refused === undefined) return AsyncResult.success({});
      const { Cause } = await import("effect");
      const { KinChatError } = await import("@t3tools/contracts");
      return AsyncResult.failure(
        Cause.fail(new KinChatError({ reason: "widget_changed", message: refused })),
      );
    },
  };
});
vi.mock("@t3tools/client-runtime/kin/kinAccess", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  kinAccessAtom: () => harness.atoms.access,
}));
vi.mock("../../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: harness.atoms.catalog },
}));
vi.mock("../../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../../state/server", () => ({
  serverEnvironment: { providersValueAtom: () => harness.atoms.providers },
}));
vi.mock("../../../state/atom-registry", () => ({ appAtomRegistry: { refresh: () => {} } }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: Props) => <span>{children}</span>,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: Props) => (
    <button
      type="button"
      aria-label={(props.accessibilityLabel ?? props.label) as string}
      aria-description={props.accessibilityHint as string | undefined}
      data-tone={props.tone as string}
      disabled={props.disabled === true}
      onClick={props.onPress as () => void}
    >
      {props.label as string}
    </button>
  ),
}));
vi.mock("../../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: Props) => (
    <section role="dialog" aria-label={title as string}>
      {children}
    </section>
  ),
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => null,
}));
vi.mock("../../../components/ComposerAttachmentStrip", () => ({
  ComposerAttachmentStrip: () => null,
}));
vi.mock("../../threads/ComposerAttachmentButton", () => ({ ComposerAttachmentButton: () => null }));
vi.mock("../../../lib/attachmentUpload", () => ({ prepareTurnAttachments: () => null }));
vi.mock("../../../state/composer-attachment-uploads", () => ({
  uploadComposerAttachmentShared: () => null,
}));
vi.mock("../../../state/entities", () => ({ useServerConfigs: () => new Map() }));
vi.mock("../../../state/use-composer-attachment-actions", () => ({
  useComposerAttachmentActions: () => ({}),
}));
vi.mock("../../../state/use-composer-drafts", () => ({
  useComposerDraft: () => ({ attachments: [] }),
  getComposerDraftSnapshot: () => ({ attachments: [] }),
  clearComposerDraftContent: () => {},
  removeComposerDraftAttachment: () => {},
  scheduleUnusedComposerAttachmentCleanup: () => {},
}));
vi.mock("../components/KinLoadFailed", () => ({ KinLoadFailed: () => null }));
vi.mock("../state/kinAttachmentFailure", () => ({ kinAttachmentFailure: () => ({ message: "" }) }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: () => {}, addListener: () => () => {} }),
}));
vi.mock("../../../native/SelectableMarkdownText", () => ({ SelectableMarkdownText: () => null }));
vi.mock("../../files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../../../lib/assetImageSource", () => ({ assetImageSource: () => null }));
vi.mock("../../../lib/clock", () => ({
  useNowMinuteMs: () => Date.parse("2026-11-30T09:00:00.000Z"),
}));
vi.mock("../../../lib/uuid", () => ({ uuidv4: () => "tap-1" }));
vi.mock("../../../state/assets", () => ({
  useAssetUrl: () => null,
  useRefreshAssetUrl: () => null,
}));
vi.mock("../components/KinSenderAddress", () => ({
  KinAddressSentence: ({ text }: Props) => <span>{text as string}</span>,
}));
// The other cards a widget can be, and what a message row draws besides its words.
vi.mock("./KinApprovalCard", () => ({ KinApprovalCard: () => null }));
vi.mock("./KinBillBatchCard", () => ({ KinBillBatchCard: () => null }));
vi.mock("./KinChart", () => ({ KinChart: () => null }));
vi.mock("./KinCountryCard", () => ({ KinCountryCard: () => null }));
vi.mock("./KinDeferralCard", () => ({ KinDeferralCard: () => null }));
vi.mock("./KinDigestCard", () => ({ KinDigestCard: () => null }));
vi.mock("./KinDocCard", () => ({ KinDocCard: () => null }));
vi.mock("./KinHostTroubleCard", () => ({ KinHostTroubleCard: () => null }));
vi.mock("./KinMailRuleCard", () => ({ KinMailRuleCard: () => null }));
vi.mock("./KinMemoryChangesCard", () => ({ KinMemoryChangesCard: () => null }));
vi.mock("./KinMoneyInCheckCard", () => ({ KinMoneyInCheckCard: () => null }));
vi.mock("./KinSocialCards", () => ({
  KinSocialPackCard: () => null,
  KinSocialWeekCard: () => null,
}));
vi.mock("./KinStatementCards", () => ({
  KinStatementPasswordCard: () => null,
  KinStatementReviewCard: () => null,
}));
vi.mock("./KinTaskCard", () => ({ KinTaskCard: () => null }));
vi.mock("./KinVisual", () => ({ KinVisual: () => null, KinVisualInView: () => null }));
vi.mock("./KinCardGroup", () => ({ KinCardGroup: () => null }));
vi.mock("../../../components/ui/FilePreviewGallery", () => ({ FilePreviewGallery: () => null }));
vi.mock("../../../components/ui/Chip", () => ({ Chip: () => null }));
vi.mock("../../../components/ui/Dialog", () => ({ confirm: () => {} }));
vi.mock("expo-haptics", () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: {} }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => {} }));
vi.mock("../../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: () => {} }));
vi.mock("../../threads/ThreadFeed", () => ({
  AgentMessageFoldHeader: () => null,
  MessageAttachmentList: () => null,
}));
vi.mock("../../threads/messageImageGallery", () => ({ attachmentImageGallery: () => [] }));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({}) }));
vi.mock("@legendapp/list/react-native", () => ({ useViewabilityAmount: () => {} }));
vi.mock("../state/kinOutboxDelivery", () => ({ kinOutbox: { deliver: () => {} } }));
vi.mock("../components/KinAvatar", () => ({ KinAvatar: () => null }));
vi.mock("../components/kinTextGrows", () => ({ kinLines: () => 1, useKinTextGrows: () => false }));
vi.mock("../components/KinDocRefs", () => ({ KinDocRefs: () => null }));
vi.mock("../components/KinMessagePage", () => ({
  KinLinkedText: ({ markdown }: Props) => <span>{markdown as string}</span>,
  KinMessagePage: () => null,
  useKinOpenTarget: () => () => {},
}));

import { KIN_CARD_REREAD_COPY } from "@t3tools/client-runtime/kin/kinChoicePresentation";

import { KinMessageBubble } from "../components/KinMessageBubble";
import { KinWidgetView } from "./KinWidgetView";

const ENV = "env-1" as EnvironmentId;
const PAYMENT_LINE =
  "Takes back the ₹1,18,000 payment and records ₹1,16,820 with the fee, in one step.";
const paymentBlocks = {
  v: 1,
  show: [
    {
      type: "table",
      rows: [
        { label: "Invoice", value: "INV/26-27/004 · Juniper Cold Chain" },
        { label: "Received", value: "₹1,16,820.00", was: "₹1,18,000.00" },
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
  ({
    orgId: "org-1",
    chatId: "finance-rhea",
    widgetId: "choice:a1",
    messageId: "a1",
    widgetClass: "native",
    type: "choice",
    revision: 1,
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
    source: null,
    feed: null,
    awaiting: [],
    pinnedAt: null,
    closedAt: null,
    updatedAt: "2026-11-30T08:00:00.000Z",
  }) as never;

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.asks.clear();
  harness.askReads.length = 0;
  harness.askInputs.length = 0;
  harness.posted.length = 0;
  harness.refusals.length = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    container,
    render: (element: ReactNode) => act(() => root.render(element)),
    buttons: () => [...container.querySelectorAll("button")],
    button: (name: string) => {
      const found = [...container.querySelectorAll("button")].find(
        (one) => one.getAttribute("aria-label") === name,
      );
      if (found === undefined) throw new Error(`No button named ${name}`);
      return found;
    },
    text: (text: string) =>
      [...container.querySelectorAll("span")].find((one) => one.textContent === text) ?? null,
    [Symbol.dispose]() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const card = (widget: KinWidget, viewer = "rhea") => (
  <KinWidgetView
    widget={widget}
    environmentId={ENV}
    viewerPersonId={viewer as KinPersonId}
    onOpenLink={() => {}}
  />
);

const before = (first: Element, second: Element) =>
  (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

it("a protected ask draws its facts line above one primary button", async () => {
  using screen = setup();
  screen.render(card(oneAsk(paymentBlocks)));

  expect(screen.text("For owner or co-owner")).not.toBeNull();
  expect(screen.text("Owner or co-owner · due today")).not.toBeNull();
  const record = screen.button("Record correction");
  const leave = screen.button("Leave it as recorded");
  expect(screen.buttons().filter((one) => one.dataset.tone === "primary")).toEqual([record]);
  expect(leave.dataset.tone).toBe("outline");
  const line = screen.text(PAYMENT_LINE);
  expect(line).not.toBeNull();
  // Main first; its facts line right above it, so the button is the last thing read.
  expect(before(line!, record)).toBe(true);
  expect(before(record, leave)).toBe(true);
  expect(record.getAttribute("aria-description")).toBe(PAYMENT_LINE);
  expect(screen.text("₹1,18,000.00 ")).not.toBeNull();

  await act(async () => record.click());
  expect(harness.posted).toMatchObject([
    { widgetId: "choice:a1", revision: 1, actionId: "choose", value: "record" },
  ]);
});

it("a fill ask's amount field opens the number pad and submits the typed value", async () => {
  using screen = setup();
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
  screen.render(card(oneAsk(fill, { addressedTo: { kind: "person", personId: "rhea" } }), "rhea"));

  const amount = screen.container.querySelector<HTMLInputElement>(
    'input[aria-label="Amount received"]',
  )!;
  expect(amount.dataset.keyboard).toBe("decimal-pad");
  expect(amount.value).toBe("1,18,000");
  const typed = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    typed.call(amount, "1,16,820");
    amount.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => screen.button("Save to Juniper Cold Chain").click());

  expect(harness.posted).toMatchObject([
    {
      widgetId: "choice:a1",
      actionId: "submit",
      value: { button: "save", values: { amount: "1,16,820", terms: "30 days" } },
    },
  ]);
});

const groupLine = (viewer: string, ended?: { readonly ending: string; readonly at: string }) => (
  <KinMessageBubble
    row={
      {
        type: "message",
        own: false,
        continues: false,
        showAuthor: true,
        authorLabel: "Dispatch",
        authorKind: "agent",
        footerInFeed: true,
        message: {
          orgId: "org-1",
          chatId: "dispatch-group",
          messageId: "line-1",
          author: { _tag: "agent", agentId: "dispatch" },
          body: "Asked Zoya a private question.",
          status: "posted",
          createdAt: "2026-11-30T08:00:00.000Z",
          editedAt: null,
          widgetId: null,
          askRef: { askId: "ask-z", personId: "zoya", ...(ended === undefined ? {} : { ended }) },
        },
      } as never
    }
    markdownStyle={{} as never}
    ownMarkdownStyle={{} as never}
    updateMarkdownStyle={{} as never}
    onLinkPress={() => {}}
    widget={undefined}
    environmentId={ENV}
    viewerPersonId={viewer as KinPersonId}
    reactions={[]}
    onReact={null}
    onOpenActions={null}
    direct={false}
    onPressPreview={() => {}}
    onOpenReceipt={() => {}}
  />
);
const withdrawnAsk = (widget: KinWidget): KinWidget =>
  ({
    ...widget,
    revision: widget.revision + 1,
    closedAt: "2026-11-30T09:00:00.000Z",
    state: {
      ...(widget.state as object),
      outcome: { title: "Withdrawn", text: "Withdrawn by Dispatch." },
    },
  }) as never;

it("a withdrawn ask's open sheet reads it again as the line updates, and drops its buttons", async () => {
  using screen = setup();
  const zoyasAsk = oneAsk(paymentBlocks, { addressedTo: { kind: "person", personId: "zoya" } });
  harness.asks.set("ask-z", zoyasAsk);
  screen.render(groupLine("zoya"));
  await act(async () => screen.container.querySelector<HTMLElement>('[role="button"]')!.click());
  expect(screen.button("Record correction")).not.toBeNull();
  harness.asks.set("ask-z", withdrawnAsk(zoyasAsk));
  screen.render(groupLine("zoya", { ending: "withdrawn", at: "2026-11-30T09:00:00.000Z" }));
  expect(harness.askInputs).toContainEqual({ askId: "ask-z", ended: "withdrawn" });
  expect(screen.text("Withdrawn by Dispatch.")).not.toBeNull();
  expect(
    screen.buttons().some((one) => one.getAttribute("aria-label") === "Record correction"),
  ).toBe(false);
  expect(screen.text("Withdrawn")).not.toBeNull();
});

it("a stale tap that still reaches Kin says so on the card once it closes", async () => {
  using screen = setup();
  const zoyasAsk = oneAsk(paymentBlocks, { addressedTo: { kind: "person", personId: "zoya" } });
  screen.render(card(zoyasAsk, "zoya"));
  harness.refusals.push("This card changed or was answered. Look at it again.");
  await act(async () => screen.button("Leave it as recorded").click());
  screen.render(card(withdrawnAsk(zoyasAsk), "zoya"));
  expect(screen.text(KIN_CARD_REREAD_COPY.settled)).not.toBeNull();
  expect(screen.text("Withdrawn by Dispatch.")).not.toBeNull();
});

it("an ended ask keeps what was asked and says who chose it; words keep the person's own", () => {
  using screen = setup();
  const ended = (change: Record<string, unknown>) =>
    ({
      ...oneAsk(paymentBlocks, change),
      revision: 2,
      closedAt: "2026-11-30T09:00:00.000Z",
    }) as KinWidget;
  screen.render(
    card(
      ended({
        answer: {
          optionId: "record",
          personId: "meera",
          via: "tap",
          emoji: null,
          answeredAt: "2026-11-30T09:00:00.000Z",
        },
        decidedBy: { personId: "meera", name: "Meera Shah" },
        outcome: { title: "Payment corrected", text: "Recorded ₹1,16,820 with the fee." },
        toldTo: "Dispatch",
      }),
    ),
  );
  expect(screen.text("Correct the Juniper Cold Chain payment?")).not.toBeNull();
  expect(
    screen.text("Meera Shah chose “Record correction”. Recorded ₹1,16,820 with the fee."),
  ).not.toBeNull();
  expect(screen.text("Dispatch is told Meera Shah answered.")).not.toBeNull();
  expect(screen.buttons()).toEqual([]);

  screen.render(
    card(
      ended({
        decidedBy: { personId: "rhea", name: "Rhea Kapoor" },
        answerWords: "Leave it, the fee is theirs to cover.",
        outcome: { title: "Answered", text: "Replied in words" },
      }),
    ),
  );
  expect(screen.text("Correct the Juniper Cold Chain payment?")).not.toBeNull();
  expect(screen.text("You replied: “Leave it, the fee is theirs to cover.”")).not.toBeNull();
  expect(screen.text("Replied in words")).toBeNull();
});

it("Zoya's tap on the line in the group opens the ask in a sheet; Arjun's line has no tap target", async () => {
  const zoyasAsk = oneAsk(paymentBlocks, { addressedTo: { kind: "person", personId: "zoya" } });
  {
    using screen = setup();
    harness.asks.set("ask-z", zoyasAsk);
    screen.render(groupLine("arjun"));
    expect(screen.text("Asked Zoya a private question.")).not.toBeNull();
    expect(screen.container.querySelector('[role="button"]')).toBeNull();
    expect(harness.askReads).toEqual([]);
  }
  using screen = setup();
  harness.asks.set("ask-z", zoyasAsk);
  screen.render(groupLine("zoya"));
  // Nothing is read until the line is tapped.
  expect(harness.askReads).toEqual([]);
  expect(screen.container.querySelector('[role="dialog"]')).toBeNull();
  const tap = screen.container.querySelector<HTMLElement>('[role="button"]')!;
  expect(tap.textContent).toBe("Asked Zoya a private question.");
  await act(async () => tap.click());

  const sheet = screen.container.querySelector('[role="dialog"]');
  expect(sheet?.getAttribute("aria-label")).toBe("Asked of you");
  expect(sheet?.textContent).toContain("For Zoya Iyer");
  expect(sheet?.textContent).toContain("Correct the Juniper Cold Chain payment?");
  expect(new Set(harness.askReads)).toEqual(new Set(["ask-z"]));
});

it("malformed blocks draw the legacy question and options", () => {
  using screen = setup();
  screen.render(card(oneAsk(paymentBlocks)));
  expect(screen.text("For owner or co-owner")).not.toBeNull();

  screen.render(card(oneAsk({ v: 1, show: "not a list", buttons: [] })));
  expect(screen.text("For owner or co-owner")).toBeNull();
  expect(screen.text("Correct the Juniper Cold Chain payment?")).not.toBeNull();
  expect(screen.text("The bank shows ₹1,16,820 arrived, not ₹1,18,000.")).not.toBeNull();
  expect(screen.buttons().map((one) => [one.getAttribute("aria-label"), one.dataset.tone])).toEqual(
    [
      ["Record correction", "outline"],
      ["Leave it as recorded", "outline"],
    ],
  );
});
