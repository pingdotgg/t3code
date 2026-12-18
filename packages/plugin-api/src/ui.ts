import type { PullRequestCodeViewPlugin } from "@t3tools/pr-review-plugin-api";
export type {
  PullRequestCodePathOptions,
  PullRequestCodePosition,
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestRevisionFile,
  PullRequestFeatureContext,
  PullRequestRead,
} from "@t3tools/pr-review-plugin-api";
import {
  Component,
  Fragment,
  Suspense,
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";

import type {
  ComposerUiRegistry,
  ComposerUiRegistrySnapshot,
  RegisteredUiComponent,
} from "./uiRegistry.ts";

export interface ComposerSnapshot {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
  readonly draftKey: string;
  readonly revision: number;
  readonly text: string;
  readonly attachmentCount: number;
  readonly canEdit: boolean;
  readonly canSubmit: boolean;
  readonly disabledReason: string | null;
  readonly isRunning: boolean;
}

export interface ComposerActions {
  readonly appendText: (text: string) => boolean | void;
  readonly replaceText: (text: string) => boolean | void;
  readonly requestSubmit: () => boolean | void;
}

export interface ComposerController {
  readonly getSnapshot: () => ComposerSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly actions: ComposerActions;
}

export interface ComposerIntent {
  readonly snapshot: ComposerSnapshot;
  readonly submissionTarget: "provider-turn" | "pending-user-input";
  readonly dispatchMode?: "auto" | "queue" | "steer" | "restart";
}

export type ComposerValidationResult =
  | { readonly decision: "allow" }
  | { readonly decision: "reject"; readonly message: string; readonly contributionId?: string };

export interface ComposerActionButtonProps {
  readonly children?: ReactNode;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly "aria-label"?: string;
  readonly "data-testid"?: string;
}

export interface ComposerSurfaceProps {
  readonly Original: ComponentType;
  readonly parts: typeof ComposerParts;
}

export type UiContribution =
  | PullRequestCodeViewPlugin["contributions"][number]
  | {
      readonly localId: string;
      readonly kind: "toolbar" | "decorator" | "replacement";
      /** Export a function or class; wrap memo, lazy, or forwardRef exports in a function. */
      readonly Component: ComponentType<ComposerSurfaceProps>;
    }
  | {
      readonly localId: string;
      readonly kind: "composer.intent.validate";
      readonly validate: (intent: ComposerIntent) => ComposerValidationResult;
    };

export interface UiPlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
  readonly target: "web";
  readonly contributions: ReadonlyArray<UiContribution>;
  readonly activate?: (onCleanup: (cleanup: () => void) => void) => void;
}

export function createComposerController(
  initialSnapshot: ComposerSnapshot,
  actions: ComposerActions,
) {
  let snapshot = Object.freeze({ ...initialSnapshot });
  let active = true;
  const listeners = new Set<() => void>();
  const controller: ComposerController = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    actions: Object.freeze({
      appendText: (text: string) => active && actions.appendText(text),
      replaceText: (text: string) => active && actions.replaceText(text),
      requestSubmit: () => active && actions.requestSubmit(),
    }),
  });
  return Object.freeze({
    controller,
    publish: (next: ComposerSnapshot) => {
      if (next.environmentId !== snapshot.environmentId || next.draftKey !== snapshot.draftKey) {
        throw new Error("A composer controller cannot change its draft or environment.");
      }
      if (
        Object.keys(snapshot).every(
          (key) => snapshot[key as keyof ComposerSnapshot] === next[key as keyof ComposerSnapshot],
        )
      )
        return;
      snapshot = Object.freeze({ ...next });
      for (const listener of listeners) listener();
    },
    resume: () => {
      active = true;
    },
    dispose: () => {
      active = false;
      listeners.clear();
    },
  });
}

const ComposerControllerContext = createContext<ComposerController | null>(null);

function ComposerControllerProvider(props: {
  readonly controller: ComposerController;
  readonly children?: ReactNode;
}) {
  return createElement(ComposerControllerContext, { value: props.controller }, props.children);
}

