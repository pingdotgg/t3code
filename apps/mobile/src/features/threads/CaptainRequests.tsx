import { useAtomValue } from "@effect/atom-react";
import {
  captainRequestRow,
  captainRequestText,
  isCaptainsOwn,
  pickCaptainRequest,
  type CaptainRequest,
} from "@t3tools/client-runtime/state/captain";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View, type ColorValue } from "react-native";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  type DerivedValue,
} from "react-native-reanimated";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentScopeDenied } from "../../state/session";
import {
  captainRequestsAtom,
  shownCaptainRequestAtom,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadRequests } from "../../state/use-selected-thread-requests";
import { ChildApproval } from "./ChildThreadApprovals";
import { LinkRequestCard } from "./LinkRequestCard";
import { PendingUserInputBody, QuestionText } from "./PendingUserInputCard";
import { useQueuedRequestResponse } from "./QueuedRequestResponse";
import { SecretRequestCard } from "./SecretRequestCard";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

type InputFocusChange = (focused: boolean) => void;

function QuestionBody(props: {
  readonly request: Extract<CaptainRequest, { readonly kind: "question" }>;
  readonly maxHeight: DerivedValue<number>;
  readonly staleNote: string;
  readonly onInputFocusChange: InputFocusChange;
}) {
  const { thread, question } = props.request;
  const requests = useThreadRequests(thread, { approvals: [], userInputs: [question] });
  return (
    <View className="shrink gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <PendingUserInputBody
        environmentId={thread.environmentId}
        threadId={thread.id}
        workspaceRoot={thread.worktreePath}
        pendingUserInput={question}
        maxHeight={props.maxHeight}
        showHeaders={false}
        staleNote={props.staleNote}
        onInputFocusChange={props.onInputFocusChange}
        drafts={requests.activePendingUserInputDrafts}
        answers={requests.activePendingUserInputAnswers}
        respondingUserInputId={requests.respondingUserInputId}
        onSelectOption={requests.onSelectUserInputOption}
        onChangeCustomAnswer={requests.onChangeUserInputCustomAnswer}
        onSubmit={requests.onSubmitUserInput}
      />
    </View>
  );
}

function RequestBody(props: {
  readonly request: CaptainRequest;
  readonly maxHeight: DerivedValue<number>;
  readonly iconColor: ColorValue;
  readonly onInputFocusChange: InputFocusChange;
}) {
  const gt = useGT();
  const m = useMessages();
  const { iconColor } = props;
  const staleNote = gt`Its session ended before you answered. Ask the captain to pick it up again.`;
  const { request } = props;
  const { environmentId, id: threadId } = request.thread;
  if (request.kind === "question") {
    return (
      <QuestionBody
        request={request}
        maxHeight={props.maxHeight}
        staleNote={staleNote}
        onInputFocusChange={props.onInputFocusChange}
      />
    );
  }
  return (
    <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled style={{ flexShrink: 1 }}>
      {request.kind === "approval" ? (
        <ChildApproval
          entry={{ thread: { environmentId, threadId }, approval: request.approval }}
          staleNote={staleNote}
        />
      ) : request.kind === "secret" ? (
        <SecretRequestCard
          environmentId={environmentId}
          projectedItem={captainRequestRow(request)}
          iconColor={iconColor}
        />
      ) : request.kind === "link" ? (
        <LinkRequestCard
          environmentId={environmentId}
          projectedItem={captainRequestRow(request)}
          iconColor={iconColor}
        />
      ) : (
        <View className="rounded-[20px] border border-border bg-card-alt p-4">
          <QuestionText
            markdown={captainRequestText(request, m)}
            environmentId={environmentId}
            threadId={threadId}
            workspaceRoot={request.thread.worktreePath}
            setDirection={undefined}
            preserveSoftBreaks
          />
        </View>
      )}
    </ScrollView>
  );
}

function HeaderButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled === true, expanded: props.expanded }}
      disabled={props.disabled}
      hitSlop={4}
      onPress={props.onPress}
      className="size-9 items-center justify-center active:opacity-60"
    >
      <SymbolView
        name={props.icon}
        size={14}
        tintColorClassName={props.disabled ? "accent-icon-subtle" : "accent-icon"}
        type="monochrome"
      />
    </Pressable>
  );
}

