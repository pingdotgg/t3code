import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  createStoredImageRefusals,
  storedImageUse,
  type AssetUrlState,
} from "@t3tools/client-runtime/state/assets";
import {
  AssetAttachmentNotFoundError,
  type AssetCreateUrlResult,
  type AssetResource,
  AssetSigningKeyLoadError,
} from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { imagePreviewCopyPath } from "../../connection/imageStore.ts";
import { watchAssetUrlAtoms } from "../../state/watchAssetUrl.ts";
import { bindImagePreviewItem, type StoredImageCopy } from "./openImagePreview.logic.ts";

const environmentId = EnvironmentId.make("env-1");
const resource: AssetResource = { _tag: "attachment", attachmentId: "att-1" };
const FIXED_NOW = 1_000_000;

function makeWatchHarness(initial: {
  result: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>;
  phase: EnvironmentConnectionPhase | undefined;
  httpBaseUrl?: string | null;
}) {
  const registry = AtomRegistry.make();
  const atom = Atom.make(initial.result);
  const connectionAtom = Atom.make(
    initial.httpBaseUrl ? Option.some({ httpBaseUrl: initial.httpBaseUrl }) : Option.none(),
  );
  const phaseAtom = Atom.make(initial.phase);
  const watch = (onChange: (state: AssetUrlState) => void) =>
    watchAssetUrlAtoms({ registry, atom, connectionAtom, phaseAtom, onChange });
  return { registry, atom, connectionAtom, phaseAtom, watch };
}

describe("watchAssetUrlAtoms", () => {
  it("emits Loading for a waiting Failure while connected and re-emits on connectionPhase changes", () => {
    const failedWaiting = AsyncResult.waiting(
      AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline")),
    );
    const h = makeWatchHarness({ result: failedWaiting, phase: "connecting", httpBaseUrl: null });
    const seen: Array<AssetUrlState["_tag"]> = [];
    const stop = h.watch((state) => {
      seen.push(state._tag);
    });

    expect(seen).toEqual(["Failure"]);

    // Phase change from connecting -> offline re-emits even though the URL atom did not change.
    h.registry.set(h.phaseAtom, "offline");
    expect(seen).toEqual(["Failure", "Failure"]);

    // Identical phase/state does not spam duplicate callbacks.
    h.registry.set(h.connectionAtom, Option.none());
    expect(seen).toEqual(["Failure", "Failure"]);

    // Reconnecting to connected while still waiting emits Loading, not a connected refusal.
    h.registry.set(h.phaseAtom, "connected");
    expect(seen).toEqual(["Failure", "Failure", "Loading"]);

    // Settling as a non-waiting refusal Failure while connected emits Failure with reason "refused".
    h.registry.set(
      h.atom,
      AsyncResult.failure<AssetCreateUrlResult, AssetAttachmentNotFoundError>(
        Cause.fail(new AssetAttachmentNotFoundError({ resource })),
      ),
    );
    expect(seen).toEqual(["Failure", "Failure", "Loading", "Failure"]);
    stop();
  });

  it("distinguishes explicit refusal errors from operational signing errors", () => {
    const h = makeWatchHarness({
      result: AsyncResult.failure<AssetCreateUrlResult, AssetSigningKeyLoadError>(
        Cause.fail(new AssetSigningKeyLoadError({ resource, cause: new Error("EIO") })),
      ),
      phase: "connected",
    });
    const seen: Array<AssetUrlState> = [];
    const stop = h.watch((state) => {
      seen.push(state);
    });
    expect(seen).toEqual([{ _tag: "Failure" }]);

    h.registry.set(
      h.atom,
      AsyncResult.failure<AssetCreateUrlResult, AssetAttachmentNotFoundError>(
        Cause.fail(new AssetAttachmentNotFoundError({ resource })),
      ),
    );
    expect(seen).toEqual([{ _tag: "Failure" }, { _tag: "Failure", reason: "refused" }]);
    stop();
  });
});

describe("imagePreviewCopyPath", () => {
  it("places preview copies directly inside the existing environment cache folder", () => {
    const path = imagePreviewCopyPath(EnvironmentId.make("env/1"), "abc");
    expect(path).toBe("env%2F1/image-preview-abc");
    expect(path.split("/")).toHaveLength(2);
    expect(path).not.toContain("/images/");
  });
});

