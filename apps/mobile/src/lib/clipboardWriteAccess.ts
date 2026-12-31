/** Whether the system accepts clipboard writes from this app. Only Android can block them. */
export function canWriteClipboard(): boolean {
  return true;
}
