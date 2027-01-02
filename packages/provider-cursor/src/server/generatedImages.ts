import type { ToolCall } from "@cursor/sdk";
import * as Effect from "effect/Effect";

/**
 * Where Cursor saved a generated image. `args.filePath` is only the name the model asked for:
 * Cursor picks the folder and extension, and renames on a clash.
 */
export function cursorGeneratedImagePath(toolCall: ToolCall) {
  if (toolCall.type !== "generateImage" || toolCall.result?.status !== "success") return undefined;
  // Steps saved for a subagent are untyped, and the SDK sends "" when it has no path.
  const saved: unknown = toolCall.result.value?.filePath;
  return typeof saved === "string" && saved.trim().length > 0 ? saved.trim() : undefined;
}

/**
 * Images one agent generated in a turn. Cursor tells the model that the client displays them,
 * so they go under the agent's last reply when the turn ends. A collapsed turn keeps only that
 * reply visible, so a separate message after it would hide it.
 */
export class CursorGeneratedImages<Reply extends { readonly text: string }> {
  private readonly paths = new Set<string>();
  private reply: Reply | undefined;

  record(toolCall: ToolCall) {
    const path = cursorGeneratedImagePath(toolCall);
    if (path !== undefined) this.paths.add(path);
  }

  replied(reply: Reply) {
    if (reply.text.trim().length > 0) this.reply = reply;
  }

  /** Adds each image `text` does not show yet. The images are handed out once. */
  embedIn(text: string): Effect.Effect<string> {
    if (this.paths.size === 0) return Effect.succeed(text);
    // The chat markdown pipeline is about 3 MB of heap; load it only once a turn made an image.
    return Effect.promise(() => import("@t3tools/shared/generatedImageMarkdown")).pipe(
      Effect.map(({ appendGeneratedImageEmbeds }) => {
        const embedded = appendGeneratedImageEmbeds(text, this.paths);
        this.paths.clear();
        return embedded;
      }),
    );
  }

  /**
   * The last reply with the images added, or no reply when they need a new one. Undefined when
   * nothing is missing.
   */
  take() {
    const { reply } = this;
    const before = reply?.text ?? "";
    return this.embedIn(before).pipe(
      Effect.map((text) => (text === before ? undefined : { reply, text })),
    );
  }
}
