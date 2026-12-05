import * as Schema from "effect/Schema";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";

// Android's shared Binder transaction buffer is ~1 MiB and strings parcel as UTF-16 (2 bytes/unit).
export const ANDROID_CLIPBOARD_MAX_UTF16_BYTES = 512 * 1024;
const CLIPBOARD_VERIFY_MIN_CHARS = 16 * 1024;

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
  /** Refuse writes exceeding this UTF-16 byte cap before calling the native clipboard. */
  readonly maxUtf16Bytes?: number;
  /** Read back large writes to detect silent truncation (Android only; iOS shows a paste prompt). */
  readonly verify?: boolean;
}

export async function tryCopyTextWithHaptic(
  value: string,
  options: CopyTextWithHapticOptions = {},
): Promise<boolean> {
  const target = options.target ?? "text";
  const feedback = options.feedback ?? "light-impact";

  if (options.maxUtf16Bytes !== undefined && value.length * 2 > options.maxUtf16Bytes) {
    return false;
  }

  try {
    await Clipboard.setStringAsync(value);
    if (options.verify && value.length >= CLIPBOARD_VERIFY_MIN_CHARS) {
      const stored = await Clipboard.getStringAsync();
      // Android 10+ returns "" while a closing menu briefly holds focus; only flag a non-empty mismatch.
      if (stored.length > 0 && stored !== value) {
        throw new Error(`Clipboard stored ${stored.length} of ${value.length} characters.`);
      }
    }
  } catch (cause) {
    const error = new CopyTextClipboardWriteError({ target, cause });
    console.error(error.message, { _tag: error._tag, target, stack: error.stack });
    return false;
  }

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

  return true;
}

export function copyTextWithHaptic(value: string, options: CopyTextWithHapticOptions = {}): void {
  void tryCopyTextWithHaptic(value, options);
}
