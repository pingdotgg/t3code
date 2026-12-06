import * as SplashScreen from "expo-splash-screen";

// App hides the splash screen. index.ts imports this early so the native call lands before the
// root's first commit, after which the splash screen hides by itself.
void SplashScreen.preventAutoHideAsync().catch(() => {});
