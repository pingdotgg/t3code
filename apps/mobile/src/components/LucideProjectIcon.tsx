import { lucideIconSvg } from "@t3tools/client-runtime/lucide-icon";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { SvgXml } from "react-native-svg";
import type { ReactNode } from "react";
import { useResolveClassNames } from "uniwind";
import { projectIconColorClassNames } from "../lib/projectIcon";

export default function LucideProjectIcon(props: {
  readonly icon: Extract<ProjectIconOverride, { kind: "lucide" }>;
  readonly size: number;
  readonly fallback: ReactNode;
}) {
  const xml = lucideIconSvg(props.icon.name);
  const { color } = useResolveClassNames(projectIconColorClassNames(props.icon.color).text);

  return xml ? (
    <SvgXml xml={xml} width={props.size} height={props.size} color={color} />
  ) : (
    props.fallback
  );
}
