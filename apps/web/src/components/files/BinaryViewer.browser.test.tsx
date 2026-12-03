import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { BinaryWorkerRequest } from "./binaryPreviewProtocol";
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
  it("keeps keyboard focus on the paging buttons while a page loads", async () => {
    using src = await sqliteUrl(120);
    using rowRequests = holdRowRequests();
    await using screen = await render(
      <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
        <BinaryViewer src={src.url} name="events.sqlite" kind="sqlite" />
      </div>,
    );
    await expect.element(screen.getByRole("cell", { name: "Event 1", exact: true })).toBeVisible();
    const next = screen.getByRole("button", { name: "Next rows", exact: true });
    const previous = screen.getByRole("button", { name: "Previous rows", exact: true });
    const loading = screen.getByRole("status", { name: "Loading file" });
    const press = async (button: typeof next, range: string) => {
      const hold = rowRequests.next();
      await userEvent.keyboard("{Enter}");
      await hold.held;
      await expect.element(loading).toBeVisible();
      const focusedWhileLoading = document.activeElement;
      const disabledWhileLoading = button.element().getAttribute("aria-disabled");
      // A press while the page loads is ignored instead of skipping a page.
      await userEvent.keyboard("{Enter}");
      hold.release();
      await expect.element(screen.getByText(range, { exact: true })).toBeVisible();
      await expect.element(loading).not.toBeInTheDocument();
      expect(document.activeElement).toBe(button.element());
      expect(focusedWhileLoading).toBe(button.element());
      expect(disabledWhileLoading).toBe("true");
    };

    next.element().focus();
    await press(next, "51–100 of 120");
    await expect.element(screen.getByRole("cell", { name: "Event 51", exact: true })).toBeVisible();
    await expect.element(next).not.toHaveAttribute("aria-disabled");
    await press(next, "101–120 of 120");
    await expect
      .element(screen.getByRole("cell", { name: "Event 120", exact: true }))
      .toBeVisible();
    await expect.element(next).toHaveAttribute("aria-disabled", "true");

    previous.element().focus();
    await press(previous, "51–100 of 120");
    await press(previous, "1–50 of 120");
    await expect.element(screen.getByRole("cell", { name: "Event 1", exact: true })).toBeVisible();
    await expect.element(previous).toHaveAttribute("aria-disabled", "true");
  });
});
