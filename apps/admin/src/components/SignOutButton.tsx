import { LogOutIcon } from "lucide-react";
import { useState } from "react";

import { authClient, authProblem } from "../lib/auth";
import { Button } from "./ui/button";

export function SignOutButton() {
  const [state, setState] = useState<"idle" | "pending" | "failed">("idle");
  const signOut = async () => {
    setState("pending");
    setState((await authProblem(authClient.signOut())) ? "failed" : "idle");
  };
  return (
    <>
      {state === "failed" && (
        <span role="alert" className="text-xs text-destructive-foreground">
          Could not sign out. Try again.
        </span>
      )}
      <Button onClick={() => void signOut()} disabled={state === "pending"}>
        <LogOutIcon aria-hidden />
        Sign out
      </Button>
    </>
  );
}
