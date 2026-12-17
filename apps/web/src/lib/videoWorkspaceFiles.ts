import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { MediaTicketCommand, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectEnvironment } from "../state/projects";

const phaseSchema = Schema.fromJsonString(Schema.Struct({ phase: Schema.String }));
const decodePhase = Schema.decodeUnknownSync(phaseSchema);
const decodeCommand = Schema.decodeUnknownSync(MediaTicketCommand);

export function videoWorkspaceFiles(
  environmentId: EnvironmentId,

  threadId: ThreadId,
) {
  const token = SecureRandom.uuidV4Unsafe();
  async function exchange(input: typeof MediaTicketCommand.Type) {
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.mediaTicket,
      { environmentId, input },
      { label: "Shared media ticket", reportFailure: false },
    );
    if (result._tag === "Failure") throw new Error("Media ticket unavailable");
    return result.value;
  }
  return {
    async grant(ticket: string, duration: number) {
      await exchange({ ticket, threadId, token, action: "grant", duration });
    },
    async read(ticket: string) {
      const { cut } = await exchange({ ticket, threadId, token, action: "poll" });
      return cut ? JSON.stringify(cut) : "";
    },
    async finish(ticket: string, text: string) {
      await exchange(
        decodeCommand({
          ticket,
          threadId,
          token,
          action: "finish",
          phase: decodePhase(text).phase,
        }),
      );
    },
  };
}
