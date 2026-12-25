import {
  type ReactNode,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import { createRoot, type Root } from "react-dom/client";

import type { OfficeEditorProps } from "./editorTypes";

/**
 * Draws an Office editor in a React root of its own. The open file lives in a worker that stops
 * when the editor unmounts, so the save made as a person leaves needs the editor to outlast the
 * panel it was in.
 */
export function OfficeEditorRoot(props: {
  readonly handleRef: OfficeEditorProps["handleRef"];
  readonly save: () => Promise<ArrayBuffer | Uint8Array | null> | undefined;
  readonly onError: (error: Error) => void;
  readonly children: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<Root | null>(null);
  const savedRef = useRef<Promise<unknown>>(Promise.resolve());
  useImperativeHandle(props.handleRef, () => ({
    read: async () => {
      const save = props.save();
      savedRef.current = Promise.allSettled([savedRef.current, save]).then(() => undefined);
      const bytes = await save;
      if (!bytes) throw new Error("The file is not ready to save.");
      return bytes;
    },
  }));
  const onError = useEffectEvent(props.onError);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns a second React root, and closes it only after the last save has read the editor
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const container = host.ownerDocument.createElement("div");
    container.className = "size-full";
    host.append(container);
    const root = createRoot(container, {
      onUncaughtError: (error) => onError(error instanceof Error ? error : new Error(`${error}`)),
    });
    rootRef.current = root;
    return () => {
      rootRef.current = null;
      void savedRef.current.then(() => {
        root.unmount();
        container.remove();
      });
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws into that second React root
  useLayoutEffect(() => {
    rootRef.current?.render(props.children);
  });

  // The editors' own controls are drawn for a light background.
  return <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden bg-white" />;
}
