/** The feed's estimatedItemSize. A new list mounts rows until their guesses fill the viewport. */
export const THREAD_FEED_ESTIMATED_ITEM_SIZE = 360;

const MAX_REMEMBERED_THREADS = 16;

// Module scope so a reopened thread's new feed starts from the heights its last feed measured.
const rememberedThreads = new Map<
  string,
  { readonly geometry: string; readonly heights: Map<string, number> }
>();

/** `geometry` names the row width and text size the height was measured at. */
export function rememberThreadFeedRowHeight(
  threadKey: string,
  geometry: string,
  rowId: string,
  height: number,
) {
  const remembered = rememberedThreads.get(threadKey);
  const thread = remembered?.geometry === geometry ? remembered : { geometry, heights: new Map() };
  thread.heights.set(rowId, height);
  rememberedThreads.delete(threadKey);
  rememberedThreads.set(threadKey, thread);
  if (rememberedThreads.size > MAX_REMEMBERED_THREADS) {
    const [oldest] = rememberedThreads.keys();
    if (oldest !== undefined) rememberedThreads.delete(oldest);
  }
}

export function rememberedThreadFeedRowHeight(threadKey: string, geometry: string, rowId: string) {
  const thread = rememberedThreads.get(threadKey);
  return thread?.geometry === geometry ? thread.heights.get(rowId) : undefined;
}

const LINK_TARGET = /\]\([^)]*\)/g;

/**
 * A height the markdown cannot render below: blank lines, headings, images, and folded
 * `<details>` count for nothing or one line, and prose wraps at a generous line length.
 */
export function markdownHeightFloor(
  markdown: string,
  width: number,
  typography: { readonly fontSize: number; readonly lineHeight: number },
) {
  const charactersPerLine = Math.max(1, width / (typography.fontSize * 0.45));
  let lines = 0;
  let fenced = false;
  let detailsDepth = 0;
  for (const line of markdown.split("\n")) {
    const text = line.trim();
    if (text.startsWith("```") || text.startsWith("~~~")) {
      fenced = !fenced;
    } else if (fenced) {
      // Code is set smaller and scrolls instead of wrapping.
      if (detailsDepth === 0) lines += 0.7;
    } else if (/^<details\b/i.test(text)) {
      if (detailsDepth === 0) lines += 1;
      detailsDepth += 1;
    } else if (/^<\/details>/i.test(text)) {
      detailsDepth = Math.max(0, detailsDepth - 1);
    } else if (detailsDepth === 0 && /[^\s|:-]/.test(text)) {
      // Table rows scroll sideways rather than wrap.
      lines += text.startsWith("|")
        ? 1
        : Math.ceil(text.replace(LINK_TARGET, "]").length / charactersPerLine);
    }
  }
  return lines * typography.lineHeight;
}

// The list asks for every unmeasured row's guess on each layout pass, streaming included.
const messageFloors = new WeakMap<object, { readonly geometry: string; readonly height: number }>();

export function messageHeightFloor(
  message: { readonly text: string },
  width: number,
  typography: { readonly fontSize: number; readonly lineHeight: number },
) {
  const geometry = `${width}:${typography.fontSize}:${typography.lineHeight}`;
  const cached = messageFloors.get(message);
  if (cached?.geometry === geometry) return cached.height;
  const height = markdownHeightFloor(message.text, width, typography);
  messageFloors.set(message, { geometry, height });
  return height;
}
