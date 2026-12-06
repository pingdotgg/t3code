// The production icon, as GitHub shows the L3 Code app, whatever this build's channel.
import appIconUrl from "../../../../branding/l3/l3-mark-small.svg";

export function L3AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
