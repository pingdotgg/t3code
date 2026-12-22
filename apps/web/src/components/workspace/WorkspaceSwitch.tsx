import { useGT } from "gt-react";
import { LayoutPanelLeftIcon, MessageSquareIcon } from "lucide-react";
import { Button } from "../ui/button";
import { useWorkspaceMode } from "./workspace";

export function WorkspaceSwitch({ workspace = false }: { workspace?: boolean }) {
  const gt = useGT();
  return (
    <div className="mx-1 flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
      <Button
        size="compact"
        variant={workspace ? "ghost" : "outline"}
        aria-pressed={!workspace}
        onClick={() => useWorkspaceMode.setState({ enabled: false })}
      >
        <MessageSquareIcon />
        {gt`Chat`}
      </Button>
      <Button
        size="compact"
        variant={workspace ? "outline" : "ghost"}
        aria-pressed={workspace}
        onClick={() => useWorkspaceMode.setState({ enabled: true })}
      >
        <LayoutPanelLeftIcon />
        {gt`Workspace`}
      </Button>
    </div>
  );
}
