import { isTauri } from "../env";

const WORKER_IDLE_TTL_MS = isTauri ? 30_000 : 120_000;

export function createSharedWorker<T extends object>(
  create: () => T,
  dispose: (worker: T) => void,
) {
  let current: T | undefined;
  let consumers = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return {
    get current() {
      return current;
    },
    acquire() {
      const worker = (current ??= create());
      clearTimeout(timer);
      consumers += 1;
      return worker;
    },
    release() {
      consumers -= 1;
      if (consumers !== 0) return;
      timer = setTimeout(() => {
        const worker = current;
        current = undefined;
        timer = undefined;
        if (worker) dispose(worker);
      }, WORKER_IDLE_TTL_MS);
    },
  };
}
