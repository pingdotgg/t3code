import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { directRoom } from "./directRoom";
import { readProjectFile } from "./projectLink";
import { MultiplayerRoom } from "./MultiplayerRoom";
import { SharedConversation } from "./SharedConversation";

it("publishes only reviewed text and never forwards a room message automatically", async () => {
  const root = await navigator.storage.getDirectory();
  const room = await root.getDirectoryHandle("Edit room", { create: true });
  const quote = vi.fn(() => true);
  vi.stubGlobal("showDirectoryPicker", async () => room);
  try {
    await using screen = await render(
      <MultiplayerRoom latestReply={() => "Private model answer"} onQuote={quote} />,
    );
    await screen.getByRole("button", { name: "Multiplayer" }).click();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Choose room folder").click();
    await page.getByRole("textbox", { name: "Display name" }).fill("Alice");
    await button("Review latest reply").click();
    const field = page.getByRole("textbox", { name: "Message the room" });
    await expect.element(field).toHaveValue("Private model answer");
    await field.fill("Reviewed excerpt");
    await button("Post to room").click();
    await expect.element(page.getByText("Reviewed excerpt", { exact: true })).toBeVisible();
    const file = await room.getFileHandle("ffffffff-ffff-ffff-ffff-ffffffffffff.turn.json", {
      create: true,
    });
    const writer = await file.createWritable();
    await writer.write('{"author":"Bob","prompt":"Check the intro","reply":"Clip three"}');
    await writer.close();
    await expect.element(page.getByText("Clip three")).toBeVisible();
    expect(quote).not.toHaveBeenCalled();
    await button("Quote in draft").first().click();
    expect(quote).toHaveBeenCalledWith("\n> Check the intro\n> Clip three\n");
    await screen.getByRole("button", { name: "Multiplayer" }).click();
    await button("Leave room").click();
    await expect.element(button("Choose room folder")).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
    await root.removeEntry(room.name, { recursive: true });
  }
});

