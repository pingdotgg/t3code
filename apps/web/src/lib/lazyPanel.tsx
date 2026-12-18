import { type FunctionComponent, type ReactNode, useLayoutEffect, useState } from "react";
import { preloadChunk, trackRequiredChunkLoad } from "./chunkReloadGuard";

// React can hold a Suspense fallback for 300 ms even when the import finishes in one frame.
// Share successful loads with hover preloads, but keep failures local to the mounted panel.
export function lazyPanel<Props extends object>(
  load: () => Promise<{ default: FunctionComponent<Props> }>,
) {
  type Module = Awaited<ReturnType<typeof load>>;
  let loaded: Module | null = null;
  let pending: Promise<Module> | undefined;

  function read() {
    return (pending ??= load().then(
      (module) => {
        loaded = module;
        return module;
      },
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    ));
  }

  function usePanel() {
    const [result, setResult] = useState<Module | { error: unknown } | null>(() => loaded);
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

  function Ready({ children, fallback }: { children: ReactNode; fallback?: ReactNode }) {
    return usePanel() ? children : fallback;
  }

  return Object.assign(Panel, { preload: () => preloadChunk(read), Ready });
}
