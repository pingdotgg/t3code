import { EnvironmentId, type LabServantQuery } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../../index.css";
import { act, fakeTimers, render } from "../../../../test/render";

const state = vi.hoisted(() => ({
  read: null as unknown as (query: LabServantQuery) => Promise<unknown>,
  act: null as unknown as (action: unknown) => Promise<unknown>,
}));

vi.mock(import("./useLabServantCommands"), () => ({
  useLabServantRead: (() => ({ canRead: true, read: state.read })) as never,
  useLabServantAct: (() => ({ canAct: true, act: state.act })) as never,
}));
vi.mock(import("../../../confirmDialog"), async (original) => ({
  ...(await original()),
  requestConfirmDialog: (() => Promise.resolve(true)) as never,
}));

import { LabServantLogsSection } from "./LabServantLogsSection";

const environmentId = EnvironmentId.make("laptop");
const LARAVEL = "storage/logs/laravel.log";
const WORKER = "storage/logs/worker.log";

const entry = (message: string) => ({
  time: "2026-12-01 09:00:00",
  level: "ERROR",
  channel: "local",
  message,
  details: "",
  offset: 0,
});

const readResult = (file: string, messages: ReadonlyArray<string>) => ({
  _tag: "logs.read",
  file,
  size: 100,
  from: 0,
  entries: messages.map(entry),
  truncated: false,
  cursor: { file, offset: 100, size: 100 },
  rotated: false,
});

const deferred = <A,>() => {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** Two log files whose tails name their file; `follow` answers reads from a cursor. */
function serve(follow: (query: LabServantQuery) => Promise<unknown>) {
  const tails: string[] = [];
  state.read = vi.fn(async (query: LabServantQuery) => {
    if (query._tag === "logs.list")
      return {
        _tag: "logs.list",
        files: [
          { path: LARAVEL, size: 100, modifiedAt: "2026-12-01T09:00:00.000Z", kind: "laravel" },
          { path: WORKER, size: 100, modifiedAt: "2026-12-01T08:00:00.000Z", kind: "other" },
        ],
      };
    if (query._tag === "logs.read" && query.after === undefined) {
      tails.push(query.file);
      return readResult(query.file, [`${query.file} tail`]);
    }
    return follow(query);
  });
  return tails;
}

async function pickFile(name: string) {
  await userEvent.click(page.getByRole("combobox", { name: "Log file" }));
  await userEvent.click(page.getByRole("option", { name: new RegExp(name) }));
}

describe("LabServantLogsSection", () => {
  it("keeps the newly picked log when a clear of the previous one finishes later", async () => {
    const tails = serve(async () => null);
    const clear = deferred<unknown>();
    state.act = vi.fn(() => clear.promise);
    await using _screen = await render(
      <LabServantLogsSection environmentId={environmentId} target="env-ghent" visible={false} />,
    );

    await expect.element(page.getByText(`${LARAVEL} tail`)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Clear log" }));
    await vi.waitFor(() => expect(state.act).toHaveBeenCalled());
    await pickFile("worker.log");
    await expect.element(page.getByText(`${WORKER} tail`)).toBeVisible();

    // act() lets the clear's continuation run, where a stale reload would be requested.
    await act(async () => {
      clear.resolve({ _tag: "done" });
      await clear.promise;
    });
    await expect.element(page.getByText(`${WORKER} tail`)).toBeVisible();
    expect(tails).toEqual([LARAVEL, WORKER]);
  });

  it("drops a follow read of the previous log that answers after another log was picked", async () => {
    using _timers = fakeTimers();
    const late = deferred<unknown>();
    const followed: Array<{ readonly file: string; readonly after: string | undefined }> = [];
    serve((query) => {
      if (query._tag !== "logs.read") return Promise.resolve(null);
      followed.push({ file: query.file, after: query.after?.file });
      return query.file === LARAVEL ? late.promise : Promise.resolve(null);
    });
    state.act = vi.fn(async () => null);
    await using _screen = await render(
      <LabServantLogsSection environmentId={environmentId} target="env-ghent" visible />,
    );

    await expect.element(page.getByText(`${LARAVEL} tail`)).toBeVisible();
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(followed).toEqual([{ file: LARAVEL, after: LARAVEL }]));
    await pickFile("worker.log");
    await expect.element(page.getByText(`${WORKER} tail`)).toBeVisible();

    late.resolve(readResult(LARAVEL, ["late laravel entry"]));
    await late.promise;
    // The next follow of the new log must read from its own cursor, not the late one.
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(followed.at(-1)).toEqual({ file: WORKER, after: WORKER }));
    expect(page.getByText("late laravel entry").query()).toBeNull();
  });
});
