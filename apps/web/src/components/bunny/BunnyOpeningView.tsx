import { T, useGT } from "gt-react";
import { Code2Icon, CompassIcon, ListChecksIcon } from "lucide-react";

export function BunnyOpeningView(props: { readonly onSelectPrompt: (prompt: string) => void }) {
  const gt = useGT();

  const starterCards = [
    {
      id: "review",
      icon: ListChecksIcon,
      title: gt`Review recent work`,
      prompt: gt`Review our recent work: what is still unfinished, where anything is blocked, and what should we do next.`,
    },
    {
      id: "refactor",
      icon: Code2Icon,
      title: gt`Code review and refactor`,
      prompt: gt`Inspect the repository for high-value cleanup or bugs, dispatch parallel tasks in isolated worktrees, verify results, and report back when ready.`,
    },
    {
      id: "plan",
      icon: CompassIcon,
      title: gt`Plan a feature`,
      prompt: gt`Help me break down a new feature into clear parallel worklines, propose the execution plan first, and wait for my go-ahead before dispatching.`,
    },
  ];

  return (
    <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col items-start gap-2.5 px-4 pt-10 pb-8">
      <div className="max-w-[34rem] rounded-2xl bg-muted/60 px-3.5 py-2.5 text-sm leading-relaxed text-foreground">
        <T>Hi, I am Bunny, your AI butler in T3 Code.</T>
      </div>
      <div className="max-w-[34rem] rounded-2xl bg-muted/60 px-3.5 py-2.5 text-sm leading-relaxed text-foreground">
        <T>
          Hand me your ongoing work or plans you want to move forward. I will dispatch tasks in
          parallel, verify their results first, and come back to you when a decision is needed.
        </T>
      </div>
      <div className="max-w-[34rem] rounded-2xl bg-muted/60 px-3.5 py-2.5 text-sm leading-relaxed text-foreground">
        <T>Tell me what you want to do directly - minimal input, maximal output.</T>
      </div>

      <div className="mt-4 w-full space-y-2">
        <p className="px-0.5 text-xs font-medium text-muted-foreground">
          <T>Things to hand to Bunny</T>
        </p>
        <div className="grid gap-2 sm:grid-cols-3">
          {starterCards.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => props.onSelectPrompt(card.prompt)}
                className="flex flex-col items-start gap-2 rounded-xl border border-border/70 bg-card p-3 text-left transition-colors hover:bg-muted/50"
              >
                <Icon className="size-4 text-muted-foreground" />
                <span className="text-xs font-medium text-foreground">{card.title}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
