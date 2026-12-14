// oxlint-disable effecttsgo/node-builtin-import -- AppKit needs a private destination immediately, and file promises require O_NOFOLLOW.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts";

export async function readPromisedMail(directory: string, path: string) {
  if (NodePath.dirname(path) !== directory || NodePath.extname(path).toLowerCase() !== ".eml") {
    return null;
  }
  try {
    await using file = await NodeFSP.open(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      !info.size ||
      info.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES
    )
      return null;
    const bytes = new Uint8Array(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return { name: NodePath.basename(path), bytes };
  } catch {
    return null;
  }
}

// objc-js is an optional dependency on Darwin. Keep the untyped Objective-C selectors here.
interface MailReceiver {
  fileTypes(): { count(): number; firstObject(): object };
  receivePromisedFilesAtDestination$options$operationQueue$reader$(
    destination: object,
    options: object,
    queue: object,
    reader: object,
  ): void;
}

interface AppKit {
  NSString: { stringWithUTF8String$(text: string): object };
  NSURL: { fileURLWithPath$isDirectory$(path: object, directory: boolean): object };
  NSOperationQueue: { new: () => object };
  NSDictionary: { dictionary(): object };
  NSArray: { arrayWithObject$(value: object): object };
  NSFilePromiseReceiver: object;
  NSPasteboard: {
    pasteboardWithName$(name: object): {
      changeCount(): number;
      readObjectsForClasses$options$(
        classes: object,
        options: null,
      ): {
        count(): number;
        firstObject(): MailReceiver;
      } | null;
    };
  };
}

function loadMailDrop() {
  const { NobjcLibrary, typedBlock } = require("objc-js") as {
    NobjcLibrary: new (path: string) => AppKit;
    typedBlock: (
      signature: string,
      callback: (url: { path(): object } | null, error: unknown) => void,
    ) => object;
  };
  const kit = new NobjcLibrary("/System/Library/Frameworks/AppKit.framework/AppKit");
  const string = (text: string) => kit.NSString.stringWithUTF8String$(text);
  // NSPasteboardNameDrag, separate from the user's clipboard.
  const board = kit.NSPasteboard.pasteboardWithName$(string("Apple CFPasteboard drag"));
  const classes = kit.NSArray.arrayWithObject$(kit.NSFilePromiseReceiver);
  const options = kit.NSDictionary.dictionary();
  // A background queue lets objc-js deliver the callback on Node's event loop.
  const queue = kit.NSOperationQueue.new();
  return () => {
    const id = board.changeCount();
    const receivers = board.readObjectsForClasses$options$(classes, null);
    if (receivers?.count() !== 1) return null;
    const receiver = receivers.firstObject();
    const types = receiver.fileTypes();
    if (types.count() !== 1 || String(types.firstObject()) !== "com.apple.mail.email") return null;
    return {
      id,
      async receive(signal: AbortSignal) {
        if (board.changeCount() !== id) return null;
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mail-"));
        const { promise, resolve } = Promise.withResolvers<string | null>();
        const cancel = () => resolve(null);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          const destination = kit.NSURL.fileURLWithPath$isDirectory$(string(dir), true);
          receiver.receivePromisedFilesAtDestination$options$operationQueue$reader$(
            destination,
            options,
            queue,
            typedBlock("@?<v@?@@>", (url, error) => {
              resolve(error || !url ? null : String(url.path()));
            }),
          );
          const path = await promise;
          return path === null ? null : await readPromisedMail(dir, path);
        } finally {
          signal.removeEventListener("abort", cancel);
          await NodeFSP.rm(dir, { recursive: true, force: true });
        }
      },
    };
  };
}

export function makeMailDrop() {
  let prepare: ReturnType<typeof loadMailDrop> | undefined;
  let pending: ReturnType<ReturnType<typeof loadMailDrop>> = null;
  return {
    prepare() {
      pending = null;
      try {
        prepare ??= loadMailDrop();
        pending = prepare();
        return pending?.id ?? null;
      } catch {
        return null;
      }
    },
    receive(id: number, signal: AbortSignal) {
      if (pending?.id !== id) return Promise.resolve(null);
      const drop = pending;
      pending = null;
      return drop.receive(signal).catch(() => null);
    },
  };
}
