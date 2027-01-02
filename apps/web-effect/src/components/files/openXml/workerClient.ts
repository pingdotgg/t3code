import * as Schema from "effect/Schema";
import { isElementOfAnyWindow } from "../../../lib/ownerWindow.ts";
import { resolveEventKeys } from "@t3tools/shared/keybindings";

// The window's end of apps/web's office/worker-rpc.ts protocol, for its document, presentation and
// spreadsheet workers: typed calls by method name, a key a newer queued call replaces, transfers,
// cancel on abort, and every pending call failing once the worker dies.

export type Method<Input, Output> = { readonly input: Input; readonly output: Output };
export type Methods = { readonly [name: string]: Method<unknown, unknown> };

type Response =
  | {
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
      readonly transferred: ReadonlyArray<Transferable>;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly superseded: boolean;
      readonly message: string;
      readonly code?: string;
    };

/** A worker failure; `code` is a preview failure code `previewErrorText` translates. */
export class EngineError extends Schema.TaggedError<EngineError>()("EngineError", {
  message: Schema.String,
  code: Schema.optional(Schema.String),
  superseded: Schema.Boolean,
}) {}

export const isEngineError = Schema.is(EngineError);

const engineError = (code: string) => new EngineError({ message: code, code, superseded: false });
const plainError = (message: string) => new EngineError({ message, superseded: false });

const closeBitmaps = (transfer: ReadonlyArray<Transferable>) => {
  for (const item of transfer) if (item instanceof ImageBitmap) item.close();
};

export type WorkerClient<M extends Methods> = {
  readonly call: <K extends keyof M & string>(
    method: K,
    input: M[K]["input"],
    options?: {
      readonly key?: string;
      readonly transfer?: ReadonlyArray<Transferable>;
      readonly signal?: AbortSignal;
    },
  ) => Promise<M[K]["output"]>;
  /** Whether the worker stopped answering, so every call fails. */
  readonly failed: () => boolean;
  readonly close: () => void;
};

export function createWorkerClient<M extends Methods>(
  worker: Worker,
  onFailure: (error: Error) => void,
): WorkerClient<M> {
  const pending = new Map<
    number,
    { readonly settle: (response: Response) => void; readonly reject: (error: Error) => void }
  >();
  let next = 0;
  let failure: Error | undefined;
  const fail = (error: Error, report: boolean) => {
    if (failure !== undefined) return;
    failure = error;
    for (const call of pending.values()) call.reject(error);
    pending.clear();
    worker.terminate();
    if (report) onFailure(error);
  };
  worker.addEventListener("message", (event: MessageEvent<Response>) => {
    const call = pending.get(event.data.id);
    if (!call) {
      if (event.data.ok) closeBitmaps(event.data.transferred);
      return;
    }
    pending.delete(event.data.id);
    call.settle(event.data);
  });
  worker.addEventListener("error", (event) =>
    fail(event.message ? plainError(event.message) : engineError("office-engine-stopped"), true),
  );
  worker.addEventListener("messageerror", () =>
    fail(engineError("office-engine-unreadable"), true),
  );
  return {
    call: (method, input, options = {}) => {
      if (failure !== undefined) return Promise.reject(failure);
      const aborted = plainError("The call was aborted");
      if (options.signal?.aborted) return Promise.reject(aborted);
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => fail(engineError("office-timeout"), true), 30_000);
        const abort = () => {
          clearTimeout(timeout);
          pending.delete(id);
          reject(aborted);
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Worker takes no target origin.
          worker.postMessage({ cancel: id });
        };
        options.signal?.addEventListener("abort", abort, { once: true });
        pending.set(id, {
          settle: (response) => {
            clearTimeout(timeout);
            options.signal?.removeEventListener("abort", abort);
            if (response.ok) {
              // SAFETY: the worker answers each id with the output of the method it called.
              resolve(response.value as M[typeof method]["output"]);
            } else {
              reject(
                new EngineError({
                  message: response.message,
                  superseded: response.superseded,
                  ...(response.code === undefined ? {} : { code: response.code }),
                }),
              );
            }
          },
          reject: (error) => {
            clearTimeout(timeout);
            options.signal?.removeEventListener("abort", abort);
            reject(error);
          },
        });
        worker.postMessage({ id, method, key: options.key, input }, [...(options.transfer ?? [])]);
      });
    },
    failed: () => failure !== undefined,
    close: () => fail(plainError("The Office engine was closed"), false),
  };
}

/** An SVG picture the worker cannot decode, which the window rasterizes. */
export type VectorRequest = {
  readonly asset: string;
  readonly blob: Blob;
  readonly size: { readonly width: number; readonly height: number } | undefined;
};
export type VectorBitmap = { readonly asset: string; readonly bitmap: ImageBitmap | undefined };

const MAX_IMAGE_SIDE = 2560;

/** apps/web's `rasterize`: workers have no image element, so SVG pictures decode here. */
export async function rasterize(request: VectorRequest): Promise<VectorBitmap> {
  const url = URL.createObjectURL(request.blob);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    const shrink = Math.min(1, MAX_IMAGE_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    const size = request.size ?? {
      width: Math.max(1, Math.round(image.naturalWidth * shrink)),
      height: Math.max(1, Math.round(image.naturalHeight * shrink)),
    };
    return {
      asset: request.asset,
      bitmap: await createImageBitmap(image, {
        resizeWidth: size.width,
        resizeHeight: size.height,
        resizeQuality: "high",
      }),
    };
  } catch {
    return { asset: request.asset, bitmap: undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Cmd/Ctrl+A inside `node` selects only `node`'s content. */
export function selectAllWithin(node: HTMLElement, event: KeyboardEvent) {
  const mac = /mac/i.test(navigator.platform);
  const origin = event.composedPath()[0];
  if (
    event.defaultPrevented ||
    event.isComposing ||
    !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) ||
    event.shiftKey ||
    event.altKey ||
    !resolveEventKeys(event).has("a") ||
    (origin !== undefined && isElementOfAnyWindow(origin) && origin.matches("input, textarea"))
  ) {
    return;
  }
  event.preventDefault();
  // A popped-out chat's preview selects in its own window's document.
  node.ownerDocument.getSelection()?.selectAllChildren(node);
}

/** Cmd/Ctrl+A inside a rendered document selects only that document. */
export function scopeSelectAll(node: HTMLElement) {
  node.tabIndex = -1;
  node.addEventListener("keydown", (event) => selectAllWithin(node, event));
}
