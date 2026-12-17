export interface SharedTurn {
  readonly author: string;
  readonly prompt: string;
  readonly reply: string;
}

type LocalRunner = (prompt: string, history: readonly SharedTurn[]) => Promise<string>;

// Construct one per local participant. The transport can deliver history but never a runner.
export function createSharedConversation(author: string, runLocal: LocalRunner) {
  const turns: SharedTurn[] = [];

  function append(sender: string, prompt: string, reply: string) {
    const turn = Object.freeze({ author: sender, prompt, reply });
    turns.push(turn);
    return turn;
  }

  return {
    history: () => turns.slice(),
    receive(authenticatedSender: string, turn: Pick<SharedTurn, "prompt" | "reply">) {
      return append(authenticatedSender, turn.prompt, turn.reply);
    },
    async send(prompt: string) {
      const reply = await runLocal(prompt, turns.slice());
      return append(author, prompt, reply);
    },
  };
}
