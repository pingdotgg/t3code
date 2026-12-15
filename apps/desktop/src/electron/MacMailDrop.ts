// oxlint-disable effecttsgo/node-builtin-import -- AppKit needs a private destination immediately, and file promises require O_NOFOLLOW.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
// oxlint-enable effecttsgo/node-builtin-import

import type { WebContents } from "electron";
import { PREPARE_MAIL_DROP_CHANNEL, RECEIVE_MAIL_DROP_CHANNEL } from "../ipc/channels.ts";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts";

export async function readPromisedMail(directory: string, path: string) {
  if (NodePath.dirname(path) !== directory || NodePath.extname(path).toLowerCase() !== ".eml") {
    return null;
  }
  try {
    await using file = await NodeFS.promises.open(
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
    if ((await NodeFS.promises.readdir(directory)).length !== 1) return null;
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
  fileNames(): { count(): number };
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
          // Legacy providers can advertise a single type for several files. AppKit populates
          // fileNames only after requesting the export. Drain all callbacks before cleanup.
          let delivered = 0;
          receiver.receivePromisedFilesAtDestination$options$operationQueue$reader$(
            destination,
            options,
            queue,
            typedBlock("@?<v@?@@>", (url, error) => {
              delivered += 1;
              const count = receiver.fileNames().count();
              if (delivered < count) return;
              resolve(count === 1 && delivered === 1 && !error && url ? String(url.path()) : null);
            }),
          );
          const path = await promise;
          return path === null ? null : await readPromisedMail(dir, path);
        } finally {
          signal.removeEventListener("abort", cancel);
          await NodeFS.promises.rm(dir, { recursive: true, force: true });
        }
      },
    };
  };
}

// Keep each promise with the window that received the drag. Pop-outs don't have access
// to the main window's privileged IPC handlers.
export function registerMailDrop(contents: WebContents) {
  let prepare: ReturnType<typeof loadMailDrop> | undefined;
  let pending: ReturnType<ReturnType<typeof loadMailDrop>> = null;
  contents.ipc.on(PREPARE_MAIL_DROP_CHANNEL, (event) => {
    if (event.senderFrame !== contents.mainFrame) {
      event.returnValue = null;
      return;
    }
    pending = null;
    try {
      prepare ??= loadMailDrop();
      pending = prepare();
    } catch {
      // The optional native module may be absent from development builds.
    }
    event.returnValue = pending?.id ?? null;
  });
  contents.ipc.handle(RECEIVE_MAIL_DROP_CHANNEL, (event, id: unknown) => {
    if (event.senderFrame !== contents.mainFrame || !pending || pending.id !== id) return null;
    const drop = pending;
    pending = null;
    return drop.receive(AbortSignal.timeout(30_000)).catch(() => null);
  });
}
