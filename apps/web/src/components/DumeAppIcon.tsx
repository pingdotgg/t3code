// The production icon, as GitHub shows the Dum-E app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/dume-black-web-apple-touch-180.png";

export function DumeAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