function DismissQuestion({
  request,
}: {
  readonly request: Extract<CaptainRequest, { readonly kind: "question" }>;
}) {
  const gt = useGT();
  const { environmentId, id: threadId } = request.thread;
  const operateDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const queued = useQueuedRequestResponse(environmentId, request.question.requestId);
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, "thread user input dismissal");
  const [dismissing, setDismissing] = useState(false);
  return (
    <HeaderButton
      icon="xmark"
      label={gt`Dismiss without answering`}
      disabled={dismissing || operateDenied || queued !== null}
      onPress={() => {
        setDismissing(true);
        void dismiss({
          environmentId,
          input: { threadId, requestId: request.question.requestId },
        }).then(() => setDismissing(false));
      }}
    />
  );
}

/**
 * Everything a captain's threads need from the user, one at a time above its composer, so nobody
 * has to open a thread to unblock it.
 */
export function CaptainRequests(props: {
  readonly threadRef: ScopedThreadRef;
  readonly maxHeight: DerivedValue<number>;
  readonly iconColor: ColorValue;
  readonly onInputFocusChange: InputFocusChange;
}) {
  const gt = useGT();
  const openThread = useOpenLinkedThread();
  const { maxHeight } = props;
  const requests = useAtomValue(captainRequestsAtom(props.threadRef));
  // The composer keeps its place below the card, and part of the chat stays readable above it.
  const cardMaxHeight = useDerivedValue(() => Math.max(160, maxHeight.value - 140));
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: cardMaxHeight.value }));
  const { index, request, folded } = useAtomValue(shownCaptainRequestAtom(props.threadRef));
  if (request === undefined) return null;
  const { environmentId, id } = request.thread;
  const own = isCaptainsOwn(request, props.threadRef);
  const title = own ? gt`Captain` : request.thread.title;
  const pick = (next: number, fold = false) =>
    pickCaptainRequest(appAtomRegistry, props.threadRef, requests[next]!.key, fold);
  return (
    <View className="mx-3.5 mt-1 mb-2">
      <View className="min-h-9 flex-row items-center">
        <Pressable
          accessibilityRole={own ? "header" : "button"}
          accessibilityLabel={gt`${{ title }} needs you`}
          accessibilityHint={own ? undefined : gt`Opens this agent's thread`}
          disabled={own}
          className="min-w-0 flex-1 flex-row items-center gap-1.5 active:opacity-60"
          onPress={() => openThread({ environmentId: String(environmentId), threadId: String(id) })}
        >
          <SymbolView
            name="questionmark.circle.fill"
            size={15}
            tintColorClassName="accent-warning-foreground"
            type="monochrome"
          />
          <Text numberOfLines={1} className="min-w-0 shrink font-t3-bold text-sm text-foreground">
            {title}
          </Text>
        </Pressable>
        {requests.length > 1 ? (
          <>
            <HeaderButton
              icon="chevron.left"
              label={gt`Previous request`}
              disabled={index === 0}
              onPress={() => pick(index - 1)}
            />
            <Text className="font-sans text-sm tabular-nums text-foreground-muted">
              {gt({
                context: "position in a list, such as 1 of 3",
              })`${{ position: String(index + 1) }} of ${{ count: String(requests.length) }}`}
            </Text>
            <HeaderButton
              icon="chevron.right"
              label={gt`Next request`}
              disabled={index === requests.length - 1}
              onPress={() => pick(index + 1)}
            />
          </>
        ) : null}
        <HeaderButton
          icon={folded ? "chevron.up" : "chevron.down"}
          label={folded ? gt`Show the request` : gt`Hide the request`}
          expanded={!folded}
          onPress={() => pick(index, !folded)}
        />
        {request.kind === "question" && request.question.dismissible ? (
          <DismissQuestion key={request.key} request={request} />
        ) : null}
      </View>
      {folded ? null : (
        <Animated.View style={heightStyle} className="overflow-hidden">
          <RequestBody
            key={request.key}
            request={request}
            maxHeight={cardMaxHeight}
            iconColor={props.iconColor}
            onInputFocusChange={props.onInputFocusChange}
          />
        </Animated.View>
      )}
    </View>
  );
}
