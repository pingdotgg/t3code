import { useCommitOnBlur } from "~/hooks/useCommitOnBlur";
import { Input, type InputProps } from "./input";

export type DraftInputProps = Omit<InputProps, "value" | "onChange" | "defaultValue"> & {
  readonly value: string | null;
  readonly onCommit: (next: string) => void;
  readonly normalizeDraft?: (previous: string, next: string) => string;
  readonly trim?: boolean;
};

/** Commit drafts without settings-wide rerenders or server round trips per keystroke. */
export function DraftInput({ value, onCommit, normalizeDraft, trim, ...rest }: DraftInputProps) {
  const commit = (next: string) => {
    const text = trim ? next.trim() : next;
    if (text !== value) onCommit(text);
  };
  const bag = useCommitOnBlur(value, commit, normalizeDraft);
  return <Input {...rest} {...bag} />;
}
