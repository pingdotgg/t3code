import { describe, expect, it } from "@effect/vitest";

import {
  beginNativeMentionDrag,
  COMPOSER_MENTION_DRAG_TYPE,
  type ComposerMentionDropHost,
  makeComposerMentionDragHandlers,
} from "./composerMentionDrag.ts";
import { makeWorkspaceFileDropHandlers } from "./workspaceFileDrop.ts";

const makeDragEvent = (options?: {
  mention?: string;
  types?: ReadonlyArray<string>;
  format?: string;
}) => {
  const mention = options?.mention ?? "[index.md](docs/index.md)";
  const format = options?.format ?? COMPOSER_MENTION_DRAG_TYPE;
  const calls: Array<string> = [];
  const event = {
    dataTransfer: {
      types: options?.types ?? [format, "text/plain"],
      getData: (requested: string) => (requested === format ? mention : ""),
      dropEffect: "none",
    },
    nativeEvent: {
      stopPropagation: () => void calls.push("nativeStopPropagation"),
    },
    preventDefault: () => void calls.push("preventDefault"),
    stopPropagation: () => void calls.push("stopPropagation"),
  };
  return { event, calls };
};

const makeHost = (insertResult = true) => {
  const log: Array<string> = [];
  const host: ComposerMentionDropHost = {
    insertMentionAtEnd: (text) => {
      log.push(`insert:${text}`);
      return insertResult;
    },
    insertPullRequestAtEnd: (pullRequest) => {
      log.push(`pr:${pullRequest.number}`);
      return insertResult;
    },
    setDragActive: (active) => void log.push(`active:${active}`),
    onInsertRejected: () => void log.push("rejected"),
  };
  return { host, log };
};

describe("makeComposerMentionDragHandlers", () => {
  it("leaves drags without the mention payload alone", () => {
    const { host, log } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event, calls } = makeDragEvent({ types: ["Files"] });
    handlers.onDragEnter(event);
    handlers.onDragOver(event);
    handlers.onDrop(event);
    expect(calls).toEqual([]);
    expect(log).toEqual([]);
  });
});

