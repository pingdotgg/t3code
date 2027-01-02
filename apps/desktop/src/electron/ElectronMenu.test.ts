import { assert, describe, it } from "@effect/vitest";

import { makeOpenMenuTracker } from "./ElectronMenu.ts";

describe("makeOpenMenuTracker", () => {
  it("tracks overlapping popup lifetimes, increments seq, and ignores duplicate close callbacks", () => {
    const tracker = makeOpenMenuTracker();
    assert.deepEqual(tracker.getPopupState(), { open: false, seq: 0 });

    let closeFirst: (() => void) | undefined;
    let closeSecond: (() => void) | undefined;
    let closedCount = 0;

    tracker.popup(
      {
        popup: (opts) => {
          closeFirst = opts.callback;
        },
      },
      {},
      () => {
        closedCount += 1;
      },
    );
    assert.deepEqual(tracker.getPopupState(), { open: true, seq: 1 });

    tracker.popup(
      {
        popup: (opts) => {
          closeSecond = opts.callback;
        },
      },
      {},
      () => {
        closedCount += 1;
      },
    );
    assert.deepEqual(tracker.getPopupState(), { open: true, seq: 2 });

    closeFirst?.();
    closeFirst?.();
    assert.deepEqual(tracker.getPopupState(), { open: true, seq: 2 });
    assert.equal(closedCount, 1);

    closeSecond?.();
    assert.deepEqual(tracker.getPopupState(), { open: false, seq: 2 });
    assert.equal(closedCount, 2);
  });

  it("rolls back open menu count when popup() throws synchronously", () => {
    const tracker = makeOpenMenuTracker();

    assert.throws(() => {
      tracker.popup(
        {
          popup: () => {
            throw new Error("popup failed");
          },
        },
        {},
        () => {},
      );
    }, /popup failed/);

    assert.isFalse(tracker.getPopupState().open);
  });

  it("completes immediately without leaking open count for empty or all-invisible menus", () => {
    const tracker = makeOpenMenuTracker();
    let popupCalls = 0;
    let closedCalls = 0;

    for (const items of [[], [{ visible: false }]]) {
      tracker.popup(
        {
          items,
          popup: () => {
            popupCalls += 1;
          },
        },
        {},
        () => {
          closedCalls += 1;
        },
      );
    }

    assert.equal(popupCalls, 0);
    assert.equal(closedCalls, 2);
    assert.deepEqual(tracker.getPopupState(), { open: false, seq: 0 });
  });

  it("releases the prior entry if the same Menu instance is reopened before closing", () => {
    const tracker = makeOpenMenuTracker();
    let latestClose: (() => void) | undefined;
    let closedCount = 0;
    const sharedMenu = {
      popup: (opts: Electron.PopupOptions) => {
        latestClose = opts.callback;
      },
    };

    tracker.popup(sharedMenu, {}, () => {
      closedCount += 1;
    });
    assert.isTrue(tracker.isOpen(sharedMenu));
    assert.deepEqual(tracker.getPopupState(), { open: true, seq: 1 });

    tracker.popup(sharedMenu, {}, () => {
      closedCount += 1;
    });
    assert.equal(closedCount, 1);
    assert.deepEqual(tracker.getPopupState(), { open: true, seq: 2 });

    latestClose?.();
    assert.equal(closedCount, 2);
    assert.isFalse(tracker.isOpen(sharedMenu));
    assert.deepEqual(tracker.getPopupState(), { open: false, seq: 2 });
  });

  it("releases the tracker entry when the owning window closes without invoking popup callback", () => {
    const tracker = makeOpenMenuTracker();
    const closedListeners = new Set<() => void>();
    const ownerWindow = {
      isDestroyed: () => false,
      once: (_event: string, listener: () => void) => {
        closedListeners.add(listener);
      },
      off: (_event: string, listener: () => void) => {
        closedListeners.delete(listener);
      },
    } as unknown as Electron.BrowserWindow;
    let closedCount = 0;

    tracker.popup({ popup: () => {} }, { window: ownerWindow }, () => {
      closedCount += 1;
    });
    assert.deepEqual(tracker.getPopupState(), { open: true, seq: 1 });
    assert.equal(closedListeners.size, 1);

    for (const listener of closedListeners) listener();
    assert.deepEqual(tracker.getPopupState(), { open: false, seq: 1 });
    assert.equal(closedCount, 1);
    assert.equal(closedListeners.size, 0);
  });
});
