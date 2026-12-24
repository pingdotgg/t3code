import { useState } from "react";

/** Whether any save given to `track` is still running, for a row that shows a slow one. */
export function useSaving() {
  const [running, setRunning] = useState(0);
  return {
    saving: running > 0,
    track: (save: Promise<unknown>) => {
      setRunning((count) => count + 1);
      void save.finally(() => setRunning((count) => count - 1));
    },
  };
}
