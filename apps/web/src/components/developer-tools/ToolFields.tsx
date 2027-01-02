import { useGT } from "gt-react";
import { type ReactNode, useState } from "react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

export function TextField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  fill?: boolean;
}) {
  return (
    <label
      className={
        props.fill
          ? "grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-1 text-sm"
          : "grid min-w-0 gap-1 text-sm"
      }
    >
      {props.label}
      <Textarea
        rows={4}
        {...(props.fill && {
          className: "min-h-0",
          style: { fieldSizing: "fixed", minHeight: 0, maxHeight: "none", resize: "none" },
        })}
        spellCheck={false}
        autoComplete="off"
        value={props.value}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </label>
  );
}

export function ToolCopyButton({
  value,
  disabled,
  label,
  ariaLabel,
}: {
  value: string;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: gt("Could not copy the result.") }),
  });
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => copyToClipboard(value)}
    >
      {isCopied ? gt("Copied") : (label ?? gt("Copy"))}
    </Button>
  );
}

export function CopyableInputRow({
  label,
  value,
  copyValue,
  copyAriaLabel,
  invalid,
  inputMode,
  monoLabel,
  labelColumnClass = "grid-cols-[minmax(6.5rem,auto)_minmax(0,1fr)_auto]",
  onChange,
}: {
  label: string;
  value: string;
  copyValue: string;
  copyAriaLabel: string;
  invalid?: boolean;
  inputMode?: "decimal" | "numeric";
  monoLabel?: boolean;
  labelColumnClass?: string;
  onChange: (next: string) => void;
}) {
  return (
    <div className={`grid ${labelColumnClass} items-center gap-2`}>
      <label className="contents">
        <span
          className={
            monoLabel
              ? "truncate font-mono text-xs text-muted-foreground"
              : "truncate text-xs text-muted-foreground"
          }
        >
          {label}
        </span>
        <Input
          size="sm"
          font="mono"
          inputMode={inputMode}
          spellCheck={false}
          autoComplete="off"
          aria-label={label}
          aria-invalid={invalid}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      <ToolCopyButton
        key={copyValue}
        value={copyValue}
        disabled={copyValue === ""}
        ariaLabel={copyAriaLabel}
      />
    </div>
  );
}

function ToolOutput({ value }: { value: string }) {
  const gt = useGT();
  return (
    <section className="grid min-w-0 gap-1">
      <div className="flex items-center justify-between text-sm">
        {gt("Result")}
        <ToolCopyButton value={value} />
      </div>
      <pre
        aria-label={gt("Result")}
        className="max-h-72 select-text overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs"
      >
        {value}
      </pre>
    </section>
  );
}

export function useToolResult() {
  const [result, setResult] = useState<
    { value: string; revision: number } | { error: string } | null
  >(null);
  const run = (work: () => string, describe: (error: unknown) => string) => {
    try {
      const value = work();
      setResult((previous) => ({
        value,
        revision: previous && "revision" in previous ? previous.revision + 1 : 0,
      }));
    } catch (error) {
      setResult({ error: describe(error) });
    }
  };
  let output: ReactNode = null;
  if (result)
    output =
      "error" in result ? (
        <p role="alert" className="text-sm text-destructive">
          {result.error}
        </p>
      ) : (
        <ToolOutput key={result.revision} value={result.value} />
      );
  return { run, output, clear: () => setResult(null) };
}
