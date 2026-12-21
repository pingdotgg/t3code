import { useLayoutEffect, useRef } from "react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { pendingDraftWork } from "./pendingDraftWork";
import {
  appendPendingKeys,
  clearPendingKeysWhere,
  usePastedSecretSaveQueue,
  usePendingKeys,
} from "./pendingKeys";

type SaveCall = {
  readonly targetKey: string;
  readonly keyNames: readonly string[];
  readonly insertAt: number | undefined;
  readonly resolve: () => void;
  readonly reject: (reason?: unknown) => void;
};

function Harness({
  targetKey,
  calls,
  lifecycle,
  onSecure,
  onBegin = (key) => lifecycle.push(`begin:${key}`),
  onEnd = (key) => lifecycle.push(`end:${key}`),
  saveImpl,
}: {
  readonly targetKey: string;
  readonly calls: SaveCall[];
  readonly lifecycle: string[];
  readonly onSecure: (fn: (insertAt?: number) => void) => void;
  readonly onBegin?: (key: string) => void;
  readonly onEnd?: (key: string) => void;
  readonly saveImpl?: () => Promise<void>;
}) {
  const isMountedRef = useRef(true);
  const targetKeyRef = useRef(targetKey);
  useLayoutEffect(() => {
    targetKeyRef.current = targetKey;
  });
  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const [keys] = usePendingKeys(targetKey, targetKey);
  const { savingKeys, secureKeys } = usePastedSecretSaveQueue<number>({
    targetKey,
    canSave: true,
    isMountedRef,
    targetKeyRef,
    onBegin,
    onEnd,
    runSave: (pending, insertAt) =>
      saveImpl
        ? saveImpl()
        : new Promise<void>((resolve, reject) => {
            calls.push({
              targetKey,
              keyNames: pending.map((item) => item.name),
              insertAt,
              resolve,
              reject,
            });
          }),
  });
  useLayoutEffect(() => {
    onSecure((insertAt) => secureKeys(keys, insertAt));
  });
  return <div data-testid="saving">{String(savingKeys)}</div>;
}

it("isolates saving state and runs queued saves against the current draft closure", async () => {
  using stack = new DisposableStack();
  stack.defer(() => clearPendingKeysWhere(() => true));

  const calls: SaveCall[] = [];
  const lifecycle: string[] = [];
  let secure: (insertAt?: number) => void = () => {};
  const setSecure = (fn: (insertAt?: number) => void) => {
    secure = fn;
  };

  function Seed({ targetKey, name, value }: { targetKey: string; name: string; value: string }) {
    const [, setKeys] = usePendingKeys(targetKey, targetKey);
    const seededRef = useRef(false);
    useLayoutEffect(() => {
      if (seededRef.current) return;
      seededRef.current = true;
      setKeys((current) => appendPendingKeys(current, [{ name, value, text: value }]));
    }, [name, setKeys, value]);
    return null;
  }

  await using screen = await render(
    <>
      <Seed targetKey="thread:a" name="KEY_A" value="secret-a" />
      <Seed targetKey="thread:b" name="KEY_B" value="secret-b" />
      <Harness targetKey="thread:a" calls={calls} lifecycle={lifecycle} onSecure={setSecure} />
    </>,
  );

  secure(1);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ targetKey: "thread:a", keyNames: ["KEY_A"], insertAt: 1 });

  // Queue another save on thread A, then switch to thread B before A finishes.
  secure(2);
  await screen.rerender(
    <Harness targetKey="thread:b" calls={calls} lifecycle={lifecycle} onSecure={setSecure} />,
  );
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");

  // Completing A must not drain A's dropped queue into B.
  calls[0]!.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toHaveLength(1);
  expect(lifecycle).toEqual(["begin:thread:a", "end:thread:a"]);

  // Start A again, switch to B, and queue a save for B while A is still in flight.
  await screen.rerender(
    <Harness targetKey="thread:a" calls={calls} lifecycle={lifecycle} onSecure={setSecure} />,
  );
  secure(3);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  await screen.rerender(
    <Harness targetKey="thread:b" calls={calls} lifecycle={lifecycle} onSecure={setSecure} />,
  );
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  secure(4);
  expect(calls).toHaveLength(2);

  // Completing A drains B's queued save with B's latest closure, not A's.
  calls[1]!.resolve();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(3);
  expect(calls[2]).toMatchObject({ targetKey: "thread:b", keyNames: ["KEY_B"], insertAt: 4 });
  calls[2]!.resolve();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  expect(lifecycle).toEqual([
    "begin:thread:a",
    "end:thread:a",
    "begin:thread:a",
    "end:thread:a",
    "begin:thread:b",
    "end:thread:b",
  ]);
});

