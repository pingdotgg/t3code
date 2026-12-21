import { useLayoutEffect, useRef } from "react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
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
};

function Harness({
  targetKey,
  calls,
  lifecycle,
  onSecure,
}: {
  readonly targetKey: string;
  readonly calls: SaveCall[];
  readonly lifecycle: string[];
  readonly onSecure: (fn: (insertAt?: number) => void) => void;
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
    onBegin: (key) => lifecycle.push(`begin:${key}`),
    onEnd: (key) => lifecycle.push(`end:${key}`),
    runSave: (pending, insertAt) =>
      new Promise<void>((resolve) => {
        calls.push({
          targetKey,
          keyNames: pending.map((item) => item.name),
          insertAt,
          resolve,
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
