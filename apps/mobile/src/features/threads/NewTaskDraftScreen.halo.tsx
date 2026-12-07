// Halo's new-task draft: no hero, the environment in the header title, checkout mode in the header
// menu, and compact project/branch chips above the composer. NewTaskDraftScreen.tsx keeps only thin
// hook-ups so the daily upstream sync merges cleanly.
import { T, useGT, Var } from "gt-react-native";
import type { ReactNode, RefObject } from "react";
import { View } from "react-native";
import { KeyboardController, KeyboardStickyView } from "react-native-keyboard-controller";

import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import {
  ComposerSurface,
  EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT,
  useComposerBottomInset,
} from "../../components/ComposerSurface";
import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import type { MessageResolver } from "../../i18n/messages";
import { SYSTEM_FONT_FAMILY } from "../../lib/fontFamilies";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { DraftKeyboardDismissSurface } from "./DraftKeyboardDismissSurface";
import { buildDraftCheckoutMenuItems } from "./draftCheckoutMenu";
import type { useNewTaskFlow } from "./new-task-flow-provider";
import { ThreadHeaderTitle } from "./ThreadHeaderTitle";
import { ThreadScreenFallback } from "./ThreadScreenHost";

type NewTaskFlow = ReturnType<typeof useNewTaskFlow>;

export function newTaskDraftChrome(
  input: {
    readonly flow: NewTaskFlow;
    readonly locked: boolean;
    readonly projectLabel: string;
  },
  gt: ReturnType<typeof useGT>,
  m: MessageResolver,
) {
  const { flow } = input;
  return {
    placeholder: flow.isScratchDraft
      ? gt`Ask anything`
      : gt`What should we build in ${{ project: input.projectLabel }}?`,
    checkoutMenuItems: buildDraftCheckoutMenuItems(
      {
        canChooseWorkspace: flow.canChooseWorkspace,
        workspaceMode: flow.workspaceMode,
        worktreePath: flow.selectedWorktreePath,
        disabled: input.locked || !(flow.isGitRepo || flow.tracksGitRepositories),
        onSelectWorkspaceMode: flow.setWorkspaceMode,
      },
      m,
    ),
  };
}

/** The share notice and context chips above the draft composer. */
export function NewTaskDraftContext(props: {
  readonly flow: NewTaskFlow;
  readonly viewportHeight: number;
  readonly shareUnavailable: boolean;
  readonly locked: boolean;
  readonly projectLabel: string;
  readonly branchLabel: string;
  readonly showBranchLoading: boolean;
  readonly startsNewWorktree: boolean;
  readonly offersRepositoryChoice: boolean;
  readonly onChooseProject: () => void;
  readonly onOpenContextPicker: (routeName: "NewTaskBranch" | "NewTaskRepositories") => void;
}) {
  const gt = useGT();
  const { flow, startsNewWorktree } = props;
  // Keep only project and branch (plus multi-repo selection) inline; environment lives in the header title and checkout mode in the header menu.
  const contextChips = (
    <>
      <ComposerInlineControl
        size="compact"
        accessibilityHint={gt`Opens the project picker`}
        accessibilityLabel={gt`Project: ${{ project: props.projectLabel }}`}
        chevronDirection="right"
        disabled={props.locked}
        icon="folder"
        label={props.projectLabel}
        maxWidth={170}
        onPress={props.onChooseProject}
      />
      {flow.canChooseWorkspace ? (
        <>
          {props.offersRepositoryChoice ? (
            <ComposerInlineControl
              size="compact"
              accessibilityHint={gt`Chooses the repositories the new worktree holds`}
              accessibilityLabel={gt`Repositories in the new worktree: ${{ selection: flow.worktreeRepositorySelection.label }}`}
              chevronDirection="right"
              disabled={props.locked}
              icon="folder.badge.plus"
              label={flow.worktreeRepositorySelection.label}
              maxWidth={190}
              onPress={() => {
                flow.refreshWorktreeRepositoryChoices();
                props.onOpenContextPicker("NewTaskRepositories");
              }}
              {...(flow.worktreeRepositorySelection.needsChoice
                ? { tone: "warning" as const }
                : {})}
            />
          ) : null}
          {startsNewWorktree && !flow.isGitRepo ? (
            <Text className="px-1 text-[13px] text-foreground-muted" numberOfLines={1}>
              <T>Each repository starts from its own default branch</T>
            </Text>
          ) : (
            <ComposerInlineControl
              size="compact"
              accessibilityLabel={
                startsNewWorktree
                  ? gt`Base branch: ${{ branch: props.branchLabel }}`
                  : gt`Branch: ${{ branch: props.branchLabel }}`
              }
              chevronDirection="right"
              disabled={props.locked || !flow.isGitRepo}
              icon="arrow.triangle.branch"
              label={props.showBranchLoading ? gt`Loading branches…` : props.branchLabel}
              maxWidth={190}
              onPress={() => props.onOpenContextPicker("NewTaskBranch")}
            />
          )}
        </>
      ) : null}
    </>
  );
  return (
    <>
      {props.shareUnavailable ? (
        <Text textRole="footnote" className="px-2 pb-1 text-foreground-muted">
          <T>
            The shared content is no longer in the inbox. You can continue editing this task draft.
          </T>
        </Text>
      ) : null}
      {props.viewportHeight < EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT ? (
        <View className="h-11">
          <NativeScrollView
            horizontal
            contentInsetAdjustmentBehavior="never"
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ alignItems: "center", gap: 6, paddingHorizontal: 4 }}
          >
            {contextChips}
          </NativeScrollView>
        </View>
      ) : (
        <View className="flex-row flex-wrap items-center gap-x-1.5 gap-y-2 px-1">
          {contextChips}
        </View>
      )}
    </>
  );
}