async function edit(handle: FileSystemFileHandle, text: string) {
  const stream = await handle.createWritable();
  await stream.write(text);
  await stream.close();
}
const read = async (handle: FileSystemFileHandle) => (await handle.getFile()).text();
it("keeps agent drafts private and allows revocable, read-only project access", async ({
  onTestFinished,
}) => {
  const quote = vi.fn(() => true);
  const pick = vi.fn<() => Promise<FileSystemFileHandle[]>>();
  vi.stubGlobal("showOpenFilePicker", pick);
  const add = vi.fn(async () => "/projects/Project");
  const view = (key: string, projectKey = "host") => (
    <>
      <MultiplayerRoom
        key={key}
        projectKey={projectKey}
        latestReply={() => "Private answer"}
        onQuote={quote}
      />
      <MultiplayerRoom
        projectKey="guest"
        importProject={add}
        latestReply={() => ""}
        onQuote={quote}
      />
    </>
  );
  await using screen = await render(view("one"));
  const open = (i: number) => screen.getByRole("button", { name: "Multiplayer" }).nth(i).click();
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const field = (name: string) => page.getByRole("textbox", { name });
  async function code() {
    const box = field("Connection code");
    await expect.element(box, { timeout: 8000 }).toBeVisible();
    return (box.element() as HTMLTextAreaElement).value;
  }
  await open(0);
  await click("Create invite");
  const invite = await code();
  await userEvent.keyboard("{Escape}");
  await open(1);
  await field("Paste invite").fill("not a code");
  await click("Join room");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await field("Paste invite").fill(invite);
  await click("Join room");
  const answer = await code();
  await userEvent.keyboard("{Escape}");
  await open(0);
  await field("Paste reply").fill(invite);
  await click("Connect");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await field("Paste reply").fill(answer);
  await click("Connect");
  await field("Display name").fill("Alice");
  await field("Message the room").fill("Review the intro");
  await click("Post to room");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await expect.element(page.getByText("Review the intro", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Private answer")).not.toBeInTheDocument();
  await field("Display name").fill("Bob");
  await field("Message the room").fill("Use clip two");
  await click("Post to room");
  await userEvent.keyboard("{Escape}");
  await open(0);
  await expect.element(page.getByText("Use clip two", { exact: true })).toBeVisible();
  expect(quote).not.toHaveBeenCalled();

  const disk = await navigator.storage.getDirectory();
  const project = await disk.getDirectoryHandle("Project", { create: true });
  const nested = await project.getDirectoryHandle("Footage", { create: true });
  const result = await disk.getFileHandle("download.txt", { create: true });
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    await disk.removeEntry("Project", { recursive: true });
    await disk.removeEntry("download.txt");
  });
  const contents = "storyboard " + "a".repeat(88000) + " finish";
  const file = await nested.getFileHandle("notes.txt", { create: true });
  const writer = await file.createWritable();
  await writer.write(contents);
  await writer.close();
  await nested.getFileHandle(".env", { create: true });
  await nested.getFileHandle("private.pem", { create: true });
  vi.stubGlobal("showDirectoryPicker", async () => project);
  vi.stubGlobal("showSaveFilePicker", async () => result);
  await click("Share project folder");
  await click("Share read-only");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await click("Browse files");
  await click("Footage");
  await click("notes.txt");
  await expect.element(page.getByText("First 32 KB only")).toBeVisible();
  await expect.element(page.getByText(".env")).not.toBeInTheDocument();
  await expect.element(page.getByText("private.pem")).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "Footage/notes.txt" }).click();
  await click("Back");
  expect(add).not.toHaveBeenCalled();
  await click("Add as project");
  await expect.element(page.getByText(/Project added to the sidebar/)).toBeVisible();
  expect(add).toHaveBeenCalledWith("Project", [
    { relativePath: "Footage/notes.txt", createBase64: btoa(contents) },
  ]);
  await click("Footage");
  await click("Save as");
  await expect.poll(async () => (await result.getFile()).size).toBe(contents.length);
  expect(await (await result.getFile()).text()).toBe(contents);
  await userEvent.keyboard("{Escape}");
  await open(0);
  await click("Stop sharing");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await expect.element(page.getByRole("button", { name: "notes.txt" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await open(0);
  const left = await project.getFileHandle("sync.txt", { create: true });
  const right = await nested.getFileHandle("sync.txt", { create: true });
  pick.mockResolvedValueOnce([left]).mockResolvedValueOnce([right]);
  await click("Choose files to sync");
  await click("Start two-way sync");
  await expect.element(page.getByText("Waiting for matching files")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await open(1);
  await click("Choose files to sync");
  await click("Start two-way sync");
  await expect.element(page.getByRole("dialog").getByText("Syncing")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await edit(left, "hello");
  await expect.poll(() => read(right), { timeout: 6000 }).toBe("hello");
  await edit(right, "world");
  await expect.poll(() => read(left), { timeout: 6000 }).toBe("world");
  await Promise.all([edit(left, "left"), edit(right, "right")]);
  await open(0);
  await expect.element(page.getByText(/Sync paused. Check/), { timeout: 6000 }).toBeVisible();
  expect(await read(left)).toBe("left");
  expect(await read(right)).toBe("right");
  await edit(right, "left");
  pick.mockResolvedValueOnce([left]).mockResolvedValueOnce([right]);
  await click("Choose files to sync");
  await click("Start two-way sync");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await click("Choose files to sync");
  await click("Start two-way sync");
  await expect.element(page.getByRole("dialog").getByText("Syncing")).toBeVisible();
  await click("Stop sync");
  await userEvent.keyboard("{Escape}");
  await open(0);
  await expect.element(page.getByRole("button", { name: "Choose files to sync" })).toBeVisible();
  await click("Leave room");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await expect
    .element(page.getByText("Connection ended. Start a new invite to reconnect."))
    .toBeVisible();
});
it("isolates project rooms and syncs approved folders across thread changes", async ({
  onTestFinished,
}) => {
  const view = (key: string, projectKey = "folderHost") => (
    <>
      <MultiplayerRoom
        key={key}
        projectKey={projectKey}
        latestReply={() => ""}
        onQuote={undefined}
      />
      <MultiplayerRoom projectKey="folderGuest" latestReply={() => ""} onQuote={undefined} />
    </>
  );
  await using screen = await render(view("one"));
  const open = (i: number) => screen.getByRole("button", { name: "Multiplayer" }).nth(i).click();
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const field = (name: string) => page.getByRole("textbox", { name });
  async function code() {
    const box = field("Connection code");
    await expect.element(box, { timeout: 8000 }).toBeVisible();
    return (box.element() as HTMLTextAreaElement).value;
  }
  await open(0);
  await click("Create invite");
  const invite = await code();
  await userEvent.keyboard("{Escape}");
  await open(1);
  await field("Paste invite").fill(invite);
  await click("Join room");
  const answer = await code();
  await userEvent.keyboard("{Escape}");
  await open(0);
  await field("Paste reply").fill(answer);
  await click("Connect");
  await field("Display name").fill("Alice");
  await field("Message the room").fill("Review the intro");
  await click("Post to room");
  const disk = await navigator.storage.getDirectory();
  const project = await disk.getDirectoryHandle("FolderTest", { create: true });
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    await disk.removeEntry("FolderTest", { recursive: true });
  });
  const source = await project.getDirectoryHandle("source", { create: true });
  const copy = await project.getDirectoryHandle("copy", { create: true });
  const captions = await source.getDirectoryHandle("captions", { create: true });
  const original = await captions.getFileHandle("intro.srt", { create: true });
  const large = "12345678".repeat(140000);
  await edit(original, large);
  await source.getFileHandle(".env.txt", { create: true });
  vi.stubGlobal(
    "showDirectoryPicker",
    vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(copy),
  );
  await click("Sync folder");
  await expect.element(page.getByText("source", { exact: true })).toBeVisible();
  await click("Start two-way sync");
  await expect.element(page.getByText("Waiting for matching files")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await open(1);
  await click("Sync folder");
  await expect.element(page.getByText("copy", { exact: true })).toBeVisible();
  await click("Start two-way sync");
  await expect.element(page.getByRole("dialog").getByText("Syncing")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await screen.rerender(view("two", "other"));
  await open(0);
  await expect.element(page.getByRole("button", { name: "Create invite" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .poll(
      async () => {
        try {
          return await read(
            await (await copy.getDirectoryHandle("captions")).getFileHandle("intro.srt"),
          );
        } catch {
          return null;
        }
      },
      { timeout: 8000 },
    )
    .toBe(large);
  await expect(copy.getFileHandle(".env.txt")).rejects.toThrow();
  const added = await copy.getFileHandle("new.md", { create: true });
  await edit(added, "second");
  await expect
    .poll(
      async () => {
        try {
          return await read(await source.getFileHandle("new.md"));
        } catch {
          return null;
        }
      },
      { timeout: 8000 },
    )
    .toBe("second");
  await screen.rerender(view("three"));
  await open(0);
  await expect.element(page.getByText("Review the intro", { exact: true })).toBeVisible();
  await source.removeEntry("new.md");
  await expect.element(page.getByText(/Sync paused. Check/), { timeout: 8000 }).toBeVisible();
  expect(await read(added)).toBe("second");
  await click("Leave room");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await expect
    .element(page.getByText("Connection ended. Start a new invite to reconnect."))
    .toBeVisible();
});

it("revokes file handles between chunks and rejects peer paths", async ({ onTestFinished }) => {
  const disk = await navigator.storage.getDirectory();
  const project = await disk.getDirectoryHandle("Revocation", { create: true });
  onTestFinished(() => disk.removeEntry("Revocation", { recursive: true }));
  const file = await project.getFileHandle("file.webm", { create: true });
  const source = await file.createWritable();
  await source.write("x".repeat(90000));
  await source.close();
  const invite = Promise.withResolvers<string>();
  const answer = Promise.withResolvers<string>();
  const ready = Promise.withResolvers<void>();
  const shared = Promise.withResolvers<string>();
  const connections: RTCPeerConnection[] = [];
  const NativePeer = RTCPeerConnection;
  vi.stubGlobal(
    "RTCPeerConnection",
    class extends NativePeer {
      constructor(config?: RTCConfiguration) {
        super(config);
        connections.push(this);
      }
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const states: string[] = [];
  const host = directRoom({
    stun: false,
    receive: vi.fn(),
    folder: vi.fn(),
    status(state, code) {
      states.push(state);
      if (state === "invite" && code) invite.resolve(code);
      if (state === "connected") ready.resolve();
    },
  });
  onTestFinished(() => host.close());
  const offerCode = await invite.promise;
  expect(() =>
    directRoom({
      stun: false,
      invite: offerCode,
      pinned: "0".repeat(64),
      status: vi.fn(),
      receive: vi.fn(),
      folder: vi.fn(),
    }),
  ).toThrow("Unexpected peer");
  const guest = directRoom({
    stun: false,
    invite: offerCode,
    receive: vi.fn(),
    folder(root) {
      if (root) shared.resolve(root.id);
    },
    status(state, code) {
      if (state === "answer" && code) answer.resolve(code);
    },
  });
  onTestFinished(() => guest.close());
  await host.accept(await answer.promise);
  await ready.promise;
  const connection = connections[0];
  if (!connection) throw new Error("Missing peer");
  for (const state of ["disconnected", "connected"]) {
    Object.defineProperty(connection, "connectionState", { configurable: true, value: state });
    connection.dispatchEvent(new Event("connectionstatechange"));
  }
  expect(states.slice(-2)).toEqual(["reconnecting", "connected"]);
  host.files.share(project);
  const id = await shared.promise;
  expect((await guest.files.request("../file.txt", 0)).kind).toBe("error");
  const list = await guest.files.request(id, 0);
  if (list.kind !== "list" || !list.items[0]) throw new Error("Missing file");
  const handle = list.items[0].id;
  const target = await project.getFileHandle("copy.txt", { create: true });
  const metadata = await file.getFile();
  const options = {
    id: handle,
    size: metadata.size,
    modified: metadata.lastModified,
    start: 0,
    end: 1,
    format: "1:1" as const,
    mute: true,
  };
  const finish = vi.fn(async () => {});
  guest.files.render.watch(
    {
      workspace: {
        stage: async () => true,
        read: async () => JSON.stringify({ ...options, id: "other" }),
        finish,
      },
      duration: 2,
      path: "job.json",
      result: "job.result.json",
    },
    { item: list.items[0], size: metadata.size, modified: metadata.lastModified },
  );
  await expect.poll(() => host.files.render.snapshot().incoming?.phase).toBe("review");
  expect(host.files.render.snapshot().incoming?.clip.id).toBe(handle);
  await host.files.render.approve(async () => file);
  await expect.poll(() => guest.files.render.snapshot().outgoing?.phase).toBe("failed");
  expect(finish).toHaveBeenCalledWith("job.result.json", JSON.stringify({ phase: "failed" }));
  expect((await file.getFile()).size).toBe(metadata.size);
  guest.files.render.request(file.name, options);
  await expect.poll(() => host.files.render.snapshot().incoming?.phase).toBe("review");
  const writer = await target.createWritable();
  const revoke = vi.fn(() => host.files.share());
  try {
    await expect(
      readProjectFile(guest.files, handle, new AbortController().signal, writer, revoke),
    ).rejects.toThrow();
    expect(revoke).toHaveBeenCalledTimes(1);
  } finally {
    await writer.abort();
  }
  expect(host.files.render.snapshot().incoming).toBeUndefined();
  expect((await target.getFile()).size).toBe(0);
  expect((await guest.files.request(handle, 0)).kind).toBe("error");
});

it("relays group posts to viewers and removes one participant without disrupting others", async ({
  onTestFinished,
}) => {
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle("Alice only", { create: true });
  vi.stubGlobal("showDirectoryPicker", async () => folder);
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    await root.removeEntry(folder.name, { recursive: true });
  });
  const quote = vi.fn(() => true);
  await using screen = await render(
    <>
      {["owner", "alice", "bob", "reader"].map((key) => (
        <MultiplayerRoom key={key} projectKey={key} latestReply={() => ""} onQuote={quote} />
      ))}
    </>,
  );
  const open = (i: number) => screen.getByRole("button", { name: "Multiplayer" }).nth(i).click();
  const close = () => userEvent.keyboard("{Escape}");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const field = (name: string) => page.getByRole("textbox", { name });
  async function code() {
    const box = field("Connection code");
    await expect.element(box).toBeVisible();
    return (box.element() as HTMLTextAreaElement).value;
  }
  async function invite(i: number) {
    await button(i === 1 ? "Create invite" : "Invite another person").click();
    const offer = await code();
    await close();
    await open(i);
    await field("Paste invite").fill(offer);
    await button("Join room").click();
    const reply = await code();
    await close();
    await open(0);
    await field("Paste reply").fill(reply);
    await button("Connect").click();
    await expect.element(page.getByText("Participants (" + (i + 1) + ")")).toBeVisible();
  }
  await open(0);
  await invite(1);
  await button("Share project folder").click();
  await button("Share read-only").click();
  await invite(2);
  await button("Editor #2").click();
  await expect.element(button("Share project folder")).toBeVisible();
  await page.getByRole("checkbox", { name: /Viewer/ }).click();
  await invite(3);
  await close();
  await open(1);
  await expect.element(button("Browse files")).toBeVisible();
  await field("Display name").fill("Alice");
  await field("Message the room").fill("Cut at 5s");
  await button("Post to room").click();
  await expect.element(page.getByText("Cut at 5s")).toBeVisible();
  await close();
  await open(3);
  await expect.element(page.getByText("Cut at 5s")).toBeVisible();
  await expect.element(field("Message the room")).not.toBeInTheDocument();
  await expect.element(button("Share project folder")).not.toBeInTheDocument();
  await expect.element(button("Browse files")).not.toBeInTheDocument();
  await close();
  await open(2);
  await expect.element(page.getByText("Cut at 5s")).toBeVisible();
  await expect.element(button("Browse files")).not.toBeInTheDocument();
  await close();
  await open(0);
  await button("Remove").first().click();
  await close();
  await open(2);
  await expect.element(page.getByText("Participants (3)")).toBeVisible();
  await expect.element(page.getByText("Cut at 5s")).toBeVisible();
  await field("Display name").fill("Bob");
  await field("Message the room").fill("Ready to render");
  await button("Post to room").click();
  await close();
  await open(3);
  await expect.element(page.getByText("Ready to render")).toBeVisible();
  expect(quote).not.toHaveBeenCalled();
  await close();
  await open(0);
  await button("Leave room").click();
});

it("streams only reviewed turns to the other composer and stops without dispatching", async () => {
  const quote = vi.fn(() => true);
  const projection = (prompt: string, text: string, status: string) => ({
    runs: [{ id: "same-run", userMessageId: "user", status }],
    messages: [
      { id: "user", runId: "same-run", role: "user", text: prompt },
      { id: "private", runId: "other", role: "assistant", text: "Hidden reply" },
      { id: "answer", runId: "same-run", role: "assistant", text },
    ],
  });
  const shareNextTurn: { current: ((messageId: string) => void) | null } = { current: null };
  const view = (first: string, second: string, status = "running") => (
    <>
      {["live-owner", "live-guest"].map((key) => (
        <MultiplayerRoom key={key} projectKey={key} latestReply={() => ""} onQuote={quote} />
      ))}
      <SharedConversation
        projectKey="live-owner"
        shareNextTurn={shareNextTurn}
        projection={projection("First prompt", first, status)}
        quote={quote}
      />
      <SharedConversation
        projectKey="live-guest"
        projection={projection("Second prompt", second, "running")}
        quote={quote}
      />
    </>
  );
  await using screen = await render(view("Opening", "Responding"));
  const open = (i: number) => screen.getByRole("button", { name: "Multiplayer" }).nth(i).click();
  const field = (name: string) => page.getByRole("textbox", { name });
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  async function code() {
    const box = field("Connection code");
    await expect.element(box).toBeVisible();
    return (box.element() as HTMLTextAreaElement).value;
  }
  await open(0);
  await click("Create invite");
  const invite = await code();
  await userEvent.keyboard("{Escape}");
  await open(1);
  await field("Paste invite").fill(invite);
  await click("Join room");
  const reply = await code();
  await userEvent.keyboard("{Escape}");
  await open(0);
  await field("Paste reply").fill(reply);
  await click("Connect");
  await expect.element(page.getByText("Participants (2)")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  const panels = page.getByRole("region", { name: "Shared conversation" });
  const owner = panels.nth(0);
  const guest = panels.nth(1);
  for (const panel of [owner, guest]) {
    await panel.getByRole("button", { name: "Review latest turn" }).click();
    if (panel === owner)
      await expect.element(guest.getByText("First prompt")).not.toBeInTheDocument();
    await panel.getByRole("button", { name: "Share this turn" }).click();
  }
  await expect.element(owner.getByText("Responding", { exact: true })).toBeVisible();
  await expect.element(guest.getByText("Opening", { exact: true })).toBeVisible();
  await screen.rerender(view("Finished", "Working", "completed"));
  await expect.element(guest.getByText("Finished", { exact: true })).toBeVisible();
  await expect.element(owner.getByText("Working", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Hidden reply")).not.toBeInTheDocument();
  await expect.element(guest.getByText("Opening", { exact: true })).not.toBeInTheDocument();
  await guest.getByRole("button", { name: "Stop sharing turn" }).click();
  await expect.element(owner.getByText("Sharing stopped")).toBeVisible();
  await screen.rerender(view("Finished", "Private continuation", "completed"));
  expect(quote).not.toHaveBeenCalled();
  await guest
    .getByRole("article")
    .filter({ hasText: "First prompt" })
    .getByRole("button", { name: "Quote in draft" })
    .click();
  expect(quote).toHaveBeenCalledExactlyOnceWith("\n> First prompt\n> Finished\n");
  await guest.getByRole("button", { name: "Quote recent conversation in draft" }).click();
  expect(quote).toHaveBeenLastCalledWith(
    "\n> #0 Host\n> First prompt\n> Finished\n\n\n> #1 Editor\n> Second prompt\n> Working\n",
  );
  await expect.element(owner.getByText("Private continuation")).not.toBeInTheDocument();
  expect(shareNextTurn.current).toBeNull();
  await owner.getByRole("checkbox").click();
  shareNextTurn.current?.("user");
  await expect.element(guest.getByText("Finished", { exact: true }).nth(1)).toBeVisible();
  expect(shareNextTurn.current).toBeNull();
  await open(0);
  await click("Leave room");
});
