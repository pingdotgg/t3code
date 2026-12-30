import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  isTandemBubbleWorking,
  tandemApprovalTitle,
  tandemBubbleLine,
  tandemBubblePopLabel,
  tandemBubbleThreadLabel,
  tandemBubbleThreadToKeep,
  tandemPendingApproval,
} from "@t3tools/client-runtime/tandem-board";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TandemBubble } from "@t3tools/contracts/tandemSession";
import { msg } from "gt-i18n";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { tandemBoard } from "../../state/tandemTasks.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption } from "../../ui/uikit.ts";
import { ActionRow, Note } from "./controls.tsx";

/** What one Mac's live session is working on, kept current while the page is open. */
export function TandemBoardSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { environmentId } = props;
  const m = useMessages();
  const canWrite = useAtomValue(tandemBoard.pop.permissionAtom(environmentId));
  const result = useAtomValue(tandemBoard.board({ environmentId, input: {} }));
  const board = AsyncResult.getOrElse(result, () => null);
  const bubbles = board?.bubbles ?? [];
  const act = async (bubble: TandemBubble) => {
    const { threadId } = bubble;
    const threadToKeep = tandemBubbleThreadToKeep(bubble);
    const choices = [
      ...(threadId === null
        ? []
        : [
            {
              title: m(tandemBubbleThreadLabel(bubble)),
              run: () => openAppLink({ kind: "thread", environmentId, threadId }),
            },
          ]),
      ...(canWrite && threadToKeep !== null
        ? [
            {
              title: m(msg("Keep as a thread")),
              run: () =>
                void runAtomCommand(appAtomRegistry, tandemBoard.promote, {
                  environmentId,
                  input: { threadId: threadToKeep },
                }),
            },
          ]
        : []),
      ...(canWrite
        ? [
            {
              title: m(tandemBubblePopLabel(bubble)),
              run: () =>
                void runAtomCommand(appAtomRegistry, tandemBoard.pop, {
                  environmentId,
                  input: { bubbleId: bubble.id },
                }),
            },
          ]
        : []),
    ];
    const index = await chooseOption(
      bubble.goal,
      choices.map(({ title }) => ({ title, selected: false })),
    );
    choices[index]?.run();
  };
  return (
    <GroupedSection title={m(msg`Tandem live session on ${{ machine: props.label }}`)}>
      {result._tag === "Failure" ? (
        <Note key="failed" tone="danger">
          {m(msg("Couldn't reach Tandem's live session."))}
        </Note>
      ) : bubbles.length === 0 ? (
        <Note key="empty">{m(msg("Nothing running. Talk to the pill to start something."))}</Note>
      ) : null}
      {bubbles.flatMap((bubble) => {
        const approval = tandemPendingApproval(bubble);
        return [
          <ActionRow
            key={bubble.id}
            icon={isTandemBubbleWorking(bubble) ? "circle" : "checkmark.circle"}
            title={bubble.goal}
            line={tandemBubbleLine(bubble)}
            onPress={() => void act(bubble)}
          />,
          ...(approval === null
            ? []
            : [
                <Note key={`approval:${bubble.id}`}>
                  {[
                    m(tandemApprovalTitle(approval)),
                    approval.what,
                    m(msg("Say yes to Tandem to go ahead")),
                  ].join("\n")}
                </Note>,
              ]),
        ];
      })}
      {bubbles.some(isTandemBubbleWorking) ? (
        <ActionRow
          key="stop"
          icon="stop.fill"
          title={m(msg("Stop all"))}
          disabled={!canWrite}
          onPress={() =>
            void runAtomCommand(appAtomRegistry, tandemBoard.stop, { environmentId, input: {} })
          }
        />
      ) : null}
    </GroupedSection>
  );
}
