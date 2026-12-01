import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The host: what Send was sent, and a refusal it answers with when set; which runs were asked to
// stop, and whether it refuses a Stop.
const host = vi.hoisted(() => ({
  sends: [] as Array<Record<string, unknown>>,
  refuse: null as string | null,
  stopped: [] as Array<unknown>,
  stopFails: false,
}));
// Group chats with agents at work, by chat: who is working, as wake-up ids "w-<agent>".
const WORKING: Readonly<Record<string, ReadonlyArray<string>>> = vi.hoisted(() => ({
  "chat-one": ["agent-ada"],
  "chat-two": ["agent-ada", "agent-finn"],
  "chat-fail": ["agent-ada"],
  "chat-hold": ["agent-ada"],
  // Direct chats with Finn, where a message can wait for the reply.
  "direct-full": ["agent-finn"],
  "direct-twice": ["agent-finn"],
}));

vi.mock(import("./useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinHostAt: (() => ({
    _tag: "host",
    environmentId: "env-1",
    connected: true,
    probe: {
      _tag: "ready",
      orgs: {
        orgs: [
          {
            orgId: "org-1",
            agents: [
              { agentId: "agent-ada", displayName: "Ada", retired: false },
              { agentId: "agent-finn", displayName: "Finn", retired: false },
            ],
          },
        ],
        me: [{ orgId: "org-1", personId: "p-1", displayName: "Nish" }],
      },
    },
  })) as never,
  kinHostConnected: () => true,
}));
// The outbox sends to the environments this browser is connected to.
vi.mock(import("../state/presentation"), async (importOriginal) => {
  const real = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const connected = Atom.make(new Map([["env-1", { connection: { phase: "connected" } }]]));
  return {
    ...real,
    environmentPresentations: { ...real.environmentPresentations, presentationsAtom: connected },
  } as never;
});
// Files take their own upload path; this message carries words only.
vi.mock(import("./KinComposerAttachments"), async (importOriginal) => ({
  ...(await importOriginal()),
  KinComposerAttachmentStrip: () => null,
  useKinComposerAttachments: (() => ({
    count: 0,
    refusal: null,
    blockReason: null,
    canAttach: false,
    add: async () => false,
    settle: async () => ({ _tag: "ready", attachments: [], images: [] }),
    clear: () => {},
  })) as never,
}));
vi.mock(import("./kinClient"), async (importOriginal) => {
  const { commandRun } = await import("../../test/commandRun");
  const real = await importOriginal();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const { KinChatError: Refused } = await import("@t3tools/contracts");
  const { emptyKinChat } = await import("@t3tools/client-runtime/kin/kinInboxModel");
  const { makeKinFixtureMessages } = await import("@t3tools/client-runtime/kin/kinChatFixtures");
  const [posted] = makeKinFixtureMessages(1);
  const allowed = Atom.make(true);
  const synced = (value: unknown) => AsyncResult.success({ value, live: true, savedAt: null });
  const at = "2026-11-30T09:00:00.000Z";
  const chats = new Map(
    Object.entries(WORKING).map(([chatId, agents]) => [
      chatId,
      Atom.make(
        synced({
          ...emptyKinChat,
          presence: agents.map((agentId, index) => ({
            agentId,
            wakeupId: `w-${agentId}`,
            state: "working",
            label: "Reading records",
            startedAt: `2026-11-30T09:00:0${index}.000Z`,
            since: at,
          })),
        }),
      ),
    ]),
  );
  const chat = Atom.make(synced(emptyKinChat));
  const group = (chatId: string) => ({
    orgId: "org-1",
    chatId,
    kind: "team_group",
    title: "Invented: Van crew",
    teamId: null,
    lastSeq: 0,
    lastMessageAt: null,
    createdAt: at,
    archivedAt: null,
    members: [],
    lastMessage: null,
    unread: 0,
  });
  const member = (chatId: string, principal: unknown, memberId: string, role: string) => ({
    orgId: "org-1",
    chatId,
    memberId,
    principal,
    role,
    joinedAt: at,
    leftAt: null,
    mutedUntil: null,
  });
  const summary = (chatId: string) =>
    chatId.startsWith("direct-")
      ? {
          ...group(chatId),
          kind: "direct",
          title: null,
          members: [
            member(chatId, { _tag: "agent", agentId: "agent-finn" }, "m-finn", "member"),
            member(chatId, { _tag: "person", personId: "p-1" }, "m-me", "owner"),
          ],
        }
      : group(chatId);
  const inbox = Atom.make(synced({ chats: Object.keys(WORKING).map(summary) }));
  const members = Atom.make(AsyncResult.success({ chat: group("chat-one"), members: [] }));
  const orgs = Atom.make(AsyncResult.success({ orgs: [], me: [] }));
  return {
    ...real,
    kinClient: {
      ...real.kinClient,
      chat: ({ input }: { readonly input: { readonly chatId: string } }) =>
        chats.get(input.chatId) ?? chat,
      inbox: () => inbox,
      orgs: () => orgs,
      chatMembers: () => members,
      leadInterrupt: {
        label: "test:leadInterrupt",
        permissionAtom: () => allowed,
        run: commandRun(
          async (_registry: unknown, { input }: { readonly input: Record<string, unknown> }) => {
            host.stopped.push(input.wakeupId);
            return host.stopFails
              ? AsyncResult.failure(Cause.fail(new Refused({ reason: "not_allowed", message: "" })))
              : AsyncResult.success({});
          },
        ),
      },
      send: {
        label: "test:send",
        permissionAtom: () => allowed,
        run: commandRun(
          async (_registry: unknown, { input }: { readonly input: Record<string, unknown> }) => {
            host.sends.push(input);
            return host.refuse === null
              ? AsyncResult.success({
                  ...posted,
                  messageId: `posted-${String(input.clientMessageId)}`,
                  chatId: input.chatId,
                  clientMessageId: input.clientMessageId,
                  body: input.body,
                })
              : AsyncResult.failure(
                  Cause.fail(new Refused({ reason: "not_allowed", message: host.refuse })),
                );
          },
        ),
      },
    } as never,
  };
});

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { KinChatView } from "./KinChatView";