it("tracks real PendingDraftWork, skips empty queues, and recovers from rejected or throwing saves", async () => {
  using stack = new DisposableStack();
  stack.defer(() => clearPendingKeysWhere(() => true));

  const calls: SaveCall[] = [];
  const lifecycle: string[] = [];
  let secure: (insertAt?: number) => void = () => {};
  const setSecure = (fn: (insertAt?: number) => void) => {
    secure = fn;
  };

  function Seed({ targetKey, name, value }: { targetKey: string; name: string; value: string }) {
    const [, setKeys] = usePendingKeys(targetKey, targetKey);
    const seededRef = useRef(false);
    useLayoutEffect(() => {
      if (seededRef.current) return;
      seededRef.current = true;
      setKeys((current) => appendPendingKeys(current, [{ name, value, text: value }]));
    }, [name, setKeys, value]);
    return null;
  }

  await using screen = await render(
    <Harness
      targetKey="thread:empty"
      calls={calls}
      lifecycle={lifecycle}
      onSecure={setSecure}
      onBegin={(draftKey) => pendingDraftWork.begin(draftKey)}
      onEnd={(draftKey) => pendingDraftWork.end(draftKey)}
    />,
  );

  // Empty pending list does not start or lock draft work.
  secure(1);
  expect(calls).toHaveLength(0);
  expect(pendingDraftWork.has("thread:empty")).toBe(false);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");

  // Seed a real key and verify rejected saves release PendingDraftWork without locking.
  await screen.rerender(
    <>
      <Seed targetKey="thread:real" name="KEY_REAL" value="secret-real" />
      <Harness
        targetKey="thread:real"
        calls={calls}
        lifecycle={lifecycle}
        onSecure={setSecure}
        onBegin={(draftKey) => pendingDraftWork.begin(draftKey)}
        onEnd={(draftKey) => pendingDraftWork.end(draftKey)}
      />
    </>,
  );

  secure(10);
  expect(pendingDraftWork.has("thread:real")).toBe(true);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(1);

  calls[0]!.reject(new Error("network failed"));
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  expect(pendingDraftWork.has("thread:real")).toBe(false);

  // Synchronous throw in onBegin never calls onEnd or locks the queue.
  await screen.rerender(
    <Harness
      targetKey="thread:real"
      calls={calls}
      lifecycle={lifecycle}
      onSecure={setSecure}
      onBegin={() => {
        throw new Error("begin failed");
      }}
      onEnd={(draftKey) => pendingDraftWork.end(draftKey)}
    />,
  );
  secure(11);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  expect(pendingDraftWork.has("thread:real")).toBe(false);

  // Synchronous throw in runSave releases the begun claim symmetrically.
  await screen.rerender(
    <Harness
      targetKey="thread:real"
      calls={calls}
      lifecycle={lifecycle}
      onSecure={setSecure}
      onBegin={(draftKey) => pendingDraftWork.begin(draftKey)}
      onEnd={(draftKey) => pendingDraftWork.end(draftKey)}
      saveImpl={() => {
        throw new Error("sync save failed");
      }}
    />,
  );
  secure(12);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  expect(pendingDraftWork.has("thread:real")).toBe(false);

  // Queue remains usable after failures.
  await screen.rerender(
    <Harness
      targetKey="thread:real"
      calls={calls}
      lifecycle={lifecycle}
      onSecure={setSecure}
      onBegin={(draftKey) => pendingDraftWork.begin(draftKey)}
      onEnd={(draftKey) => pendingDraftWork.end(draftKey)}
    />,
  );
  secure(13);
  expect(pendingDraftWork.has("thread:real")).toBe(true);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(2);
  calls[1]!.resolve();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  expect(pendingDraftWork.has("thread:real")).toBe(false);
});

