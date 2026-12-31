import { msg, T, useGT, useMessages, Var } from "gt-react";

import { GOOGLE_PLAY_URL, PLAY_INTERNAL, TESTFLIGHT_URL } from "../branding";
import { AndroidIcon, AppleIcon } from "./Icons";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { QRCodeSvg } from "./ui/qr-code";

const stores = [
  {
    label: msg("iPhone and iPad"),
    store: "TestFlight",
    url: TESTFLIGHT_URL,
    guidance: msg(
      "Install TestFlight on your iPhone or iPad, then open your invitation for The Hub. Ask your administrator for an invitation if you need one.",
    ),
    Icon: AppleIcon,
  },
  {
    label: "Android",
    store: "Google Play",
    url: GOOGLE_PLAY_URL,
    guidance: msg(
      "Internal testing only. Open this link with the Google account invited to test The Hub.",
    ),
    Icon: AndroidIcon,
  },
];

export function MobileAppDownloads() {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="flex flex-wrap items-center gap-2">
      {stores.map(({ label, store, url, Icon, guidance }) => (
        <Popover key={store}>
          <PopoverTrigger render={<Button size="sm" variant="outline" />}>
            <Icon />
            {m(label)}
          </PopoverTrigger>
          <PopoverPopup align="end">
            <div className="flex flex-col items-center gap-3">
              <PopoverTitle>{store}</PopoverTitle>
              {url ? (
                <>
                  <p className="max-w-60 text-center text-xs text-muted-foreground">
                    {PLAY_INTERNAL && url === GOOGLE_PLAY_URL ? (
                      m(guidance)
                    ) : (
                      <T>Scan with your phone camera.</T>
                    )}
                  </p>
                  <div className="rounded-lg bg-white p-1.5">
                    <QRCodeSvg
                      value={url}
                      size={128}
                      level="M"
                      marginSize={4}
                      title={gt`${{ store }} link`}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    render={<a href={url} target="_blank" rel="noreferrer noopener" />}
                  >
                    <T>
                      Open <Var>{store}</Var>
                    </T>
                  </Button>
                </>
              ) : (
                <p className="max-w-60 text-sm text-muted-foreground">{m(guidance)}</p>
              )}
            </div>
          </PopoverPopup>
        </Popover>
      ))}
    </div>
  );
}
