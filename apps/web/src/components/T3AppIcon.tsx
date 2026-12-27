import {
  PIPELINE_ICON_COLORS,
  PIPELINE_ICON_NODES,
  PIPELINE_ICON_PATH,
} from "@t3tools/shared/pipelineBrand";

export function T3AppIcon(props: { readonly className?: string }) {
  const { background, foreground } = PIPELINE_ICON_COLORS.production;
  return (
    <svg viewBox="0 0 64 64" className={props.className} aria-hidden="true">
      <rect width="64" height="64" rx="14" fill={background} />
      <path d={PIPELINE_ICON_PATH} fill="none" stroke={foreground} strokeWidth="4" />
      {PIPELINE_ICON_NODES.map(([x, y]) => (
        <circle key={x} cx={x} cy={y} r="5.5" fill={foreground} />
      ))}
    </svg>
  );
}
