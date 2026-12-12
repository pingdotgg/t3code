import { createContext } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";

export interface PlanCardSubmission {
  readonly threadId: ScopedThreadRef["threadId"];
  readonly key: string;
}

export const PlanCardScope = createContext<{
  readonly thread: ScopedThreadRef;
  readonly messageId: string;
  readonly send: (text: string, submission: PlanCardSubmission) => Promise<void>;
} | null>(null);
