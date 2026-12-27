const PROMPT_ROOM = "--draft-hero-prompt-room";

/**
 * The headline floats above the composer, so a tall draft would lift it onto the page header.
 * Caps the prompt at the room the pane leaves it, and hides the headline when even the shortest
 * prompt leaves none.
 */
export function fitDraftHero(overlay: HTMLElement) {
  const stack = overlay.querySelector<HTMLElement>('[data-chat-composer-stack="true"]');
  const headline = stack?.querySelector<HTMLElement>("[data-draft-hero-headline]");
  const prompt = stack?.querySelector<HTMLElement>(".composer-tiptap");
  if (!stack || !headline || !prompt) return;
  const stackRect = stack.getBoundingClientRect();
  const headlineReach = Math.max(0, stackRect.top - headline.getBoundingClientRect().top);
  const roomWithoutHeadline =
    overlay.getBoundingClientRect().height -
    (stackRect.height - prompt.getBoundingClientRect().height);
  const room = roomWithoutHeadline - headlineReach;
  const fits = room >= (Number.parseFloat(getComputedStyle(prompt).minHeight) || 0);
  headline.style.visibility = fits ? "" : "hidden";
  overlay.style.setProperty(
    PROMPT_ROOM,
    `${Math.max(0, Math.floor(fits ? room : roomWithoutHeadline))}px`,
  );
}

export function clearDraftHeroFit(overlay: HTMLElement) {
  overlay.style.removeProperty(PROMPT_ROOM);
}
