import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { SandboxEnvironmentWakeState } from "../../state/sandbox";
import { Button } from "../ui/button";

export function ManageSandboxButton({
  name,
  primary = false,
}: {
  readonly name: string;
  readonly primary?: boolean;
}) {
  const gt = useGT();
  return (
    <Button
      size={primary ? "sm-touch" : "xs"}
      variant={primary ? "outline" : "ghost"}
      render={<Link to="/sandboxes" search={{ sandbox: name }} />}
    >
      {gt`Manage sandbox`}
    </Button>
  );
}

export function SandboxConnectionActions({
  sandbox,
  primary = false,
}: {
  readonly primary?: boolean;
  readonly sandbox: SandboxEnvironmentWakeState;
}) {
  const gt = useGT();
  if (!sandbox.isSandbox || !sandbox.sandboxName || sandbox.sleepState === "deleted") return null;
  return (
    <div
      className={
        primary
          ? "flex flex-wrap items-center justify-center gap-2"
          : "flex flex-wrap items-center gap-1.5"
      }
    >
      {sandbox.canWake || sandbox.isWaking ? (
        <Button
          size={primary ? "sm-touch" : "xs"}
          variant={primary ? "default" : "outline"}
          disabled={sandbox.isWaking}
          onClick={() => void sandbox.wake()}
        >
          {sandbox.isWaking ? gt`Waking…` : gt`Wake sandbox`}
        </Button>
      ) : null}
      <ManageSandboxButton name={sandbox.sandboxName} primary={primary} />
    </div>
  );
}
