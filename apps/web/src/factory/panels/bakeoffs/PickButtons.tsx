import { T, Var } from "gt-react";
import { useState } from "react";

import { Button } from "../../../components/ui/button";
import { useAnswerNeedAction } from "../../actions";

/** The choice buttons for one pending pick, wired to the answer action stub. */
export function PickButtons({
  id,
  choices,
}: {
  readonly id: string;
  readonly choices: ReadonlyArray<string>;
}) {
  const action = useAnswerNeedAction();
  const [message, setMessage] = useState<"saved" | "unavailable" | "failed" | null>(null);

  const choose = async (answer: string) => {
    if (!action.available || action.pending) return;
    const result = await action.run({ id, answer });
    setMessage(result.ok ? "saved" : result.reason);
  };

  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {choices.map((choice) => (
        <Button
          key={choice}
          variant="outline"
          size="sm-touch"
          disabled={!action.available || action.pending}
          onClick={() => void choose(choice)}
        >
          <T>
            Choose <Var>{choice}</Var>
          </T>
        </Button>
      ))}
      <p className="basis-full text-sm text-arch-forest/75" role="status">
        {message === "saved" ? (
          <T>Answer saved. The list will update after the next reading.</T>
        ) : message === "failed" ? (
          <T>The answer could not be saved.</T>
        ) : message === "unavailable" || !action.available ? (
          <T>Answering is not available yet.</T>
        ) : action.pending ? (
          <T>Saving answer.</T>
        ) : null}
      </p>
    </div>
  );
}
