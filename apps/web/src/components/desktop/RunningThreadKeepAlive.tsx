// Non-visible running threads receive lightweight status, unread, and notification updates
// through the shell stream. Mounting full token-by-token detail streams for every background
// thread multiplies renderer memory and CPU under concurrent runs.
export function RunningThreadKeepAlive() {
  return null;
}
