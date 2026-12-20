import * as Schema from "effect/Schema";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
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
  /**
   * For a copy that may be large. On Android a clip crosses processes in a Binder transaction of
   * about 1 MiB, so the clip is read back and the copy fails when less than `value` is there.
   */
  readonly verify?: boolean;
}

export async function tryCopyTextWithHaptic(
  value: string,
  options: CopyTextWithHapticOptions = {},
): Promise<boolean> {
  notifyClipboardWriteStart();
  const target = options.target ?? "text";
  const feedback = options.feedback ?? "light-impact";

  try {
    await Clipboard.setStringAsync(value);
    if (
      options.verify &&
      Platform.OS === "android" &&
      (await Clipboard.getStringAsync()).length < value.length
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
