import * as Schema from "effect/Schema";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import { notifyClipboardWriteStart } from "./clipboardWriteObserver";

export class CopyTextClipboardWriteError extends Schema.TaggedError<CopyTextClipboardWriteError>()(
  "CopyTextClipboardWriteError",
  {
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to copy ${this.target} to the clipboard.`;
  }
}

export class CopyTextHapticFeedbackError extends Schema.TaggedError<CopyTextHapticFeedbackError>()(
  "CopyTextHapticFeedbackError",
  {
    target: Schema.String,
    feedback: Schema.Literals(["light-impact", "selection"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to trigger ${this.feedback} haptic feedback after copying ${this.target}.`;
  }
}

interface CopyTextWithHapticOptions {
  readonly target?: string;
  readonly feedback?: "light-impact" | "selection";
  /** Rich text written alongside `value`. Android derives the plain text from its visible text. */
  readonly html?: string;
}

// Absent from iOS builds made before copyHtml existed; those copy `value` alone.
const nativeClipboard =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{
        copyHtml?: (html: string, text: string) => Promise<void>;
      }>("T3NativeControls")
    : null;

function writeClipboard(value: string, html: string | undefined): Promise<unknown> {
  if (html === undefined) return Clipboard.setStringAsync(value);
  if (Platform.OS !== "ios")
    return Clipboard.setStringAsync(html, { inputFormat: Clipboard.StringFormat.HTML });
  // expo-clipboard's iOS HTML import can stall off the main thread and then blank the pasteboard.
  return nativeClipboard?.copyHtml
    ? nativeClipboard.copyHtml(html, value)
    : Clipboard.setStringAsync(value);
}

export async function tryCopyTextWithHaptic(
  value: string,
  options: CopyTextWithHapticOptions = {},
): Promise<boolean> {
  notifyClipboardWriteStart();
  const target = options.target ?? "text";
  const feedback = options.feedback ?? "light-impact";

  const clipboardWrite = (async () => {
    try {
      await writeClipboard(value, options.html);
      return true;
    } catch (cause) {
      const error = new CopyTextClipboardWriteError({ target, cause });
      console.error(error.message, { _tag: error._tag, target, stack: error.stack });
      return false;
    }
  })();

  void (async () => {
    try {
      if (feedback === "selection") {
        await Haptics.selectionAsync();
      } else {
        await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
    } catch (cause) {
      const error = new CopyTextHapticFeedbackError({ target, feedback, cause });
      console.error(error.message, { _tag: error._tag, target, feedback, stack: error.stack });
    }
  })();

  return await clipboardWrite;
}

export function copyTextWithHaptic(value: string, options: CopyTextWithHapticOptions = {}): void {
  void tryCopyTextWithHaptic(value, options);
}
