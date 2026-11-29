import type { ActionsCore } from "./githubScript.ts";

export function captureCore(): ActionsCore & {
  readonly outputs: Record<string, string | boolean>;
  readonly notices: string[];
} {
  const outputs: Record<string, string | boolean> = {};
  const notices: string[] = [];
  return {
    outputs,
    notices,
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    notice: (message) => {
      notices.push(message);
    },
  };
}

/**
 * Returns the message of a specification rejection. A TypeError, ReferenceError, or module error
 * is a broken preflight rather than a rejected configuration, so it fails the test.
 */
function specificationMessage(error: unknown): string {
  if (!(error instanceof Error) || error.name !== "Error" || "code" in error) throw error;
  return error.message;
}

export function specificationError(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return specificationMessage(error);
  }
  throw new Error("Expected the preflight to reject the configuration.");
}

export async function specificationRejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return specificationMessage(error);
  }
  throw new Error("Expected the preflight to reject the configuration.");
}
