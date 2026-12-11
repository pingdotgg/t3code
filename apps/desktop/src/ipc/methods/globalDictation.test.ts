import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- exercise the native helper's JSON-lines protocol with real Node streams
import * as NodeStream from "node:stream";
import type { WebContents } from "electron";
import { expect, it, vi } from "vite-plus/test";
import { bindGlobalDictationHelper } from "./globalDictationHelper.ts";

function setup() {
  const child = Object.assign(new NodeEvents.EventEmitter(), {
    stdout: new NodeStream.PassThrough(),
    stdin: new NodeStream.PassThrough(),
    kill: vi.fn(),
  });
  const contents = Object.assign(new NodeEvents.EventEmitter(), {
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const stopped = vi.fn();
  const session = bindGlobalDictationHelper(
    child as unknown as Parameters<typeof bindGlobalDictationHelper>[0],
    contents as unknown as WebContents,
    stopped,
  );
  return { child, contents, stopped, session };
}

it("inserts only a released session once and shuts down on renderer reload", () => {
  const { child, contents, stopped, session } = setup();
  child.stdout.write('{"type":"start","id":"1"}\n');
  session.finish("1", "early");
  child.stdout.write('{"type":"stop","id":"1"}\n');
  session.finish("stale", "old");
  session.finish("1", "hello\nworld");
  session.finish("1", "duplicate");
  expect(JSON.parse(child.stdin.read().toString())).toEqual({
    type: "insert",
    id: "1",
    text: "hello\nworld",
  });
  expect(contents.send).toHaveBeenCalledTimes(2);
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  expect(stopped).not.toHaveBeenCalled();
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(child.kill).toHaveBeenCalledOnce();
  child.emit("close");
  expect(stopped).toHaveBeenCalledOnce();
  expect(contents.send).toHaveBeenCalledTimes(2);
});

it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  "reports missing permissions after releasing the session (%s, %s)",
  (accessibility, inputMonitoring) => {
    const { child, contents, stopped } = setup();
    const event = { type: "permissions", accessibility, inputMonitoring };
    contents.send.mockImplementation(() => expect(stopped).toHaveBeenCalledOnce());
    child.stdout.write(JSON.stringify(event) + "\n");
    expect(contents.send).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    expect(contents.send.mock.calls.map(([, payload]) => payload)).toEqual([event]);
  },
);

it.each([true, false])("reports unexpected exit with accessibility %s", (accessibility) => {
  const { child, contents } = setup();
  const event = { type: "permissions", accessibility, inputMonitoring: true };
  child.stdout.write(JSON.stringify(event) + "\n");
  if (accessibility) expect(contents.send.mock.calls[0]?.[1]).toEqual(event);
  child.emit("close", 1, null);
  expect(contents.send.mock.lastCall?.[1]).toEqual({
    type: "error",
    message: "Global dictation helper exited.",
  });
});
