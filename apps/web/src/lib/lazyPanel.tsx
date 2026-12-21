import { type FunctionComponent, type ReactNode, Suspense, useLayoutEffect, useState } from "react";
import { preloadChunk, trackRequiredChunkLoad } from "./chunkReloadGuard";

// Suspense can keep its fallback for 300 ms after an import resolves. Mount panels from
// state instead. The browser deduplicates imports, and a failed preload stays retryable.
export function lazyPanel<Props extends object>(
  load: () => Promise<{ default: FunctionComponent<Props> }>,
) {
  type Module = Awaited<ReturnType<typeof load>>;
  let loaded: Module | undefined;

  async function read() {
    return (loaded ??= await load());
  }

  function usePanel() {
    const [result, setResult] = useState<Module | { error: unknown } | undefined>(() => loaded);
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- start the required import before the browser paints the panel
    useLayoutEffect(() => {
      if (!result) {
        void trackRequiredChunkLoad(read).then(setResult, (error: unknown) => setResult({ error }));
      }
    }, [result]);
    if (result && "error" in result) throw result.error;
    return result?.default;
  }

  function Panel(props: Props) {
    const Component = usePanel();
    return Component ? <Component {...props} /> : null;
  }

  function Ready(props: { children: ReactNode; fallback?: ReactNode; pending?: boolean }) {
    if (!usePanel() || props.pending) return props.fallback;
    return <Suspense fallback={props.fallback}>{props.children}</Suspense>;
  }

  return Object.assign(Panel, { preload: () => preloadChunk(read), Ready });
}
