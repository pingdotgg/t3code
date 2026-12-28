import { PdfView as NativePdfView } from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

interface NativePdfProps extends SharedViewProps {
  url?: string;
  password?: string;
  initialPage?: number;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    PdfView: { view: NativePdfView; props: NativePdfProps };
  }
}

const NativePdfViewHost = registerView("PdfView", () => new NativePdfView(), {
  ...viewPropsSetters,
  url: (view, value) => {
    view.url = value ?? "";
  },
  password: (view, value) => {
    view.password = value ?? "";
  },
  initialPage: (view, value) => {
    view.initialPage = value ?? 1;
  },
});

export interface PdfViewProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly url: string;
  readonly password?: string;
  readonly initialPage?: number;
  readonly onLoadEnd?: (pageCount: number) => void;
  readonly onPasswordRequired?: (incorrect: boolean) => void;
  readonly onError?: (message: string) => void;
  readonly onLinkPress?: (url: string) => void;
}

export function PdfView(props: PdfViewProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  const [attach] = useState(() => (view: NativePdfView | null) => {
    if (view === null) return;
    view.setOnLoadEnd((count) => handlers.current.onLoadEnd?.(count));
    view.setOnPasswordRequired((incorrect) => handlers.current.onPasswordRequired?.(incorrect));
    view.setOnError((message) => handlers.current.onError?.(message));
    view.setOnLinkPress((url) => handlers.current.onLinkPress?.(url));
    return () => {
      // On Android, clearing this listener is what lets a closed PDF free its pages.
      view.setOnLoadEnd(undefined);
      view.setOnPasswordRequired(undefined);
      view.setOnError(undefined);
      view.setOnLinkPress(undefined);
    };
  });
  return (
    <NativePdfViewHost
      layout={props.layout}
      style={props.style}
      url={props.url}
      password={props.password ?? ""}
      initialPage={props.initialPage ?? 1}
      ref={attach}
    />
  );
}
