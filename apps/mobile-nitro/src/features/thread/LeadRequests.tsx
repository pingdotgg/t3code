import { useAtomValue } from "@effect/atom-react";
import {
  leadRequestRow,
  leadRequestText,
  isLeadsOwn,
  pickLeadRequest,
  type LeadRequest,
} from "@t3tools/client-runtime/state/lead";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { dismissUserInput, respondingRequestsAtom } from "../../state/threadRequests.ts";
import { leadRequestsAtom, shownLeadRequestAtom } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SecretRequestCard } from "./AgentRequestCards.tsx";
import { LinkRequestCard } from "./LinkRequestCard.tsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { Card, PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";

const NOOP_SELECT = () => {};

function RequestBody({ request }: { readonly request: LeadRequest }) {
  const m = useMessages();
  const { environmentId, id: threadId } = request.thread;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const threadRef = { environmentId, threadId };
  const staleNote = m(
    msg("Its session ended before you answered. Ask the lead to pick it up again."),
  );
  switch (request.kind) {
    case "question":
      return (
        <PendingUserInputCard
          threadRef={threadRef}
          request={request.question}
          canOperate={canOperate}
          onStop={null}
          composerShowsStop
          embedded
          staleNote={staleNote}
        />
      );
    case "approval":
      return (
        <PendingApprovalCard
          threadRef={threadRef}
          approval={request.approval}
          canOperate={canOperate}
          staleNote={staleNote}
        />
      );
    case "secret":
      return (
        <SecretRequestCard environmentId={environmentId} projectedItem={leadRequestRow(request)} />
      );
    case "link":
      return (
        <LinkRequestCard environmentId={environmentId} projectedItem={leadRequestRow(request)} />
      );
    case "action":
      return (
        <Card>
          <MessageMarkdown threadRef={threadRef} text={leadRequestText(request, m)} />
        </Card>
      );
  }
}

function HeaderButton(props: {
  readonly icon: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}>
      <Icon name={props.icon} size={14} color={props.disabled ? theme.iconSubtle : theme.icon} />
      {props.disabled ? null : (
        <MenuOverlay
          items={[]}
          onSelect={NOOP_SELECT}
          accessibilityTitle={props.label}
          onPress={props.onPress}
        />
      )}
    </View>
  );
}

/** apps/mobile's LeadRequests: what a lead's threads need from the user, one at a time. */
export function LeadRequests(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenThread: (threadRef: ScopedThreadRef, title: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const requests = useAtomValue(leadRequestsAtom(props.threadRef));
  const inFlight = useAtomValue(respondingRequestsAtom);
  const { index, request, folded } = useAtomValue(shownLeadRequestAtom(props.threadRef));
  if (request === undefined) return null;
  const { environmentId, id: threadId } = request.thread;
  const own = isLeadsOwn(request, props.threadRef);
  const title = own ? m(msg("Lead")) : request.thread.title;
  const responding = request.kind === "question" && inFlight[request.question.requestId] === true;
  const pick = (next: number, fold = false) =>
    pickLeadRequest(appAtomRegistry, props.threadRef, requests[next]!.key, fold);
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", minHeight: 36, paddingLeft: 4 }}>
        <Pressable
          disabled={own}
          onPress={() => props.onOpenThread({ environmentId, threadId }, title)}
          layout={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Icon name="questionmark.circle.fill" size={15} color={theme.warningForeground} />
          <Text
            fontSize={13}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1, minWidth: 0 }}
          >
            {title}
          </Text>
        </Pressable>
        {requests.length > 1 ? (
          <>
            <HeaderButton
              icon="chevron.left"
              label={m(msg("Previous request"))}
              disabled={index === 0}
              onPress={() => pick(index - 1)}
            />
            <Text fontSize={13} color={theme.muted}>
              {m(
                msg({
                  context: "position in a list, such as 1 of 3",
                })`${{ position: String(index + 1) }} of ${{ count: String(requests.length) }}`,
              )}
            </Text>
            <HeaderButton
              icon="chevron.right"
              label={m(msg("Next request"))}
              disabled={index === requests.length - 1}
              onPress={() => pick(index + 1)}
            />
          </>
        ) : null}
        <HeaderButton
          icon={folded ? "chevron.up" : "chevron.down"}
          label={folded ? m(msg("Show the request")) : m(msg("Hide the request"))}
          onPress={() => pick(index, !folded)}
        />
        {request.kind === "question" && request.question.dismissible ? (
          <HeaderButton
            icon="xmark"
            label={m(msg("Dismiss without answering"))}
            disabled={responding}
            onPress={() => void dismissUserInput({ environmentId, threadId }, request.question)}
          />
        ) : null}
      </View>
      {folded ? null : <RequestBody key={request.key} request={request} />}
    </View>
  );
}