function setup(refuse: string | null, stopFails = false) {
  // Unsent messages survive a reload in the app; a run here starts with none.
  window.localStorage.removeItem("t3code:kin:outbox");
  host.sends = [];
  host.refuse = refuse;
  host.stopped = [];
  host.stopFails = stopFails;
}

const screen = (chatId: string) =>
  render(
    <AppAtomRegistryProvider>
      <KinChatView environmentId={EnvironmentId.make("env-1")} orgId="org-1" chatId={chatId} />
    </AppAtomRegistryProvider>,
  );

// Each test writes in its own chat: the outbox is one per page, like the app's.
describe("sending from a chat", () => {
  it("sends what was typed once, to this chat, and empties the box", async () => {
    setup(null);
    await using _screen = await screen("chat-a");
    const box = page.getByRole("textbox");
    await userEvent.type(box, "Invented: the van is booked for Saturday");
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{Enter}");

    await expect.element(box).toHaveValue("");
    await expect.element(page.getByText("Sending…")).not.toBeInTheDocument();
    expect(host.sends).toHaveLength(1);
    expect(host.sends[0]).toMatchObject({
      chatId: "chat-a",
      body: "Invented: the van is booked for Saturday",
    });
  });

  it("keeps the box focused after a clicked Send", async () => {
    setup(null);
    await using _screen = await screen("chat-c");
    const box = page.getByRole("textbox");
    await userEvent.type(box, "Invented: the van is booked for Saturday");
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await expect.element(box).toHaveValue("");
    await expect.element(box).toHaveFocus();
    expect(host.sends).toHaveLength(1);
  });

  it("shows the host's refusal on the message, and Edit puts its words back in the box", async () => {
    setup("refused");
    await using _screen = await screen("chat-b");
    const box = page.getByRole("textbox");
    await userEvent.type(box, "Invented: the van is booked for Saturday");
    await userEvent.keyboard("{Enter}");

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Not sent: you can't post here");
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await expect.element(box).toHaveValue("Invented: the van is booked for Saturday");
    expect(host.sends).toHaveLength(1);
  });
});

