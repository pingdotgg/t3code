import { OrchestrationV2GetTurnItemResult } from "@t3tools/contracts/orchestrationV2Operations";
import {
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2Transport";
import * as Schema from "effect/Schema";

export const decodeStreamItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
export const decodeHistoryPage = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
export const decodeItem = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2GetTurnItemResult),
);