export function useComposerController() {
  const controller = useContext(ComposerControllerContext);
  if (controller === null)
    throw new Error("The composer controller is unavailable outside its host surface.");
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  return { controller, snapshot, actions: controller.actions };
}

interface ComposerFrame {
  readonly registry: ComposerUiRegistry;
  readonly snapshot: ComposerUiRegistrySnapshot;
  readonly steps: ReadonlyArray<RegisteredUiComponent>;
  readonly index: number;
  readonly controls: ReactNode;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly onError: ((error: unknown, contributionId: string) => void) | undefined;
}

const ComposerFrameContext = createContext<ComposerFrame | null>(null);

function useComposerFrame() {
  const frame = useContext(ComposerFrameContext);
  if (frame === null) throw new Error("Composer parts require a host composition frame.");
  return frame;
}

function ComposerHostControls() {
  return useComposerFrame().controls;
}

function ComposerActionButton(props: ComposerActionButtonProps) {
  return createElement(useComposerFrame().ActionButton, props);
}

function EmptyOriginal() {
  return null;
}

function ComposerToolbar() {
  const frame = useComposerFrame();
  return createElement(
    Fragment,
    null,
    ...frame.snapshot.toolbar.map((entry) =>
      createElement(
        ComposerContributionBoundary,
        {
          key: entry.id,
          entry,
          frame,
          fallback: null,
        },
        createElement(entry.Component, { Original: EmptyOriginal, parts: ComposerParts }),
      ),
    ),
  );
}

export const ComposerParts = Object.freeze({
  Controls: ComposerHostControls,
  Toolbar: ComposerToolbar,
  ActionButton: ComposerActionButton,
});

function ComposerOriginal() {
  const frame = useComposerFrame();
  return createElement(ComposerStep, {
    frame: Object.freeze({ ...frame, index: frame.index + 1 }),
  });
}

interface ContributionBoundaryProps {
  readonly entry: RegisteredUiComponent;
  readonly frame: ComposerFrame;
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

class ComposerContributionBoundary extends Component<
  ContributionBoundaryProps,
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.frame.registry.reportRenderFailure(this.props.entry.id, error);
    this.props.frame.onError?.(error, this.props.entry.id);
  }
  override render() {
    return this.state.failed
      ? this.props.fallback
      : createElement(Suspense, { fallback: this.props.fallback }, this.props.children);
  }
}

function ComposerStep({ frame }: { readonly frame: ComposerFrame }): ReactNode {
  const entry = frame.steps[frame.index];
  const contents = entry
    ? createElement(
        ComposerContributionBoundary,
        {
          key: entry.id,
          entry,
          frame,
          fallback: createElement(ComposerOriginal),
        },
        createElement(entry.Component, { Original: ComposerOriginal, parts: ComposerParts }),
      )
    : createElement(
        Fragment,
        null,
        createElement(ComposerParts.Controls),
        createElement(ComposerParts.Toolbar),
      );
  return createElement(ComposerFrameContext, { value: frame }, contents);
}

export function ComposerExtensionSurface(props: {
  readonly registry: ComposerUiRegistry;
  readonly controller: ComposerController;
  readonly children?: ReactNode;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly onError?: (error: unknown, contributionId: string) => void;
}) {
  const snapshot = useSyncExternalStore(
    props.registry.subscribe,
    props.registry.getSnapshot,
    props.registry.getSnapshot,
  );
  const steps = Object.freeze(
    snapshot.replacement
      ? [...snapshot.decorators, snapshot.replacement]
      : [...snapshot.decorators],
  );
  if (steps.length === 0 && snapshot.toolbar.length === 0) return props.children;
  const frame: ComposerFrame = Object.freeze({
    registry: props.registry,
    snapshot,
    steps,
    index: 0,
    controls: props.children,
    ActionButton: props.ActionButton,
    onError: props.onError,
  });
  return createElement(
    ComposerControllerProvider,
    { controller: props.controller },
    createElement(ComposerStep, { frame }),
  );
}