describe("native file drags from the Files tree", () => {
  const makeWindow = () => {
    const listeners = new Map<
      string,
      (event: { relatedTarget?: unknown; buttons?: number }) => void
    >();
    return {
      addEventListener: (
        type: string,
        listener: (event: { relatedTarget?: unknown; buttons?: number }) => void,
        options: { signal: AbortSignal },
      ) => {
        listeners.set(type, listener);
        options.signal.addEventListener("abort", () => listeners.delete(type));
      },
      dispatch: (type: string, event: object = {}) => listeners.get(type)?.(event),
    };
  };
  const pathOf = (file: File) => file.name;
  const dropFiles = (
    handlers: ReturnType<typeof makeComposerMentionDragHandlers>,
    target: ReturnType<typeof makeWindow>,
    paths: ReadonlyArray<string>,
  ) => {
    const { event, calls } = makeDragEvent({ types: ["Files"] });
    const drop = {
      ...event,
      dataTransfer: { ...event.dataTransfer, files: paths.map((name) => ({ name }) as File) },
    };
    target.dispatch("drop", drop.nativeEvent);
    handlers.onDrop(drop);
    return calls;
  };

  it("inserts the mention once, and the next file drop is an ordinary one", () => {
    const { host, log } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host, pathOf);
    const target = makeWindow();
    beginNativeMentionDrag(["C:\\repo\\a.pdf"], "[a.pdf](a.pdf)", target);
    expect(dropFiles(handlers, target, ["C:/repo/a.pdf"])).toEqual([
      "preventDefault",
      "stopPropagation",
      "nativeStopPropagation",
    ]);
    expect(log).toEqual(["active:false", "insert:[a.pdf](a.pdf) "]);
    // No pointer event in between: the earlier drag must not claim another window's file.
    expect(dropFiles(handlers, target, ["C:/repo/a.pdf"])).toEqual([]);
    expect(log).toHaveLength(2);
  });

  it("is the composer's drag from the first hover, and no other target's file drag", () => {
    const { host, log } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host, pathOf);
    const workspaceLog: Array<string> = [];
    const workspace = makeWorkspaceFileDropHandlers({
      setDragActive: (active) => void workspaceLog.push(`active:${active}`),
      addFiles: () => void workspaceLog.push("files"),
      addFolders: () => void workspaceLog.push("folders"),
    });
    const overWorkspace = () => {
      const event = {
        dataTransfer: { types: ["Files"], files: [], dropEffect: "none" },
        relatedTarget: null,
        currentTarget: { contains: () => false },
        preventDefault: () => void workspaceLog.push("preventDefault"),
      };
      workspace.onDragEnter(event);
      workspace.onDragOver(event);
      workspace.onDragLeave(event);
    };
    const target = makeWindow();
    beginNativeMentionDrag(["/repo/a.pdf"], "[a.pdf](a.pdf)", target);

    // The drag crosses the timeline, leaves the window and comes back before it is dropped.
    overWorkspace();
    expect(workspaceLog).toEqual([]);
    const { event } = makeDragEvent({ types: ["Files"] });
    handlers.onDragEnter(event);
    handlers.onDragOver(event);
    expect(event.dataTransfer.dropEffect).toBe("copy");
    expect(log).toEqual(["active:true", "active:true"]);
    dropFiles(handlers, target, ["/repo/a.pdf"]);
    expect(log.slice(2)).toEqual(["active:false", "insert:[a.pdf](a.pdf) "]);

    overWorkspace();
    expect(workspaceLog).toEqual([
      "preventDefault",
      "active:true",
      "preventDefault",
      "active:true",
      "preventDefault",
      "active:false",
    ]);
  });

  it("stays the tree's drag for every handler of the drop that ends it", () => {
    const log: Array<string> = [];
    const workspace = makeWorkspaceFileDropHandlers({
      setDragActive: (active) => void log.push(`active:${active}`),
      addFiles: (files) => void log.push(`files:${files.length}`),
      addFolders: () => void log.push("folders"),
    });
    const dropOnWorkspace = () =>
      workspace.onDrop({
        dataTransfer: { types: ["Files"], files: [{ name: "a.pdf" } as File], dropEffect: "none" },
        relatedTarget: null,
        currentTarget: { contains: () => false },
        preventDefault: () => {},
      });
    const target = makeWindow();
    beginNativeMentionDrag(["/repo/a.pdf"], "[a.pdf](a.pdf)", target);
    const drop = { eventPhase: 3 };
    target.dispatch("drop", drop);
    dropOnWorkspace();
    expect(log).toEqual([]);

    drop.eventPhase = 0;
    dropOnWorkspace();
    expect(log).toEqual(["active:false", "files:1"]);
  });

  it("leaves other files alone, including after the tree drag ended elsewhere", () => {
    const { host, log } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host, pathOf);
    const target = makeWindow();

    beginNativeMentionDrag(["/repo/a.pdf"], "[a.pdf](a.pdf)", target);
    expect(dropFiles(handlers, target, ["/repo/b.png"])).toEqual([]);
    expect(dropFiles(handlers, target, ["/repo/a.pdf"])).toEqual([]);

    const endings: ReadonlyArray<() => void> = [
      () => target.dispatch("drop", {}),
      () => target.dispatch("dragend"),
      () => target.dispatch("blur"),
      () => target.dispatch("pointerdown"),
      () => target.dispatch("pointermove", { buttons: 0 }),
    ];
    for (const end of endings) {
      beginNativeMentionDrag(["/repo/a.pdf"], "[a.pdf](a.pdf)", target);
      target.dispatch("pointermove", { buttons: 1 });
      end();
      expect(dropFiles(handlers, target, ["/repo/a.pdf"])).toEqual([]);
    }
    expect(log).toEqual([]);
  });
});
