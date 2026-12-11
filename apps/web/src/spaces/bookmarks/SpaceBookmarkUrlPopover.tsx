import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { bookmarkUrl } from "./bookmarkRefresh";

/** One address field for a new bookmark; Enter adds it, Escape cancels. */
export function SpaceBookmarkUrlPopover({
  at,
  onSubmit,
  onCancel,
}: {
  readonly at: { readonly left: number; readonly top: number };
  readonly onSubmit: (url: string) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState("");
  const [refused, setRefused] = useState(false);
  return (
    <form
      className="absolute z-20 flex w-80 max-w-full flex-col gap-1.5 rounded-lg border bg-popover p-2 text-popover-foreground shadow-lg"
      style={at}
      onSubmit={(event) => {
        event.preventDefault();
        const url = bookmarkUrl(value);
        if (url === null) setRefused(true);
        else onSubmit(url);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onCancel();
      }}
    >
      <label className="flex flex-col gap-1 text-sm">
        <T>Web address</T>
        <Input
          autoFocus
          size="sm"
          inputMode="url"
          placeholder={gt`https://example.com`}
          value={value}
          aria-invalid={refused}
          onChange={(event) => {
            setValue(event.target.value);
            setRefused(false);
          }}
        />
      </label>
      {refused ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          <T>Use an http or https address.</T>
        </p>
      ) : null}
      <Button type="submit" size="sm" disabled={value.trim() === ""}>
        <T>Add bookmark</T>
      </Button>
    </form>
  );
}
