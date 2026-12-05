// The production icon, as GitHub shows the L3 Code app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/l3-black-web-apple-touch-180.png";

export function L3AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
