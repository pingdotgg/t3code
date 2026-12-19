import { assert, it } from "@effect/vitest";
import type { Selection } from "@betteroffice/xlsx/headless";

import { messagesFor } from "../../../i18n/messages.ts";
import {
  isSheetCopyKey,
  openWorkbook,
  sheetTabFor,
  type SheetLayout,
  type WorkbookEngine,
} from "./spreadsheet.ts";

const layoutOf = (sheet: number): SheetLayout => ({
  info: {
    sheetNames: ["Sheet 0", "Sheet 1", "Sheet 2"],
    activeSheet: sheet,
    contentWidth: 100,
    contentHeight: 100,
    frozenRows: 0,
    frozenCols: 0,
    initialScrollX: 0,
    initialScrollY: 0,
  },
  used: undefined,
  merges: [],
  hyperlinks: [],
  hidden: { rows: [], columns: [] },
  chartWidth: 0,
  chartHeight: 0,
});

/** A workbook worker that opens on sheet 0; showing sheet 1 stops it, as a timeout does. */
const fakeEngine = (): WorkbookEngine => {
  let failed = false;
  const stopped = () => Promise.reject(new Error("office-timeout"));
  return {
    failed: () => failed,
    close: () => {
      failed = true;
    },
    open: () =>
      failed
        ? stopped()
        : Promise.resolve({
            tabs: [0, 1, 2].map((index) => ({ index, name: `Sheet ${index}` })),
            layout: layoutOf(0),
          }),
    show: (sheet) => {
      if (!failed && sheet !== 1) return Promise.resolve(layoutOf(sheet));
      failed = true;
      return stopped();
    },
  };
};

it("other sheets still open after a sheet times out", async () => {
  const shown: Array<number> = [];
  const scrolls: Array<number> = [];
  const selections: Array<Selection | undefined> = [];
  const selected = { anchor: { row: 199, col: 3 }, focus: { row: 198, col: 2 } };
  const notices: Array<string> = [];
  let engines = 0;
  let laidOut = () => {};
  const nextLayout = () =>
    new Promise<void>((resolve) => {
      laidOut = resolve;
    });
  const workbook = openWorkbook({
    start: () => {
      engines += 1;
      return fakeEngine();
    },
    bytes: new ArrayBuffer(1),
    view: { digitWidth: 7, themeFonts: { major: "Arial", minor: "Arial" } },
    m: messagesFor("en"),
    signal: new AbortController().signal,
    opened: () => {},
    showLayout: (_engine, layout, _target, selection) => {
      shown.push(layout.info.activeSheet);
      scrolls.push(layout.info.initialScrollY);
      selections.push(selection);
      laidOut();
    },
    // The reader has scrolled sheet 0 down and selected cells before switching.
    keptOf: (sheet) => (sheet === 0 ? { x: 0, y: 400, selection: selected } : undefined),
    notice: (text) => notices.push(text),
    fail: (cause) => assert.fail(String(cause)),
  });
  await nextLayout();
  const reopened = nextLayout();
  workbook.show(1);
  await reopened;
  // The stopped worker is replaced, back on the sheet that was shown, with the failure noted.
  assert.strictEqual(engines, 2);
  assert.strictEqual(notices.at(-1), "This sheet could not be opened.");
  // The reopened sheet stays where the reader had scrolled and selected it.
  assert.deepStrictEqual(scrolls, [0, 400]);
  assert.deepStrictEqual(selections, [undefined, selected]);

  const switched = nextLayout();
  workbook.show(2);
  await switched;
  assert.deepStrictEqual(shown, [0, 0, 2]);
  // Another sheet opens on its own first cell.
  assert.strictEqual(selections.at(-1), undefined);
  workbook.close();
});

it("leaves modified arrow keys on sheet tabs to the browser", () => {
  const key = { key: "ArrowRight", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  assert.strictEqual(sheetTabFor({ ...key, isComposing: false }, 0, 3), 1);
  for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey", "isComposing"] as const)
    assert.strictEqual(sheetTabFor({ ...key, isComposing: false, [modifier]: true }, 0, 3), -1);
});

it("copies cells on Cmd/Ctrl+C alone, not with Shift, Alt or during IME composition", () => {
  const press = (key: string, extra: Partial<Parameters<typeof isSheetCopyKey>[0]> = {}) =>
    isSheetCopyKey({
      key,
      ctrlKey: false,
      metaKey: true,
      shiftKey: false,
      altKey: false,
      isComposing: false,
      ...extra,
    });
  assert.isTrue(press("c"));
  assert.isTrue(press("C", { metaKey: false, ctrlKey: true }));
  assert.isFalse(press("C", { shiftKey: true }));
  assert.isFalse(press("c", { altKey: true }));
  assert.isFalse(press("c", { isComposing: true }));
  assert.isFalse(press("c", { metaKey: false }));
  // Physical C on a Cyrillic layout copies; Dvorak's J on that key does not.
  assert.isTrue(press("с", { code: "KeyC", metaKey: false, ctrlKey: true }));
  assert.isFalse(press("j", { code: "KeyC", metaKey: false, ctrlKey: true }));
});
