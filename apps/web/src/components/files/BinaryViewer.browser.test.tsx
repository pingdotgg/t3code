import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { BinaryWorkerRequest, BinaryWorkerResult } from "./binaryPreviewProtocol";
import BinaryViewer from "./BinaryViewer";

async function sqliteUrl(rowCount: number) {
  const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
    import("sql.js"),
    import("sql.js/dist/sql-wasm.wasm?url"),
  ]);
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const database = new SQL.Database();
  database.run(`
    CREATE TABLE events (id INTEGER PRIMARY KEY, label TEXT);
    WITH RECURSIVE numbers(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < ${rowCount})
    INSERT INTO events SELECT n, 'Event ' || n FROM numbers;
  `);
  const url = URL.createObjectURL(new Blob([new Uint8Array(database.export())]));
  database.close();
  return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
}

/** Holds each armed row request until released, so the viewer stays loading. */
function holdRowRequests() {
  const postMessage = Worker.prototype.postMessage;
  let armed: { held: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null =
    null;
  const spy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    message: BinaryWorkerRequest,
    options,
  ) {
    const hold = armed;
    if (hold && message.type === "rows") {
      armed = null;
      hold.held.resolve();
      void hold.release.promise.then(() => postMessage.call(this, message, options));
    } else postMessage.call(this, message, options);
  });
  return {
    next: () => {
      const hold = { held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      armed = hold;
      return { held: hold.held.promise, release: () => hold.release.resolve() };
    },
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

describe("BinaryViewer SQLite paging", () => {
  it("keeps keyboard focus on Next rows while a page loads and at the last page", async () => {
    using src = await sqliteUrl(120);
    using rowRequests = holdRowRequests();
    await using screen = await render(
      <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
        <BinaryViewer src={src.url} name="events.sqlite" kind="sqlite" />
      </div>,
    );
    await expect.element(screen.getByRole("cell", { name: "Event 1", exact: true })).toBeVisible();
    const next = screen.getByRole("button", { name: "Next rows", exact: true });
    const loading = screen.getByRole("status", { name: "Loading file" });
    const press = async (range: string) => {
      const hold = rowRequests.next();
      await userEvent.keyboard("{Enter}");
      await hold.held;
      await expect.element(loading).toBeVisible();
      const focusedWhileLoading = document.activeElement;
      const disabledWhileLoading = next.element().getAttribute("aria-disabled");
      // A press while the page loads is ignored instead of skipping a page.
      await userEvent.keyboard("{Enter}");
      hold.release();
      await expect.element(screen.getByText(range, { exact: true })).toBeVisible();
      await expect.element(loading).not.toBeInTheDocument();
      expect(document.activeElement).toBe(next.element());
      expect(focusedWhileLoading).toBe(next.element());
      expect(disabledWhileLoading).toBe("true");
    };

    next.element().focus();
    await press("51–100 of 120");
    await expect.element(screen.getByRole("cell", { name: "Event 51", exact: true })).toBeVisible();
    await expect.element(next).not.toHaveAttribute("aria-disabled");
    await press("101–120 of 120");
    await expect
      .element(screen.getByRole("cell", { name: "Event 120", exact: true }))
      .toBeVisible();
    await expect.element(next).toHaveAttribute("aria-disabled", "true");
  });
});

describe("BinaryViewer disk image renewal", () => {
  /** Lets a test answer as the viewer's worker. */
  function captureWorker() {
    const workers: Worker[] = [];
    const postMessage = Worker.prototype.postMessage;
    const spy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      message: BinaryWorkerRequest,
      options,
    ) {
      if (!workers.includes(this)) workers.push(this);
      postMessage.call(this, message, options);
    });
    return {
      emit: (data: BinaryWorkerResult) =>
        workers.at(-1)!.dispatchEvent(new MessageEvent("message", { data })),
      [Symbol.dispose]: () => spy.mockRestore(),
    };
  }
  const failure: BinaryWorkerResult = {
    type: "error",
    code: "file-load-failed",
    message: "file-load-failed",
  };
  const failureText = "The file could not be loaded. Close it and try again.";

  it("reopens instead of showing the failed read when the file changed", async () => {
    using src = await sqliteUrl(1);
    using worker = captureWorker();
    const onRetry = vi.fn();
    await using screen = await render(
      <BinaryViewer src={src.url} name="events.sqlite" kind="sqlite" onRetry={onRetry} />,
    );
    await expect.element(screen.getByRole("cell", { name: "Event 1", exact: true })).toBeVisible();

    worker.emit({ type: "changed" });
    worker.emit(failure);
    expect(onRetry).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByText(failureText)).not.toBeInTheDocument();
  });

  it("shows the failed read when it cannot reopen", async () => {
    using src = await sqliteUrl(1);
    using worker = captureWorker();
    await using screen = await render(
      <BinaryViewer src={src.url} name="events.sqlite" kind="sqlite" />,
    );
    await expect.element(screen.getByRole("cell", { name: "Event 1", exact: true })).toBeVisible();

    worker.emit({ type: "changed" });
    worker.emit(failure);
    await expect.element(screen.getByText(failureText)).toBeVisible();
  });
});
