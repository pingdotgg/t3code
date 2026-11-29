import type { ProjectScriptIcon } from "@t3tools/contracts";
import {
  BugIcon,
  FlaskConicalIcon,
  HammerIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  PlayIcon,
  WrenchIcon,
} from "lucide-react";

export function ScriptIcon({
  icon,
  className = "size-3.5",
  prompt = false,
}: {
  icon: ProjectScriptIcon;
  className?: string;
  prompt?: boolean;
}) {
  if (icon === "test") return <FlaskConicalIcon className={className} />;
  if (icon === "lint") return <ListChecksIcon className={className} />;
  if (icon === "configure") return <WrenchIcon className={className} />;
  if (icon === "build") return <HammerIcon className={className} />;
  if (icon === "debug") return <BugIcon className={className} />;
  if (prompt) return <MessageSquareTextIcon className={className} />;
  return <PlayIcon className={className} />;
}
