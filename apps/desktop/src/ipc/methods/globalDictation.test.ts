import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- exercise the native helper's JSON-lines protocol with real Node streams
import * as NodeStream from "node:stream";
import type { WebContents } from "electron";
import { expect, it, vi } from "vite-plus/test";
import { bindGlobalDictationHelper } from "./globalDictationHelper.ts";

it("inserts only a released session once and shuts down on renderer reload", () => {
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
