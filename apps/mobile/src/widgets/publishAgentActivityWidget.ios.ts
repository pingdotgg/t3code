import { republishRegularAgentWidget } from "../features/agent-awareness/remoteRegistration";
import type { MessageResolver } from "../i18n/messages";

export async function republishAgentActivityWidget(resolve: MessageResolver) {
  republishRegularAgentWidget(resolve);
}
