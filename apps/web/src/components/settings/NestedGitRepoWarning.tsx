import { AlertTriangleIcon } from "lucide-react";
import { T, Var } from "gt-react";

export function NestedGitRepoWarning(props: {
  readonly repositoryRoot: string;
  readonly machineLabel?: string | undefined;
}) {
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2 text-xs text-foreground"
    >
      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
      <span>
        {props.machineLabel ? (
          <T>
            On <Var>{props.machineLabel}</Var>, this path is inside existing Git repository{" "}
            <code className="font-mono">
              <Var>{props.repositoryRoot}</Var>
            </code>
            . New projects created here will be nested repositories.
          </T>
        ) : (
          <T>
            This path is inside existing Git repository{" "}
            <code className="font-mono">
              <Var>{props.repositoryRoot}</Var>
            </code>
            . New projects created here will be nested repositories.
          </T>
        )}
      </span>
    </div>
  );
}
