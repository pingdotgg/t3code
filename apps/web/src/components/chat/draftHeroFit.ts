const HEADLINE_ROOM = "--draft-hero-headline-room";
const PROMPT_ROOM = "--draft-hero-prompt-room";

/**
 * The headline floats above the composer, so a tall draft would lift it onto the page header.
 * Once they meet, keeps the headline's height free above the composer and caps the prompt at what
 * is left, or hides the headline when even the shortest prompt leaves it no room.
 */
export function fitDraftHero(overlay: HTMLElement) {
  const stack = overlay.querySelector<HTMLElement>('[data-chat-composer-stack="true"]');
  const headline = stack?.querySelector<HTMLElement>("[data-draft-hero-headline]");
  const prompt = stack?.querySelector<HTMLElement>(".composer-tiptap");
  if (!stack?.parentElement || !headline || !prompt) return;
  // Offsets, not rects: the send transition moves the composer with a transform.
  const headlineHeight = Math.max(0, -headline.offsetTop);
  const collides = stack.parentElement.offsetTop < headlineHeight;
  if (!collides && !overlay.style.getPropertyValue(PROMPT_ROOM)) return;
  const height = (element: HTMLElement) => element.getBoundingClientRect().height;
  const room = height(overlay) - (height(stack) - height(prompt));
  const minHeight = Number.parseFloat(getComputedStyle(prompt).minHeight) || 0;
  const kept = room - headlineHeight >= minHeight ? headlineHeight : 0;
  headline.style.visibility = kept === headlineHeight ? "" : "hidden";
  overlay.style.setProperty(HEADLINE_ROOM, `${kept}px`);
  overlay.style.setProperty(PROMPT_ROOM, `${Math.max(0, Math.floor(room - kept))}px`);
}

export function clearDraftHeroFit(overlay: HTMLElement) {
  overlay.style.removeProperty(HEADLINE_ROOM);
  overlay.style.removeProperty(PROMPT_ROOM);
}
