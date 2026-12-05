import IconGitBranch from "@tabler/icons-react-native/IconGitBranch";
import IconGitMerge from "@tabler/icons-react-native/IconGitMerge";
import IconGitCommit from "@tabler/icons-react-native/IconGitCommit";
import IconGitPullRequestClosed from "@tabler/icons-react-native/IconGitPullRequestClosed";
import IconGitPullRequestDraft from "@tabler/icons-react-native/IconGitPullRequestDraft";
import type { SFSymbol } from "expo-symbols";
import IconCircleDot from "@tabler/icons-react-native/IconCircleDot";
import IconGitPullRequest from "@tabler/icons-react-native/IconGitPullRequest";
import IconFileDiff from "@tabler/icons-react-native/IconFileDiff";
import IconRobot from "@tabler/icons-react-native/IconRobot";
import { SymbolView as ExpoSymbolView } from "expo-symbols";
import type { ViewStyle } from "react-native";
import { useResolveClassNames } from "uniwind";
import type { AppSymbolViewProps } from "./AppSymbol.android";

export type { SFSymbol } from "expo-symbols";
export type { AppSymbolName, AppSymbolViewProps } from "./AppSymbol.android";

const CUSTOM_ICONS = {
  "file.diff": IconFileDiff,
  "arrow.triangle.pull": IconGitPullRequest,
  "arrow.triangle.merge": IconGitMerge,
  "arrow.triangle.branch": IconGitBranch,
  "arrow.branch": IconGitBranch,
  "git.pull-request.closed": IconGitPullRequestClosed,
  "git.pull-request.draft": IconGitPullRequestDraft,
  "git.commit": IconGitCommit,
  "git.issue": IconCircleDot,
  robot: IconRobot,
};

function renderSymbol(
  props: Omit<AppSymbolViewProps, "className" | "tintColorClassName">,
  tintColor: AppSymbolViewProps["tintColor"],
  style: AppSymbolViewProps["style"],
) {
  const name = typeof props.name === "string" ? props.name : props.name.ios;
  const CustomIcon = CUSTOM_ICONS[name as keyof typeof CUSTOM_ICONS];
  if (CustomIcon) {
    return (
      <CustomIcon
        accessibilityLabel={props.accessibilityLabel}
        color={tintColor}
        size={props.size}
        strokeWidth={2}
        style={style}
        testID={props.testID}
      />
    );
  }

  return <ExpoSymbolView {...props} name={name as SFSymbol} style={style} tintColor={tintColor} />;
}

function SymbolViewWithClassName({
  className,
  effectiveTintColor,
  style,
  ...rest
}: Omit<AppSymbolViewProps, "tintColorClassName"> & {
  readonly effectiveTintColor: AppSymbolViewProps["tintColor"];
}) {
  const resolvedStyle = useResolveClassNames(className ?? "") as ViewStyle;
  const effectiveStyle = className ? (style ? [resolvedStyle, style] : resolvedStyle) : style;
  return renderSymbol(rest, effectiveTintColor, effectiveStyle);
}

export function SymbolView({
  className,
  tintColorClassName,
  tintColor,
  ...rest
}: AppSymbolViewProps) {
  const resolvedTint = useResolveClassNames(
    tintColor === undefined && tintColorClassName ? tintColorClassName : "",
  );
  // useResolveClassNames keeps its last styles when given "", so a cleared class must not reuse them.
  const effectiveTintColor =
    tintColor ?? (tintColorClassName ? resolvedTint.accentColor : undefined);
  if (className !== undefined) {
    return (
      <SymbolViewWithClassName
        {...rest}
        className={className}
        effectiveTintColor={effectiveTintColor}
      />
    );
  }
  return renderSymbol(rest, effectiveTintColor, rest.style);
}
