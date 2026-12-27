// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
const handlers = new Map<string, () => void>();
export function registerCommitAndPush(key: string, run: () => void) {
  handlers.set(key, run);
  return () => {
    if (handlers.get(key) === run) handlers.delete(key);
  };
}
export function requestCommitAndPush(key: string) {
  handlers.get(key)?.();
}
