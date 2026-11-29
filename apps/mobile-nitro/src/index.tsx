// Must stay first: installs the globals the shared runtime expects.
import "./platform/globals.ts";
import "./platform/intlPolyfills.ts";
import { Component, type ComponentType, type ReactNode, useEffect, useState } from "react";
import { registerApp, ScrollView, ScrollViewContent, Text, View } from "react-nitro-renderer";

// Pool simulators do not stream app logs back, so startup failures render on screen.
function FailureScreen(props: { readonly error: unknown }) {
  const error = props.error;
  const text =
    error instanceof Error
      ? `${error.name}: ${error.message}\n\n${error.stack ?? ""}`
      : String(error);
  return (
    <ScrollView layout={{ flex: 1 }} style={{ background: 0xffffffff }}>
      <ScrollViewContent layout={{ padding: 20, paddingTop: 80, gap: 12 }}>
        <Text fontWeight="bold" color={0xd70015ff}>
          T3 Nitro failed to start
        </Text>
        <Text fontSize={12} color={0x1c1c1eff}>
          {text}
        </Text>
      </ScrollViewContent>
    </ScrollView>
  );
}

class Boundary extends Component<{ readonly children: ReactNode }, { error: unknown }> {
  override state = { error: undefined as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    return this.state.error === undefined ? (
      this.props.children
    ) : (
      <FailureScreen error={this.state.error} />
    );
  }
}

function Root() {
  const [loaded, setLoaded] = useState<{ App: ComponentType } | { error: unknown } | null>(null);
  // Loads the app module lazily so a throw while it evaluates can render.
  useEffect(() => {
    import("./App.tsx").then(
      (module) => setLoaded({ App: module.App }),
      (error: unknown) => setLoaded({ error }),
    );
  }, []);
  if (loaded === null)
    return (
      <View layout={{ flex: 1, justifyContent: "center", alignItems: "center" }}>
        <Text color={0x6e6e73ff}>Starting…</Text>
      </View>
    );
  if ("error" in loaded) return <FailureScreen error={loaded.error} />;
  return (
    <Boundary>
      <loaded.App />
    </Boundary>
  );
}

registerApp(Root);
