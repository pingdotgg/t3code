declare module "lottie-web/build/player/lottie_light" {
  interface LottieAnimationInstance {
    play(): void;
    pause(): void;
    destroy(): void;
  }

  interface LottieLightPlayer {
    loadAnimation(params: {
      container: Element;
      renderer: "svg" | "canvas" | "html";
      loop?: boolean | number;
      autoplay?: boolean;
      animationData?: Record<string, unknown>;
      path?: string;
    }): LottieAnimationInstance;
  }

  const lottie: LottieLightPlayer;
  export default lottie;
}