// The Send spot is Stop while an agent here works and the box is empty; the working line has none.
describe("Stop sits where Send is", () => {
  it("stops the one working agent from the composer, and the line says it is stopping", async () => {
    setup(null);
    await using _screen = await screen("chat-one");
    const stop = page.getByRole("button", { name: "Stop Ada" });
    await expect.element(stop).toBeVisible();
    expect(page.getByRole("button", { name: /^Stop/ }).all()).toHaveLength(1);

    const box = page.getByRole("textbox");
    await userEvent.type(box, "x");
    await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();
    expect(stop.query()).toBeNull();
    await userEvent.clear(box);
    // Enter in an empty box sends nothing and stops nothing.
    await userEvent.keyboard("{Enter}");
    await expect.element(stop).toBeVisible();
    expect(host.stopped).toEqual([]);

    await userEvent.click(stop);
    const stopping = page.getByRole("button", { name: "Stopping…" });
    await expect.element(stopping).toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByRole("status").filter({ hasText: /^Stopping…$/ })).toBeVisible();
    // Once Stop is pressed, the person's place is the box again.
    await expect.element(box).toHaveFocus();
    // aria-disabled keeps it focusable; a second click still asks nothing of the host.
    await userEvent.click(stopping, { force: true });
    expect(host.stopped).toEqual(["w-agent-ada"]);
  });

  it("asks which agent while two work, and Stop all stops both", async () => {
    setup(null);
    await using _screen = await screen("chat-two");
    await userEvent.click(page.getByRole("button", { name: "Stop", exact: true }));
    const menu = page.getByRole("menu");
    await expect.element(menu.getByRole("menuitem", { name: "Stop Ada" })).toBeVisible();
    await expect.element(menu.getByRole("menuitem", { name: "Stop Finn" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    expect(host.stopped).toEqual([]);

    await userEvent.click(page.getByRole("button", { name: "Stop", exact: true }));
    await userEvent.click(page.getByRole("menuitem", { name: "Stop all" }));
    await expect.element(page.getByRole("button", { name: "Stopping…" })).toBeVisible();
    expect(host.stopped).toEqual(["w-agent-ada", "w-agent-finn"]);
  });

  it("offers to try again when the host refuses the Stop", async () => {
    setup(null, true);
    await using _screen = await screen("chat-fail");
    await userEvent.click(page.getByRole("button", { name: "Stop Ada" }));
    await expect.element(page.getByRole("button", { name: "Try stopping again" })).toBeVisible();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Couldn't stop");
  });

  it("keeps Send in place for a moment after this person sends, so a double click can't stop", async () => {
    setup(null);
    await using _screen = await screen("chat-hold");
    const box = page.getByRole("textbox");
    await userEvent.type(box, "Invented: and bring the ladder");
    await userEvent.keyboard("{Enter}");
    await expect.element(box).toHaveValue("");
    expect(page.getByRole("button", { name: "Stop Ada" }).query()).toBeNull();
    // The hold ends on its own, and the spot is Stop again.
    await expect.element(page.getByRole("button", { name: "Stop Ada" })).toBeVisible();
    expect(host.stopped).toEqual([]);
  });
});

describe("a message set to wait for the reply", () => {
  it("stays in the box, said so, when this browser can't save it", async () => {
    setup(null);
    window.localStorage.removeItem("t3code:kin:waiting");
    await using _screen = await screen("direct-full");
    const setItem = Storage.prototype.setItem;
    using _full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === "t3code:kin:waiting") throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    const box = page.getByRole("textbox");
    await userEvent.type(box, "Invented: also bring the ladder");
    await userEvent.click(page.getByRole("button", { name: "Choose when to send" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Send after the reply/ }));

    await expect
      .element(page.getByRole("alert").filter({ hasText: "Not set to wait" }))
      .toBeVisible();
    await expect.element(box).toHaveValue("Invented: also bring the ladder");
    expect(page.getByText("Waiting", { exact: true }).query()).toBeNull();
    expect(host.sends).toEqual([]);
  });

  it("makes one waiting message of one draft, however often the shortcut is pressed while it saves", async () => {
    setup(null);
    window.localStorage.removeItem("t3code:kin:waiting");
    await using _screen = await screen("direct-twice");
    const box = page.getByRole("textbox");
    await userEvent.type(box, "Invented: also bring the ladder");
    // Another tab is mid-write: this one's save waits for it.
    let release = () => {};
    await new Promise<void>((granted) => {
      void navigator.locks.request(
        "t3code:kin:waiting",
        () =>
          new Promise<void>((done) => {
            release = done;
            granted();
          }),
      );
    });
    const mod = navigator.platform.includes("Mac") ? "Meta" : "Control";
    try {
      await userEvent.keyboard(`{${mod}>}{Enter}{Enter}{/${mod}}`);
    } finally {
      release();
    }

    await expect.element(box).toHaveValue("");
    await expect.element(page.getByText("Waiting", { exact: true })).toBeVisible();
    const stored = JSON.parse(window.localStorage.getItem("t3code:kin:waiting")!);
    expect(stored.records.map((record: { body: string }) => record.body)).toEqual([
      "Invented: also bring the ladder",
    ]);
    expect(host.sends).toEqual([]);
  });
});
