/* oxlint-disable effecttsgo/node-builtin-import -- Unix socket push sender test binds a real local socket */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { askToSend, askWhatItTakes, type PushQuestion, pushSocketIsHere } from "./sender.ts";

const closing: Array<() => void> = [];
afterEach(() => {
  for (const close of closing.splice(0).toReversed()) close();
});
function socketPath(): string {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "own-push-"));
  closing.push(() => NodeFS.rmSync(folder, { recursive: true }));
  return NodePath.join(folder, "send.sock");
}
/** A program on the socket that answers each line with `answer`, and keeps the lines. */
async function program(answer: (line: string) => string) {
  const path = socketPath();
  const lines: Array<string> = [];
  const server = NodeNet.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.once("data", (line: string) => {
      lines.push(line);
      socket.end(answer(line));
    });
  }).listen(path);
  closing.push(() => server.close());
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  return { path, lines };
}

const QUESTION: PushQuestion = {
  kind: "question",
  token: "ab".repeat(32),
  host: "production",
  environment: "env",
  run: "2421476cbdeb84a8c0a2562e1be9f643",
  collapse: "abc",
};

describe("asking the program that sends", () => {
  it("sends a question as one line, and takes the program's word for it", async () => {
    const { path, lines } = await program(() => '{"ok":true}\n');
    expect(pushSocketIsHere(path)).toBe(true);
    expect(await askToSend(path, QUESTION)).toEqual({ ok: true });
    expect(lines).toEqual([`${JSON.stringify(QUESTION)}\n`]);
    const refused = await program(() => '{"ok":false,"gone":true,"why":"410 Unregistered"}\n');
    expect(await askToSend(refused.path, QUESTION)).toEqual({
      ok: false,
      gone: true,
      why: "410 Unregistered",
    });
  });

  it.each(["", "nonsense", '{"ok":"yes"}', "null", "[]"])(
    "takes no other answer for a yes (%j)",
    async (said) => {
      const { path } = await program(() => said);
      expect(await askToSend(path, QUESTION)).toMatchObject({ ok: false, gone: false });
    },
  );

  it("knows a program that sends questions from one before them", async () => {
    const now = await program(() => '{"ok":true,"takes":{"badge":true,"question":true}}\n');
    expect(await askWhatItTakes(now.path)).toBe("question");
    expect(now.lines).toEqual(['{"kind":"takes"}\n']);
    const before = await program(() => '{"ok":true,"takes":{"badge":true}}\n');
    expect(await askWhatItTakes(before.path)).toBe("no question");
    const older = await program(() => '{"ok":false,"gone":false,"why":"refused: kind"}\n');
    expect(await askWhatItTakes(older.path)).toBe("no question");
    expect(await askWhatItTakes(socketPath())).toBe("unknown");
  });

  it("knows a program that sends a bot's reports too, and asks one to send a report as one line", async () => {
    const now = await program(
      () => '{"ok":true,"takes":{"badge":true,"question":true,"report":true}}\n',
    );
    expect(await askWhatItTakes(now.path)).toBe("report");
    // Reports alone, without questions, is no program this server knows.
    const odd = await program(() => '{"ok":true,"takes":{"report":true}}\n');
    expect(await askWhatItTakes(odd.path)).toBe("no question");
    const report = {
      kind: "report",
      token: "ab".repeat(32),
      host: "production",
      environment: "env",
      thread: "room-thread",
      bot: "brief",
      collapse: "abc",
    } as const;
    const sent = await program(() => '{"ok":true}\n');
    expect(await askToSend(sent.path, report)).toEqual({ ok: true });
    expect(sent.lines).toEqual([`${JSON.stringify(report)}\n`]);
  });

  it("is off where the zone names no socket, or one this server can't write to", async () => {
    expect(pushSocketIsHere(null)).toBe(false);
    const path = socketPath();
    expect(pushSocketIsHere(path)).toBe(false);
    expect(await askToSend(path, QUESTION)).toEqual({
      ok: false,
      gone: false,
      why: "no push program",
    });
    NodeFS.writeFileSync(path, "");
    expect(pushSocketIsHere(path)).toBe(false);
    const { path: listening } = await program(() => "");
    NodeFS.chmodSync(listening, 0o444);
    expect(pushSocketIsHere(listening)).toBe(false);
  });
});
