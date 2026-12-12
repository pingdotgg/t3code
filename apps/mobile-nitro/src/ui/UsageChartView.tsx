import { UsageChartView as NativeUsageChartView } from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

interface NativeUsageChartProps extends SharedViewProps {
  dataJson?: string;
  ruleColor?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    UsageChartView: { view: NativeUsageChartView; props: NativeUsageChartProps };
  }
}

const NativeChartHost = registerView("UsageChartView", () => new NativeUsageChartView(), {
  ...viewPropsSetters,
  dataJson: (view, value) => {
    view.dataJson = value ?? "";
  },
  ruleColor: (view, value) => {
    view.ruleColor = value ?? "#888888";
  },
});

export interface UsageChartViewProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly dataJson: string;
  readonly ruleColor: string;
  readonly onSelectIndex?: (index: number) => void;
}

export function UsageChartView(props: UsageChartViewProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  const [attach] = useState(() => (view: NativeUsageChartView | null) => {
    if (view === null) return;
    view.setOnSelectIndex((index) => handlers.current.onSelectIndex?.(index));
    return () => {
      view.setOnSelectIndex(undefined);
    };
  });
  return (
    <NativeChartHost
      layout={props.layout}
      style={props.style}
      dataJson={props.dataJson}
      ruleColor={props.ruleColor}
      ref={attach}
    />
  );
}
