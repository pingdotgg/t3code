export interface UpdatesLogEntryLike {
  readonly timestamp: number;
  readonly message: string;
  readonly code: string;
  readonly level: string;
  readonly stacktrace?: ReadonlyArray<string>;
}

export interface StartupCrashRecord {
  readonly timestamp: number;
  readonly description: string;
  readonly frames: ReadonlyArray<string>;
  readonly detail: string;
}

// expo-updates words the same crash differently per platform. iOS writes one entry.
const FATAL_PREFIX = "ErrorRecovery fatal exception: ";
// Android writes the exception first, then the crash if it could not fall back to another update.
const ANDROID_EXCEPTION_PREFIX = "ErrorRecovery: exception encountered: ";
const ANDROID_RECOVERY_START_MESSAGE =
  "UpdatesErrorRecovery: attempting to fetch a new update, waiting";
const ANDROID_CRASH_MESSAGE = "UpdatesErrorRecovery: could not recover from error, crashing";
const ANDROID_NOT_READY_PREFIX = "[runtime not ready]: ";
const ANDROID_STACK_SEPARATOR = ", stack:\n";
const DESCRIPTION_PREFIX = "Description: ";
const UNHANDLED_PREFIX = "Unhandled JS Exception: ";

export function parseStartupCrashRecords(
  entries: ReadonlyArray<UpdatesLogEntryLike>,
): ReadonlyArray<StartupCrashRecord> {
  const records: StartupCrashRecord[] = [];
  let latestException: UpdatesLogEntryLike | undefined;
  // Android crashes with the exception that started recovery, even if others followed it.
  let primaryException: UpdatesLogEntryLike | undefined;
  for (const entry of entries) {
    if (entry.message.startsWith(ANDROID_EXCEPTION_PREFIX)) {
      latestException = entry;
      continue;
    }
    if (entry.message === ANDROID_RECOVERY_START_MESSAGE) {
      primaryException = latestException;
      continue;
    }
    if (entry.message === ANDROID_CRASH_MESSAGE) {
      const exception = primaryException ?? latestException;
      if (exception) records.push(androidCrashRecord(entry.timestamp, exception));
      latestException = undefined;
      primaryException = undefined;
      continue;
    }
    if (entry.code !== "JSRuntimeError" || !entry.message.startsWith(FATAL_PREFIX)) continue;
    const body = entry.message.slice(FATAL_PREFIX.length);
    const lines = body.split("\n");
    const descriptionLine = lines.find((line) => line.startsWith(DESCRIPTION_PREFIX));
    if (descriptionLine === undefined) continue;
    let description = descriptionLine.slice(DESCRIPTION_PREFIX.length).trim();
    if (description.startsWith(UNHANDLED_PREFIX)) {
      description = description.slice(UNHANDLED_PREFIX.length);
    }
    const frames = lines
      .map((line) => line.trim())
      .filter((line) => line.startsWith("at "))
      .map(compactFrame);
    records.push({ timestamp: entry.timestamp, description, frames, detail: body.trim() });
  }
  return records.sort((left, right) => right.timestamp - left.timestamp);
}

function androidCrashRecord(timestamp: number, exception: UpdatesLogEntryLike): StartupCrashRecord {
  const body = exception.message.slice(ANDROID_EXCEPTION_PREFIX.length);
  const [message = "", jsStack = ""] = body.split(ANDROID_STACK_SEPARATOR);
  const description = message.startsWith(ANDROID_NOT_READY_PREFIX)
    ? message.slice(ANDROID_NOT_READY_PREFIX.length)
    : message;
  const nativeFrames = exception.stacktrace ?? [];
  return {
    timestamp,
    description,
    // For a JS error the native stack only shows React Native reporting it.
    frames: jsStack === "" ? nativeFrames : jsStack.trim().split("\n"),
    detail: [body.trim(), ...nativeFrames].join("\n"),
  };
}

function compactFrame(line: string): string {
  const match = /^at (.+?) \((.*)\)$/.exec(line);
  if (!match) return line.slice("at ".length);
  const [, name = "", location = ""] = match;
  const file = location.slice(location.lastIndexOf("/") + 1);
  return location === "<anonymous>" ? name : `${name} (${file})`;
}

export function formatStartupCrashReport(
  records: ReadonlyArray<StartupCrashRecord>,
  app: { readonly version: string; readonly build: string },
): string {
  const header = `base-layer ${app.version} (${app.build})`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- crash report text shared with maintainers
  if (records.length === 0) return `${header}\nNo startup crashes recorded.`;
  return [
    header,
    ...records.map(
      (record) => `\n--- ${new Date(record.timestamp).toISOString()} ---\n${record.detail}`,
    ),
  ].join("\n");
}