describe("bindImagePreviewItem", () => {
  it("delivers an offline cached copy and disposes it when stopped", async () => {
    const h = makeWatchHarness({
      result: AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline")),
      phase: "offline",
    });
    const updates: Array<string> = [];
    let disposed = 0;
    const stop = bindImagePreviewItem({
      resource,
      isActive: () => true,
      watch: h.watch,
      storedUse: (state) => storedImageUse(state, h.registry.get(h.phaseAtom), false),
      copyStored: async () => ({
        url: "file:///caches/t3code/env-1/image-preview-1",
        dispose: () => {
          disposed += 1;
        },
      }),
      update: (url) => updates.push(url),
      now: () => FIXED_NOW,
    });

    await Promise.resolve();
    expect(updates).toEqual(["file:///caches/t3code/env-1/image-preview-1"]);
    expect(disposed).toBe(0);

    stop();
    expect(disposed).toBe(1);
  });

  it("ignores a late failed copy after a live Success URL arrives", async () => {
    const h = makeWatchHarness({
      result: AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline")),
      phase: "offline",
    });
    const copy = Promise.withResolvers<StoredImageCopy | null>();
    const updates: Array<string> = [];
    const stop = bindImagePreviewItem({
      resource,
      isActive: () => true,
      watch: h.watch,
      storedUse: (state) => storedImageUse(state, h.registry.get(h.phaseAtom), false),
      copyStored: () => copy.promise,
      update: (url) => updates.push(url),
      now: () => FIXED_NOW,
    });

    // Reconnects while the local copy is still in flight.
    h.registry.set(
      h.atom,
      AsyncResult.waiting(AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline"))),
    );
    h.registry.set(h.connectionAtom, Option.some({ httpBaseUrl: "https://host.test" }));
    h.registry.set(h.phaseAtom, "connected");
    h.registry.set(
      h.atom,
      AsyncResult.success({ relativeUrl: "/api/assets/live.jpg", expiresAt: FIXED_NOW + 60_000 }),
    );
    expect(updates).toEqual(["https://host.test/api/assets/live.jpg"]);

    // Late copy failure must NOT blank out the delivered live URL.
    copy.resolve(null);
    await Promise.resolve();
    expect(updates).toEqual(["https://host.test/api/assets/live.jpg"]);
    stop();
  });

  it("disposes a late succeeded copy immediately if a live Success URL already arrived", async () => {
    const h = makeWatchHarness({
      result: AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline")),
      phase: "offline",
    });
    const copy = Promise.withResolvers<StoredImageCopy | null>();
    const updates: Array<string> = [];
    let disposed = 0;
    const stop = bindImagePreviewItem({
      resource,
      isActive: () => true,
      watch: h.watch,
      storedUse: (state) => storedImageUse(state, h.registry.get(h.phaseAtom), false),
      copyStored: () => copy.promise,
      update: (url) => updates.push(url),
      now: () => FIXED_NOW,
    });

    h.registry.set(
      h.atom,
      AsyncResult.waiting(AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline"))),
    );
    h.registry.set(h.connectionAtom, Option.some({ httpBaseUrl: "https://host.test" }));
    h.registry.set(h.phaseAtom, "connected");
    h.registry.set(
      h.atom,
      AsyncResult.success({ relativeUrl: "/api/assets/live.jpg", expiresAt: FIXED_NOW + 60_000 }),
    );

    copy.resolve({
      url: "file:///caches/t3code/env-1/image-preview-late",
      dispose: () => {
        disposed += 1;
      },
    });
    await Promise.resolve();
    expect(disposed).toBe(1);
    expect(updates).toEqual(["https://host.test/api/assets/live.jpg"]);
    stop();
  });

  it("does not evict a cached image while Failure is waiting on a slow reconnect", () => {
    const h = makeWatchHarness({
      result: AsyncResult.waiting(
        AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline")),
      ),
      phase: "connected",
    });
    const refusals = createStoredImageRefusals();
    const updates: Array<string> = [];
    const stop = bindImagePreviewItem({
      resource,
      isActive: () => true,
      watch: h.watch,
      storedUse: (state) =>
        storedImageUse(state, h.registry.get(h.phaseAtom), refusals.isRefused("att-1")),
      copyStored: async () => null,
      update: (url) => updates.push(url),
      now: () => FIXED_NOW,
    });

    expect(refusals.isRefused("att-1")).toBe(false);
    expect(updates).toEqual([]);
    stop();
  });

  it("preserves offline preview fallback after a connected operational error, but blocks explicit refusals", async () => {
    const h = makeWatchHarness({
      result: AsyncResult.failure<AssetCreateUrlResult, AssetSigningKeyLoadError>(
        Cause.fail(new AssetSigningKeyLoadError({ resource, cause: new Error("EIO") })),
      ),
      phase: "connected",
    });
    const refusals = createStoredImageRefusals();
    const updates: Array<string> = [];
    const stop = bindImagePreviewItem({
      resource,
      isActive: () => true,
      watch: h.watch,
      storedUse: (state) =>
        storedImageUse(state, h.registry.get(h.phaseAtom), refusals.isRefused("att-1")),
      copyStored: async () => ({
        url: "file:///caches/t3code/env-1/image-preview-preserved",
        dispose: () => {},
      }),
      update: (url) => updates.push(url),
      now: () => FIXED_NOW,
    });

    // While connected, operational failure reports failure without reading disk or marking refused.
    expect(updates).toEqual([""]);
    expect(refusals.isRefused("att-1")).toBe(false);

    // Dropping offline after an operational failure still delivers the preserved cached photo.
    h.registry.set(h.phaseAtom, "offline");
    await Promise.resolve();
    expect(updates).toEqual(["", "file:///caches/t3code/env-1/image-preview-preserved"]);

    // An explicit refusal blocks offline fallback.
    refusals.begin(environmentId, "att-1")("refused");
    h.registry.set(h.phaseAtom, "connected");
    h.registry.set(
      h.atom,
      AsyncResult.failure<AssetCreateUrlResult, AssetAttachmentNotFoundError>(
        Cause.fail(new AssetAttachmentNotFoundError({ resource })),
      ),
    );
    h.registry.set(h.phaseAtom, "offline");
    await Promise.resolve();
    expect(updates).toEqual([
      "",
      "file:///caches/t3code/env-1/image-preview-preserved",
      "",
      "",
      "",
    ]);
    stop();
  });

  it("delivers a stored copy after a live Success drops offline and disposes earlier copies on re-delivery", async () => {
    const h = makeWatchHarness({
      result: AsyncResult.success({
        relativeUrl: "/api/assets/live-1.jpg",
        expiresAt: FIXED_NOW + 60_000,
      }),
      phase: "connected",
      httpBaseUrl: "https://host.test",
    });
    const updates: Array<string> = [];
    const disposed: Array<number> = [];
    let copyCount = 0;
    const stop = bindImagePreviewItem({
      resource,
      isActive: () => true,
      watch: h.watch,
      storedUse: (state) => storedImageUse(state, h.registry.get(h.phaseAtom), false),
      copyStored: async () => {
        const id = ++copyCount;
        return {
          url: `file:///caches/t3code/env-1/image-preview-${id}`,
          dispose: () => {
            disposed.push(id);
          },
        };
      },
      update: (url) => updates.push(url),
      now: () => FIXED_NOW,
    });

    expect(updates).toEqual(["https://host.test/api/assets/live-1.jpg"]);

    // Connection drops offline after the initial live URL arrived.
    h.registry.set(h.phaseAtom, "offline");
    h.registry.set(h.connectionAtom, Option.none());
    h.registry.set(
      h.atom,
      AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline")),
    );
    await Promise.resolve();
    expect(updates).toEqual([
      "https://host.test/api/assets/live-1.jpg",
      "file:///caches/t3code/env-1/image-preview-1",
    ]);
    expect(disposed).toEqual([]);

    // Reconnects with a fresh live URL, then drops offline again.
    h.registry.set(
      h.atom,
      AsyncResult.waiting(AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline"))),
    );
    h.registry.set(h.connectionAtom, Option.some({ httpBaseUrl: "https://host.test" }));
    h.registry.set(h.phaseAtom, "connected");
    h.registry.set(
      h.atom,
      AsyncResult.success({
        relativeUrl: "/api/assets/live-2.jpg",
        expiresAt: FIXED_NOW + 120_000,
      }),
    );
    expect(updates).toEqual([
      "https://host.test/api/assets/live-1.jpg",
      "file:///caches/t3code/env-1/image-preview-1",
      "https://host.test/api/assets/live-2.jpg",
    ]);

    h.registry.set(h.phaseAtom, "offline");
    h.registry.set(h.connectionAtom, Option.none());
    h.registry.set(
      h.atom,
      AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline")),
    );
    await Promise.resolve();
    expect(updates).toEqual([
      "https://host.test/api/assets/live-1.jpg",
      "file:///caches/t3code/env-1/image-preview-1",
      "https://host.test/api/assets/live-2.jpg",
      "file:///caches/t3code/env-1/image-preview-2",
    ]);
    expect(disposed).toEqual([1]);

    stop();
    expect(disposed).toEqual([1, 2]);
  });
});
