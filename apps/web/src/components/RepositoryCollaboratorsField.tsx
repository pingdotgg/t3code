import { useId } from "react";
import { Input } from "./ui/input";

export function RepositoryCollaboratorsField(props: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  invalid: boolean;
  onSubmit: () => void;
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium" htmlFor={id}>
        Collaborators (optional)
      </label>
      <Input
        id={id}
        aria-describedby={id + "-hint"}
        aria-invalid={props.invalid}
        placeholder="@alex, @sam"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        disabled={props.disabled}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            props.onSubmit();
          }
        }}
      />
      <p
        id={id + "-hint"}
        className={props.invalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
      >
        {props.invalid
          ? "Enter up to 50 valid GitHub usernames, separated by commas."
          : "Invite GitHub users with write access. Separate usernames with commas."}
      </p>
    </div>
  );
}
