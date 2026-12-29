import { StackActions, useNavigation } from "@react-navigation/native";
import { msg, useMessages } from "gt-react-native";
import { Platform } from "react-native";
import { resolveThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
  type ReactNode,
} from "react";

import { copyThreadReference } from "../../lib/copyThreadReference";

import {
  firstWorkspaceDetailOpen,
  workspaceHasColumns,
} from "../layout/workspace/workspace-selection-store";
import { T3KeyboardCommands } from "../../native/T3KeyboardCommands";
import { useQuietThreadShell } from "../../state/entities";
import type { GitActionProgress } from "../../state/use-vcs-action-state";
import { GitActionProgressOverlay } from "../threads/GitActionProgressOverlay";
import { CommandPalette } from "./CommandPalette";
import { NoProjectThreadCommands } from "./NoProjectThreadCommands";
import {
  dispatchHardwareKeyboardCommand,
  getRegisteredHardwareKeyboardCommands,
  parseActiveThreadPath,
  subscribeToHardwareKeyboardCommandRegistrations,
  type HardwareKeyboardCommand,
} from "./hardwareKeyboardCommands";
import { threadJumpHints } from "./threadKeyboardShortcuts";
import { selectWorkspaceDetail } from "../layout/workspace/workspace-detail-selection";

type Feedback = GitActionProgress & { readonly multiline?: boolean };

const EMPTY_FEEDBACK: Feedback = {
  phase: "idle",
  label: null,
  description: null,
};
const FEEDBACK_DISMISS_MS = 3_000;

const WorkspaceOverlayContext = createContext<ReactNode>(null);

/** Render inside the workspace so palette and shortcut actions share its navigation and pane state. */
export function HardwareKeyboardCommandOverlay() {
  return use(WorkspaceOverlayContext);
}

export function HardwareKeyboardCommandProvider({
  children,
  pathname,
}: PropsWithChildren<{ readonly pathname: string }>) {
  const navigation = useNavigation();
  const messages = useMessages();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const activeThreadRef = useMemo(() => parseActiveThreadPath(pathname), [pathname]);
  // Quiet, so a streaming thread does not rebuild the copy target, `onCommand` and the palette.
  const activeThread = useQuietThreadShell(activeThreadRef);
  const copyTarget = useMemo(
    () =>
      activeThreadRef === null
        ? null
        : resolveThreadReferenceCopyTarget(
            {
              threadRef: activeThreadRef,
              title: activeThread?.title ?? "",
              pullRequests: activeThread?.pullRequests,
              linkedPullRequestUrl:
                (activeThread?.linkedPullRequest ?? activeThread?.branchPullRequest)?.url ?? null,
            },
            messages,
          ),
    [activeThread, activeThreadRef, messages],
  );
  const [feedback, setFeedback] = useState<Feedback>(EMPTY_FEEDBACK);
  const copyRequestIdRef = useRef(0);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissFeedback = useCallback(() => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback(EMPTY_FEEDBACK);
  }, []);
  const showFeedback = useCallback((feedback: Feedback) => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    setFeedback(feedback);
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedback(EMPTY_FEEDBACK);
    }, FEEDBACK_DISMISS_MS);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the feedback timer on unmount
  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    },
    [],
  );
  const registeredCommands = useSyncExternalStore(
    subscribeToHardwareKeyboardCommandRegistrations,
    getRegisteredHardwareKeyboardCommands,
    getRegisteredHardwareKeyboardCommands,
  );
  const enabledCommands = useMemo(() => {
    const commands = new Set<HardwareKeyboardCommand>(registeredCommands);
    commands.add("newTask");
    commands.add("commandPalette");
    if (pathname !== "/" && !pathname.startsWith("/threads/")) {
      for (const command of commands) {
        if (command.startsWith("thread.jump.")) commands.delete(command);
      }
    }
    if (pathname !== "/" || navigation.canGoBack()) commands.add("back");
    if (activeThreadRef !== null) {
      commands.add("files");
      commands.add("agents");
      commands.add("terminal");
      commands.add("review");
      if (pathname.split("/")[4] !== "terminal") commands.add("copyThreadReference");
    }
    return [...commands];
  }, [activeThreadRef, pathname, registeredCommands, navigation]);

  const onCommand = useCallback(
    (command: HardwareKeyboardCommand) => {
      if (command === "threadJumpHold" || command === "threadJumpRelease") {
        threadJumpHints.setModifierHeld(command === "threadJumpHold");
        return;
      }
      if (command === "commandPalette") {
        setPaletteOpen(true);
        return;
      }
      if (dispatchHardwareKeyboardCommand(command)) return;

      if (command === "copyThreadReference") {
        if (copyTarget === null) return;
        const requestId = ++copyRequestIdRef.current;
        void copyThreadReference(copyTarget).then((didCopy) => {
          if (requestId !== copyRequestIdRef.current) return;
          showFeedback(
            didCopy
              ? {
                  phase: "success",
                  label: copyTarget.successTitle,
                  description: copyTarget.description,
                }
              : {
                  phase: "error",
                  label: copyTarget.failureTitle,
                  description: messages(msg("Try again.")),
                },
          );
        });
        return;
      }

      if (command === "newTask") {
        navigation.dispatch(selectWorkspaceDetail({ name: "Thread", params: { draft: {} } }));
        return;
      }
      if (command === "back") {
        // Beside a visible list, the first detail page has nothing to go back to.
        if (Platform.OS === "ios" && workspaceHasColumns() && firstWorkspaceDetailOpen(navigation))
          return;
        if (navigation.canGoBack()) {
          navigation.goBack();
        } else {
          navigation.dispatch(StackActions.replace("Home"));
        }
        return;
      }

      const thread = parseActiveThreadPath(pathname);
      if (!thread) return;
      if (command === "files" && !/\/files(?:\/|$)/.test(pathname)) {
        navigation.navigate("ThreadFiles", thread);
      }
      if (command === "agents") {
        navigation.navigate("ThreadAgents", thread);
      }
      if (command === "terminal" && !/\/terminal(?:\/|$)/.test(pathname)) {
        navigation.navigate("ThreadTerminal", thread);
      }
      if (command === "review" && !/\/review(?:\/|$)/.test(pathname)) {
        navigation.navigate("ThreadReview", thread);
      }
    },
    [messages, copyTarget, navigation, pathname, showFeedback],
  );

  const palette = useMemo(
    () =>
      paletteOpen ? (
        <CommandPalette pathname={pathname} onClose={closePalette} onCommand={onCommand} />
      ) : null,
    [closePalette, onCommand, paletteOpen, pathname],
  );

  const showNotice = useCallback(
    (label: string, description: string) =>
      showFeedback({ phase: "error", label, description, multiline: true }),
    [showFeedback],
  );
  const overlay = useMemo(
    () => (
      <>
        <NoProjectThreadCommands onNotice={showNotice} />
        {palette}
      </>
    ),
    [palette, showNotice],
  );

  return (
    <WorkspaceOverlayContext value={overlay}>
      <T3KeyboardCommands enabledCommands={enabledCommands} onCommand={onCommand}>
        {children}
      </T3KeyboardCommands>
      <GitActionProgressOverlay
        progress={feedback}
        singleLine={!feedback.multiline}
        onDismiss={dismissFeedback}
      />
    </WorkspaceOverlayContext>
  );
}
