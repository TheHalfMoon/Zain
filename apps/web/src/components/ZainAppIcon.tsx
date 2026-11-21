// The production icon, as GitHub shows the Zain app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/Zain-black-web-apple-touch-180.png";

export function ZainAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
