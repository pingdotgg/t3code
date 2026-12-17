import { expect, it, vi } from "vite-plus/test";
import { createProjectConversation } from "./projectConversation.ts";

it("assigns authors by connection and rejects forged, read-only and revoked posts", () => {
  const append = vi.fn();
  const room = createProjectConversation(append);
  const send = vi.fn();
  room.join(1, { viewer: false, send: vi.fn(), drop: vi.fn() });
  room.join(2, { viewer: true, send, drop: vi.fn() });
  const entry = { author: "Host", prompt: "Hello" };
  room.receive(1, { kind: "post", member: 0, sequence: 12, ...entry });
  room.receive(2, { kind: "membership", member: 2, count: 4, viewer: false });
  room.receive(2, { kind: "submit", ...entry });
  room.receive(1, { kind: "submit", ...entry });
  room.remove(1);
  room.receive(1, { kind: "submit", ...entry });
  expect(append).toHaveBeenCalledExactlyOnceWith({
    kind: "post",
    member: 1,
    sequence: 1,
    ...entry,
  });
  expect(send.mock.calls).toEqual([
    [{ kind: "membership", member: 2, count: 3, viewer: true }],
    [{ kind: "post", member: 1, sequence: 1, ...entry }],
    [{ kind: "membership", member: 2, count: 2, viewer: true }],
  ]);
});

it("keeps delivering to healthy participants when a peer stops accepting data", () => {
  const room = createProjectConversation(vi.fn());
  const send = vi.fn();
  const stalled = vi.fn();
  room.join(1, { viewer: false, send: stalled, drop: () => room.remove(1) });
  room.join(2, { viewer: false, send, drop: vi.fn() });
  stalled.mockImplementation(() => {
    throw new Error("Unavailable");
  });
  room.publish({ author: "Host", prompt: "First" });
  room.publish({ author: "Host", prompt: "Second" });
  expect(send).toHaveBeenLastCalledWith({
    kind: "post",
    member: 0,
    sequence: 2,
    author: "Host",
    prompt: "Second",
  });
  expect(stalled).toHaveBeenCalledTimes(3);
});

it("stops a removed publisher's live reply and keeps a different participant's stream live", () => {
  const append = vi.fn();
  const hub = createProjectConversation(append);
  const send = vi.fn();
  for (const id of [1, 2]) hub.join(id, { viewer: false, send, drop: vi.fn() });
  const update = {
    kind: "submit",
    prompt: "Draft",
    author: "Editor",
    turn: { id: "local", state: "live", reply: "First" },
  } as const;
  hub.receive(1, update);
  hub.receive(2, update);
  hub.remove(1);
  hub.receive(1, update);
  expect(append).toHaveBeenLastCalledWith(
    expect.objectContaining({ member: 1, turn: { ...update.turn, state: "stopped" } }),
  );
  hub.receive(2, { ...update, turn: { ...update.turn, state: "done", reply: "Second" } });
  expect(append).toHaveBeenLastCalledWith(
    expect.objectContaining({
      member: 2,
      sequence: 4,
      turn: { id: "local", state: "done", reply: "Second" },
    }),
  );
});

it("does not let a guest assign identities or publish typing for a viewer", () => {
  const append = vi.fn();
  const update = vi.fn();
  const hub = createProjectConversation(append, { key: () => "a".repeat(64), update });
  const editor = "b".repeat(64);
  const viewer = "c".repeat(64);
  hub.join(1, { deviceKey: editor, viewer: false, send: vi.fn(), drop: vi.fn() });
  hub.join(2, { deviceKey: viewer, viewer: true, send: vi.fn(), drop: vi.fn() });
  update.mockClear();
  hub.receive(2, { kind: "typing", active: true });
  hub.receive(1, { kind: "presence", people: [] });
  expect(update).not.toHaveBeenCalled();
  hub.receive(1, { kind: "typing", active: true });
  hub.receive(1, { kind: "typing", active: true });
  expect(update).toHaveBeenCalledExactlyOnceWith({
    kind: "presence",
    people: [
      { member: 0, deviceKey: "a".repeat(64), viewer: false, typing: false },
      { member: 1, deviceKey: editor, viewer: false, typing: true },
      { member: 2, deviceKey: viewer, viewer: true, typing: false },
    ],
  });
  hub.receive(1, { kind: "submit", author: "Host", prompt: "hello" });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ member: 1, deviceKey: editor }));
});