/** The draft screen while the chosen environment has no model to start with. */
export function NewTaskNoModelScreen(props: {
  readonly flow: NewTaskFlow;
  readonly editorRef: RefObject<ComposerEditorHandle | null>;
  readonly placeholder: string;
  readonly environmentLabel: string;
  readonly environmentConnected: boolean;
  readonly hasEnvironmentServerConfig: boolean;
  readonly locked: boolean;
  readonly onChooseEnvironment: (() => void) | undefined;
  readonly checkoutMenuItems: ReturnType<typeof buildDraftCheckoutMenuItems>;
  readonly onBack: () => void;
  readonly draftControls: ReactNode;
}) {
  const gt = useGT();
  const composerBottomInset = useComposerBottomInset();
  const { flow, editorRef } = props;
  return (
    <ThreadScreenFallback
      header={
        <AppBar
          title={gt`New thread`}
          titleContent={
            <ThreadHeaderTitle
              title={gt`New thread`}
              environmentLabel={props.environmentLabel}
              isConnected={props.environmentConnected}
              onPress={props.onChooseEnvironment}
              accessibilityHint={!props.locked ? gt`Choose environment` : undefined}
            />
          }
          compactTitle
          optionsVersion={[props.environmentLabel, props.environmentConnected, !props.locked]}
          menus={
            props.checkoutMenuItems.length > 0
              ? [
                  {
                    title: gt`More actions`,
                    icon: "ellipsis",
                    separateBackground: true,
                    items: props.checkoutMenuItems,
                  },
                ]
              : undefined
          }
          onBack={props.onBack}
          hideBottomBorder
        />
      }
    >
      <View className="flex-1">
        <DraftKeyboardDismissSurface
          onDismissKeyboard={() => {
            editorRef.current?.blur();
            void KeyboardController.dismiss({ animated: true });
          }}
        />
        <KeyboardStickyView
          pointerEvents="box-none"
          style={{ position: "absolute", bottom: 0, left: 0, right: 0, top: 0 }}
          offset={{ closed: 0, opened: composerBottomInset }}
        >
          <View
            pointerEvents="box-none"
            className="flex-1 justify-end px-3"
            style={{ paddingBottom: composerBottomInset + 6 }}
          >
            {props.draftControls}
            <Text accessibilityLiveRegion="polite" className="px-2 pb-3 text-foreground-muted">
              {props.environmentConnected && props.hasEnvironmentServerConfig ? (
                <T>
                  Your draft is saved on this device. <Var>{props.environmentLabel}</Var> has no
                  model available. Install or sign in to a provider there to choose one.
                </T>
              ) : (
                <T>
                  Your draft is saved on this device. Connect to an environment to choose its first
                  model.
                </T>
              )}
            </Text>
            <ComposerSurface animateLayout={false} style={{ borderRadius: 24, padding: 14 }}>
              <ComposerEditor
                ref={editorRef}
                draftKey={flow.draftKey}
                value={flow.prompt}
                onChangeText={flow.setPrompt}
                placeholder={props.placeholder}
                multiline
                textStyle={{ fontFamily: SYSTEM_FONT_FAMILY }}
                style={{ minHeight: 44 }}
              />
            </ComposerSurface>
          </View>
        </KeyboardStickyView>
      </View>
    </ThreadScreenFallback>
  );
}
