import * as Schema from "effect/Schema";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { Platform } from "react-native";
import { notifyClipboardWriteStart } from "./clipboardWriteObserver";

/**
 * Android hands a clip to the system in one Binder transaction of at most 1 MiB, with text as
 * UTF-16, so no longer text can arrive. Callers refuse it up front and offer the file instead.
 */
export const ANDROID_CLIPBOARD_MAX_CHARS = 512 * 1024;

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
  /** On Android, read the clip back and fail when the system kept less than was written. */
  readonly verify?: boolean;
}

export async function tryCopyTextWithHaptic(
  value: string,
  options: CopyTextWithHapticOptions = {},
): Promise<boolean> {
  if (Platform.OS === "android" && value.length > ANDROID_CLIPBOARD_MAX_CHARS) return false;
  notifyClipboardWriteStart();
  const target = options.target ?? "text";
  const feedback = options.feedback ?? "light-impact";

  try {
    await Clipboard.setStringAsync(value);
    if (
      options.verify &&
      Platform.OS === "android" &&
      (await Clipboard.getStringAsync()) !== value
    ) {
      console.error(`Clipboard kept less of the ${target} than was written.`);
      return false;
    }
  } catch (cause) {
    const error = new CopyTextClipboardWriteError({ target, cause });
    console.error(error.message, { _tag: error._tag, target, stack: error.stack });
    return false;
  }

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

  return true;
}

export function copyTextWithHaptic(value: string, options: CopyTextWithHapticOptions = {}): void {
  void tryCopyTextWithHaptic(value, options);
}
