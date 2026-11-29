const SSE_EVENT_SEPARATOR = /(?:\r\n|\r(?!\n)|\n){2}/u;
// A separator is at most four characters, so one that a new chunk completes starts within the
// last three characters already read. Scanning only those plus the chunk keeps parsing linear.
const SEPARATOR_OVERLAP = 3;

function sseEventData(rawEvent: string): string {
  return rawEvent
    .split(/\r\n|\r|\n/u)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n");
}

async function* sseDataLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let eventParts: string[] = [];
  let unscanned = "";
  while (true) {
    const { done, value } = await abortable(reader.read(), signal);
    if (done) return;
    let text = unscanned + decoder.decode(value, { stream: true });
    let separator = SSE_EVENT_SEPARATOR.exec(text);
    while (separator !== null) {
      eventParts.push(text.slice(0, separator.index));
      const data = sseEventData(eventParts.join(""));
      eventParts = [];
      text = text.slice(separator.index + separator[0].length);
      if (data.length > 0) yield data;
      separator = SSE_EVENT_SEPARATOR.exec(text);
    }
    const scannedLength = Math.max(0, text.length - SEPARATOR_OVERLAP);
    eventParts.push(text.slice(0, scannedLength));
    unscanned = text.slice(scannedLength);
  }
}

async function readText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await abortable(reader.read(), signal);
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

export function abortable<A>(promise: Promise<A>, signal?: AbortSignal): Promise<A> {
  if (signal === undefined) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export async function discardResponseBodyAsync(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export async function* responsePayloadsAsync(
  response: Response,
  signal?: AbortSignal,
): AsyncGenerator<unknown> {
  if (response.status === 202 || response.status === 204) {
    await discardResponseBodyAsync(response);
    return;
  }
  if (response.body === null) return;
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const mediaType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim();
    if (mediaType.toLowerCase() === "text/event-stream") {
      for await (const data of sseDataLines(reader, signal)) yield JSON.parse(data);
    } else {
      const text = await readText(reader, signal);
      if (text.trim().length > 0) yield JSON.parse(text);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
