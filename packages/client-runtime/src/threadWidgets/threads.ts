import { type EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadFamily } from "@t3tools/contracts/orchestrationV2";
import type {
  ThreadWidget,
  ThreadWidgetChange,
  ThreadWidgetNotification,
  ThreadWidgetPinInput,
} from "@t3tools/contracts/threadWidget";
import type { T3Command } from "@t3tools/shared/mcpAppHostApi";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { scopeThreadRef } from "../environment/index.ts";
import { thrownErrorMessage } from "../errors/index.ts";
import type { createMcpAppEnvironmentAtoms } from "../state/mcpApps.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type { createThreadEnvironmentAtoms } from "../state/threadCommands.ts";
import { WIDGET_COPY } from "./copy.ts";
import { emitToWidget, setWidgetLive, widgetLiveAtom } from "./live.ts";
import {
  toWidgetPins,
  unreadNotifications,
  widgetKey,
  type WidgetPin,
  widgetThreadRef,
} from "./pins.ts";

/** About how long a widget's own news and the end of the turn that caused it lie apart. */
const SAME_NEWS_MS = 60_000;

/** Reading, changing and sending from the widgets of one client's threads. */
export function createThreadWidgets<FamilyError>(client: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly mcpApps: Pick<
    ReturnType<typeof createMcpAppEnvironmentAtoms>,
    "threadWidgets" | "changeWidget" | "pinWidget"
  >;
  readonly threads: Pick<ReturnType<typeof createThreadEnvironmentAtoms>, "startTurn" | "create">;
  readonly families: {
    readonly familyAtom: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, FamilyError>>;
  };
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly waitForThreadShell: (ref: ScopedThreadRef) => Promise<boolean>;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
  readonly newId: () => string;
  readonly creationSource?: "web" | "mobile";
}) {
  const { registry, creationSource = "web" } = client;
  const widgetsAtom = (ref: ScopedThreadRef) =>
    client.mcpApps.threadWidgets({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId },
    });

  const readPins = (ref: ScopedThreadRef): ReadonlyArray<WidgetPin> =>
    toWidgetPins(
      AsyncResult.getOrElse(registry.get(widgetsAtom(ref)), () => ({ widgets: [] })).widgets,
    );
  const readPin = (ref: ScopedThreadRef, id: string) => readPins(ref).find((pin) => pin.id === id);
  /** False also while the thread's widgets are not loaded, when nobody can tell. */
  const isUnpinned = (ref: ScopedThreadRef, id: string) =>
    AsyncResult.isSuccess(registry.get(widgetsAtom(ref))) && readPin(ref, id) === undefined;

  const change = (ref: ScopedThreadRef, id: ThreadWidget["id"], edit: ThreadWidgetChange) =>
    runAtomCommand(registry, client.mcpApps.changeWidget, {
      environmentId: ref.environmentId,
      input: { id, change: edit },
    });
  const markRead = (ref: ScopedThreadRef, id: string) => {
    if (!client.canOperate(ref.environmentId)) return;
    const pin = readPin(ref, id);
    if (pin && unreadNotifications(pin).length > 0) void change(ref, pin.id, { type: "read" });
  };

  /** Whether a widget on `ref` already tells the user what this thread did: open, or with fresh news. */
  const showsThread = (
    ref: ScopedThreadRef,
    threadId: ThreadId,
    device: {
      readonly isOpen: (pin: WidgetPin) => boolean;
      readonly isMuted: (id: string) => boolean;
      readonly now: number;
    },
  ) =>
    readPins(ref).some(
      (pin) =>
        pin.linkedThreadId === threadId &&
        (device.isOpen(pin) ||
          (!device.isMuted(pin.id) &&
            unreadNotifications(pin).some(({ at }) => device.now - Date.parse(at) < SAME_NEWS_MS))),
    );

  const readFamily = (ref: ScopedThreadRef) =>
    Effect.runPromise(
      AtomRegistry.getResult(
        registry,
        client.families.familyAtom(ref.environmentId, ref.threadId),
        { suspendOnWaiting: true },
      ).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
  const requireSuccess = (result: AtomCommandResult<unknown, unknown>, fallback: string, m: M) => {
    if (result._tag === "Success") return;
    throw new Error(
      (isAtomCommandInterrupted(result)
        ? null
        : thrownErrorMessage(squashAtomCommandFailure(result), m)) ?? m(fallback),
    );
  };
  const requireOperate = (environmentId: EnvironmentId, m: M) => {
    if (!client.canOperate(environmentId)) throw new Error(m(WIDGET_COPY.denied));
  };

  /** A change the user asked for. Throws a message for the user. */
  const edit = async (
    ref: ScopedThreadRef,
    id: ThreadWidget["id"],
    wanted: ThreadWidgetChange,
    m: M,
    fallback: string = WIDGET_COPY.notDone,
  ) => {
    requireOperate(ref.environmentId, m);
    const result = await runAtomCommand(
      registry,
      client.mcpApps.changeWidget,
      { environmentId: ref.environmentId, input: { id, change: wanted } },
      { reportFailure: false },
    );
    requireSuccess(result, fallback, m);
  };
  /** Pins an MCP server's app to a thread. Throws a message for the user. */
  const pinApp = async (
    input: { readonly environmentId: EnvironmentId; readonly input: ThreadWidgetPinInput },
    m: M,
  ) => {
    requireOperate(input.environmentId, m);
    const result = await runAtomCommand(registry, client.mcpApps.pinWidget, input, {
      reportFailure: false,
    });
    requireSuccess(result, WIDGET_COPY.notDone, m);
  };

  /** Sends to the widget's thread. Throws a message for the user. */
  const send = async (threadRef: ScopedThreadRef, pin: WidgetPin, text: string, m: M) => {
    const { environmentId } = threadRef;
    const target = widgetThreadRef(threadRef, pin);
    // The shell leaves out older settled threads, which can still be sent to.
    let shell: Pick<EnvironmentThreadShell, "runtimeMode"> | null | undefined = registry.get(
      client.threadShellAtom(target),
    );
    if (shell === null) {
      const family = await readFamily(target);
      if (family === null) throw new Error(m(WIDGET_COPY.notSent));
      shell = family.threads.find((row) => row.id === target.threadId);
    }
    if (shell === undefined) throw new Error(m(WIDGET_COPY.threadGone));
    requireOperate(environmentId, m);
    const sharesName = readPins(threadRef).some(
      ({ id, name }) => id !== pin.id && name === pin.name,
    );
    const result = await runAtomCommand(
      registry,
      client.threads.startTurn,
      {
        environmentId,
        input: {
          creationSource,
          threadId: target.threadId,
          message: {
            messageId: MessageId.make(client.newId()),
            role: "user",
            text: `${text}\n\n${WIDGET_COPY.sentFrom(pin.name, sharesName ? pin.id : undefined)}`,
            attachments: [],
          },
          runtimeMode: shell.runtimeMode,
          interactionMode: "default",
          dispatchMode: "queue",
        },
      },
      { reportFailure: false },
    );
    requireSuccess(result, WIDGET_COPY.notSent, m);
  };

  /**
   * Sends what is typed in the widget's message box, with what is selected in its app. Text that
   * could not be sent goes back in the box. Throws a message for the user.
   */
  const sendDraft = async (threadRef: ScopedThreadRef, pin: WidgetPin, m: M) => {
    const key = widgetKey(threadRef, pin.id);
    const { draft = "", context } = registry.get(widgetLiveAtom)[key] ?? {};
    const text = draft.trim();
    if (text === "") return;
    setWidgetLive(registry, key, "draft", undefined);
    try {
      await send(threadRef, pin, context ? `${text}\n\n${context.text}` : text, m);
    } catch (error) {
      const typedMeanwhile = registry.get(widgetLiveAtom)[key]?.draft;
      setWidgetLive(
        registry,
        key,
        "draft",
        typedMeanwhile ? `${text}\n\n${typedMeanwhile}` : draft,
      );
      throw error;
    }
  };

  /**
   * By widget: a thread made here that could not be linked, and the one picked at the time. The
   * next try links it instead of making another, unless the user has picked a different one since.
   */
  const unlinked = new Map<
    string,
    { readonly threadId: ThreadId; readonly insteadOf: ThreadId | undefined }
  >();
  /** By widget: the latest choice of a thread, which one still being made must not replace. */
  const choices = new Map<string, symbol>();
  const choose = (key: string) => {
    const choice = Symbol();
    choices.set(key, choice);
    return choice;
  };
  /** By widget: the thread being made, as its picker can be closed and opened again meanwhile. */
  const making = new Map<string, { readonly choice: symbol; readonly done: Promise<void> }>();
  /** Starts a thread for the widget and links it. Throws a message for the user. */
  const linkNew = (threadRef: ScopedThreadRef, pin: WidgetPin, m: M): Promise<void> => {
    const key = widgetKey(threadRef, pin.id);
    const current = making.get(key);
    if (current !== undefined && choices.get(key) === current.choice) return current.done;
    const choice = choose(key);
    const done = makeThread(threadRef, pin, m, choice).finally(() => {
      if (making.get(key)?.choice === choice) making.delete(key);
    });
    making.set(key, { choice, done });
    return done;
  };
  const makeThread = async (threadRef: ScopedThreadRef, pin: WidgetPin, m: M, choice: symbol) => {
    const { environmentId } = threadRef;
    const owner = registry.get(client.threadShellAtom(threadRef));
    if (owner === null) throw new Error(m(WIDGET_COPY.ownerNotLoaded));
    requireOperate(environmentId, m);
    const key = widgetKey(threadRef, pin.id);
    const earlier = unlinked.get(key);
    const retry = earlier?.insteadOf === pin.linkedThreadId ? earlier : undefined;
    const threadId = retry?.threadId ?? ThreadId.make(client.newId());
    if (retry === undefined) {
      const created = await runAtomCommand(
        registry,
        client.threads.create,
        {
          environmentId,
          input: {
            creationSource,
            threadId,
            projectId: owner.projectId,
            title: m(WIDGET_COPY.agentThread(pin.name)),
            modelSelection: owner.modelSelection,
            runtimeMode: owner.runtimeMode,
            interactionMode: "default",
            branch: owner.branch,
            worktreePath: owner.worktreePath,
          },
        },
        { reportFailure: false },
      );
      requireSuccess(created, WIDGET_COPY.threadNotCreated, m);
    }
    unlinked.set(key, { threadId, insteadOf: pin.linkedThreadId });
    await client.waitForThreadShell(scopeThreadRef(environmentId, threadId));
    if (choices.get(key) !== choice) return;
    await edit(
      threadRef,
      pin.id,
      { type: "set", linkedThreadId: threadId },
      m,
      WIDGET_COPY.threadNotLinked,
    );
    unlinked.delete(key);
  };

  /** Sends the widget's messages to another thread. Throws a message for the user. */
  const link = async (threadRef: ScopedThreadRef, pin: WidgetPin, threadId: ThreadId, m: M) => {
    choose(widgetKey(threadRef, pin.id));
    await edit(
      threadRef,
      pin.id,
      { type: "set", linkedThreadId: threadId === threadRef.threadId ? null : threadId },
      m,
      WIDGET_COPY.threadNotLinked,
    );
  };

  /**
   * For a phone, where `show` brings up the widget's own screen: its app loads again there and then
   * gets what it was opened for. An app already on screen gets that at once.
   */
  const screenOpener = (
    show: (params: ScopedThreadRef & { readonly widgetId: string }) => void,
  ) => {
    const open = (ref: ScopedThreadRef, widgetId: string) => {
      markRead(ref, widgetId);
      show({ environmentId: ref.environmentId, threadId: ref.threadId, widgetId });
    };
    return {
      open,
      openNotification: (
        ref: ScopedThreadRef,
        widgetId: string,
        { id, data }: ThreadWidgetNotification,
      ) => {
        // The widget may be gone by the time the user opens its news.
        if (isUnpinned(ref, widgetId)) return;
        const opened = { id, ...(data === undefined ? {} : { data }) };
        if (!emitToWidget(widgetKey(ref, widgetId), "notification", opened, true)) {
          open(ref, widgetId);
        }
      },
      runCommand: (ref: ScopedThreadRef, widgetId: string, command: T3Command) => {
        const opens = command.open !== false;
        const sent = emitToWidget(widgetKey(ref, widgetId), "command", { id: command.id }, opens);
        if (opens && !sent) open(ref, widgetId);
      },
    };
  };

  return {
    screenOpener,
    widgetsAtom,
    readPins,
    readPin,
    isUnpinned,
    change,
    edit,
    pinApp,
    markRead,
    showsThread,
    send,
    sendDraft,
    linkNew,
    link,
  };
}
