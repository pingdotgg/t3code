const revealers = new Set<(requestId: string) => boolean>();

/** The timeline lends this a way to scroll an approval back in after virtualization dropped it. */
export function setApprovalRevealer(next: (requestId: string) => boolean) {
  revealers.add(next);
  return () => {
    revealers.delete(next);
  };
}

/** Scrolls the timeline row holding an approval into view; false when no mounted timeline has it. */
export function scrollApprovalIntoView(requestId: string): boolean {
  for (const reveal of revealers) {
    if (reveal(requestId)) return true;
  }
  return false;
}
