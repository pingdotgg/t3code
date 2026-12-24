export function EnvironmentUnavailableReason(props: {
  readonly reason: string | null | undefined;
}) {
  return props.reason ? (
    <span className="block max-w-72 pt-0.5 text-xs whitespace-normal wrap-anywhere">
      {props.reason}
    </span>
  ) : null;
}