it("swallows onEnd errors without unhandled rejections and still drains queued saves", async () => {
  using stack = new DisposableStack();
  stack.defer(() => clearPendingKeysWhere(() => true));

  const unhandled: unknown[] = [];
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    unhandled.push(event.reason);
  };
  window.addEventListener("unhandledrejection", onUnhandledRejection);
  stack.defer(() => window.removeEventListener("unhandledrejection", onUnhandledRejection));

  const flushUnhandled = async () => {
    await Promise.resolve();
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
  };

  const calls: SaveCall[] = [];
  const lifecycle: string[] = [];
  let secure: (insertAt?: number) => void = () => {};
  const setSecure = (fn: (insertAt?: number) => void) => {
    secure = fn;
  };
  let throwOnEnd = true;
  const onEnd = (key: string) => {
    lifecycle.push(`end:${key}`);
    if (throwOnEnd) throw new Error("end failed");
  };

  function Seed({ targetKey, name, value }: { targetKey: string; name: string; value: string }) {
    const [, setKeys] = usePendingKeys(targetKey, targetKey);
    const seededRef = useRef(false);
    useLayoutEffect(() => {
      if (seededRef.current) return;
      seededRef.current = true;
      setKeys((current) => appendPendingKeys(current, [{ name, value, text: value }]));
    }, [name, setKeys, value]);
    return null;
  }

  await using screen = await render(
    <>
      <Seed targetKey="thread:end-err" name="KEY_ERR" value="secret-err" />
      <Harness
        targetKey="thread:end-err"
        calls={calls}
        lifecycle={lifecycle}
        onSecure={setSecure}
        onEnd={onEnd}
      />
    </>,
  );

  // Async runSave resolves, then onEnd throws while a follow-up save is queued.
  secure(1);
  secure(2);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(1);
  calls[0]!.resolve();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ targetKey: "thread:end-err", insertAt: 2 });
  throwOnEnd = false;
  calls[1]!.resolve();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  await flushUnhandled();
  expect(unhandled).toEqual([]);

  // Async runSave rejects, then onEnd throws while a follow-up save is queued.
  throwOnEnd = true;
  secure(3);
  secure(4);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(3);
  calls[2]!.reject(new Error("save rejected"));
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(4);
  expect(calls[3]).toMatchObject({ targetKey: "thread:end-err", insertAt: 4 });
  throwOnEnd = false;
  calls[3]!.resolve();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  await flushUnhandled();
  expect(unhandled).toEqual([]);

  // Sync runSave throws, then onEnd throws without throwing to the caller or locking the queue.
  throwOnEnd = true;
  await screen.rerender(
    <Harness
      targetKey="thread:end-err"
      calls={calls}
      lifecycle={lifecycle}
      onSecure={setSecure}
      onEnd={onEnd}
      saveImpl={() => {
        throw new Error("sync save failed");
      }}
    />,
  );
  expect(() => secure(5)).not.toThrow();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  await flushUnhandled();
  expect(unhandled).toEqual([]);

  // Follow-up save still runs after the sync failure + onEnd throw.
  throwOnEnd = false;
  await screen.rerender(
    <Harness
      targetKey="thread:end-err"
      calls={calls}
      lifecycle={lifecycle}
      onSecure={setSecure}
      onEnd={onEnd}
    />,
  );
  secure(6);
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("true");
  expect(calls).toHaveLength(5);
  calls[4]!.resolve();
  await expect.element(screen.getByTestId("saving")).toHaveTextContent("false");
  await flushUnhandled();
  expect(unhandled).toEqual([]);
});
