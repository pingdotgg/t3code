import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
} from "@t3tools/client-runtime/state/runtime";
import { slackConversationKey, WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "~/connection/runtime";

/** Sends to one conversation go out one at a time, so Slack keeps them in the order typed. */
export const sendSlackMessage = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:slack:send-message",
  tag: WS_METHODS.slackSendMessage,
  scheduler: createAtomCommandScheduler(),
  concurrency: {
    mode: "serial",
    key: ({ environmentId, input }) =>
      `${environmentId}|${slackConversationKey({
        channelId: input.channelId,
        ...(input.threadTs === undefined ? {} : { threadTs: input.threadTs }),
      })}`,
  },
});
