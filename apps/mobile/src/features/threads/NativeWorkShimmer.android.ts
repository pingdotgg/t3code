import { requireNativeView } from "expo";

import type { NativeWorkShimmerProps } from "./NativeWorkShimmer";

export const NativeWorkShimmer = requireNativeView<NativeWorkShimmerProps>("T3WorkShimmer");
