import { SANS } from "./scene";
import { FRAME_PAIR_WIDTH } from "./stage";

/** The story renders inside a phone app's web view too, so it carries its own stylesheet. */
export const WRAPPED_CSS = `
.hz-root{position:fixed;inset:0;z-index:50;overflow:hidden;background:#07080B;color:#F5F6F8;font-family:${SANS};font-optical-sizing:auto;font-feature-settings:"cv09" 1,"cv11" 1;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
.hz-root svg{display:block}
/* Korean breaks between words, and Japanese between phrases where the browser can find them. */
.hz-root:lang(ko){word-break:keep-all;overflow-wrap:anywhere}
.hz-root:lang(ja){word-break:auto-phrase}
/* Slides keep their left-to-right layout in Arabic, but each sentence on them reads right to left. */
.hz-root:lang(ar){direction:ltr}
.hz-root:lang(ar) :is(.hz-up,.hz-statement,span){unicode-bidi:plaintext}
.hz-root:lang(ar) :is(h2,.hz-statement){text-align:left}
.hz-canvas{position:absolute;inset:0;width:100vw;height:100vh;height:100dvh;container:hz / size;overflow:hidden;touch-action:pan-y;--hz-m:clamp(24px,4.4cqw,88px);background:radial-gradient(120% 80% at 50% 0%,#0D0F14 0%,#07080B 62%)}
.hz-beat{position:absolute;inset:0;contain:layout style paint;transform:translateZ(0)}
.hz-abs{position:absolute}
.hz-statement{font-weight:500;letter-spacing:-.022em;line-height:1.18;font-size:clamp(20px,min(2.7cqw,4.6cqh),50px);color:rgba(245,246,248,.62);margin:0}
.hz-statement b{font-weight:500;color:#F5F6F8}
@container hz (aspect-ratio < 1){
  .hz-statement{font-size:clamp(18px,min(5.4cqw,3.4cqh),34px)}
}
.hz-mask{display:block;overflow:hidden;padding:.06em .1em .16em 0;margin:-.06em -.1em -.16em 0}
.hz-up{display:block;transform:translate3d(0,112%,0);animation:hzUp 900ms cubic-bezier(.22,1,.36,1) var(--d,0ms) forwards;will-change:transform}
.hz-fade{opacity:0;animation:hzFade 700ms cubic-bezier(.22,1,.36,1) var(--d,0ms) forwards;will-change:transform,opacity}
.hz-growy{transform:scale3d(1,0,1);transform-origin:center bottom;animation:hzGrowY 900ms cubic-bezier(.22,1,.36,1) var(--d,0ms) forwards;will-change:transform}
.hz-lit{opacity:0;animation:hzLit 380ms ease-out var(--d,0ms) forwards;will-change:opacity}
@keyframes hzUp{to{transform:translate3d(0,0,0)}}
@keyframes hzFade{from{opacity:0;transform:translate3d(0,10px,0)}to{opacity:1;transform:translate3d(0,0,0)}}
@keyframes hzGrowY{to{transform:scale3d(1,1,1)}}
@keyframes hzLit{to{opacity:1}}
@keyframes hzCard{from{opacity:0;transform:translate3d(0,26px,0) scale3d(.965,.965,1)}to{opacity:1;transform:translate3d(0,0,0) scale3d(1,1,1)}}
.hz-transport{position:absolute;left:50%;bottom:clamp(14px,3cqh,28px);transform:translateX(-50%);display:flex;align-items:center;gap:10px;z-index:20}
@container hz (max-width: 360px){.hz-transport{gap:6px}}
@keyframes hzPillProg{from{transform:scale3d(0,1,1)}to{transform:scale3d(1,1,1)}}
.hz-pill-prog{position:absolute;inset:0;transform-origin:left center;transform:scale3d(0,1,1);opacity:.16;pointer-events:none;will-change:transform}
.hz-pill-prog.run{animation:hzPillProg var(--dur,7000ms) linear forwards}
.hz-pill-prog.hold{animation-play-state:paused}
.hz-stage{position:absolute;inset:0}
.hz-card-wrap{position:absolute;animation:hzCard 900ms cubic-bezier(.22,1,.36,1) 140ms both;will-change:transform,opacity}
.hz-card{position:relative;overflow:hidden;transition:transform 220ms ease-out;will-change:transform;box-shadow:0 50px 120px -40px rgba(0,0,0,.85),0 18px 40px -18px rgba(0,0,0,.6),0 0 0 1px rgba(255,255,255,.09)}
.hz-card svg{width:100%;height:100%}
.hz-ctl-row{position:absolute;display:flex;align-items:center;justify-content:center;gap:8px;box-sizing:border-box}
.hz-ctl-grid{position:absolute;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;box-sizing:border-box;container:controls / inline-size}
.hz-ctl-actions{grid-column:1/-1;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:8px}
.hz-ctl-grid .hz-themes{height:44px}
.hz-themes{display:flex;height:36px;padding:3px;gap:2px;border-radius:12px;background:rgba(19,20,24,.78);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 10px 28px -12px rgba(0,0,0,.7)}
.hz-root .hz-themes button{flex:1;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:0 8px;border-radius:9px;font-size:11.5px;font-weight:500;color:rgba(245,246,248,.6);transition:background-color 160ms ease,color 160ms ease}
.hz-root .hz-themes button[aria-pressed="true"]{background:rgba(255,255,255,.14);color:#fff}
.hz-swatch{width:11px;height:11px;border-radius:50%;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}
@container hz (aspect-ratio < 1){
  .hz-ctl-grid{grid-template-columns:minmax(0,1fr) minmax(${FRAME_PAIR_WIDTH}px,1fr) minmax(0,1fr)}
  .hz-ctl-grid .hz-themes{padding:0;border:0}
}
@container hz (max-width: 420px){
  .hz-ctl-row{gap:6px;padding:0 12px}
  .hz-root .hz-themes button{padding:0 7px}
}
@container controls (max-width: 280px){
  .hz-root .hz-themes button{padding:0 3px}
}
@media (prefers-reduced-motion:reduce){
  .hz-card{transition-duration:1ms}
  .hz-beat *{animation-duration:1ms !important;animation-delay:0ms !important}
}
.hg-root .hz-canvas{background:var(--hg-bg);color:var(--hg-ink)}
.hg-root .hz-statement{font-weight:600;letter-spacing:-.026em;color:var(--hg-dim)}
.hg-root .hz-statement b{font-weight:600;color:var(--hg-ink)}
.hg-chrome{position:absolute;inset:0;z-index:20;pointer-events:none;color:var(--hg-chrome)}
.hg-root .hg-chrome .hz-transport{pointer-events:auto}
.hg-root .hz-card{box-shadow:0 0 0 1px rgba(255,255,255,.1)}
.hg-root .hz-canvas[data-tone="light"] .hz-card{box-shadow:0 0 0 1px rgba(14,16,21,.1),0 18px 40px -24px rgba(14,16,21,.22)}
.hg-root .hz-themes{background:color-mix(in srgb,var(--hg-bg) 84%,var(--hg-chrome));border:0;border-radius:10px;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
.hg-root .hz-themes button:focus-visible{outline:2px solid var(--hg-chrome);outline-offset:2px}
.hg-root .hz-themes button{border-radius:7px;font-weight:600;color:var(--hg-dim)}
.hg-root .hz-themes button:hover{color:var(--hg-chrome)}
.hg-root .hz-themes button[aria-pressed="true"]{background:var(--hg-chrome);color:var(--hg-bg)}
.hg-root .hz-swatch{box-shadow:inset 0 0 0 1px rgba(128,132,144,.7)}
.hg-curtain{position:absolute;inset:0;z-index:35;overflow:hidden;pointer-events:none;contain:layout style paint;will-change:transform}
.hg-curtain-inner{position:absolute;inset:0;background:var(--hg-bg);will-change:transform}
.hg-curtain.next{animation:hgNext 480ms cubic-bezier(.22,1,.36,1) forwards}
.hg-curtain.next .hg-curtain-inner{animation:hgNextInner 480ms cubic-bezier(.22,1,.36,1) forwards}
.hg-curtain.prev{animation:hgPrev 480ms cubic-bezier(.22,1,.36,1) forwards}
.hg-curtain.prev .hg-curtain-inner{animation:hgPrevInner 480ms cubic-bezier(.22,1,.36,1) forwards}
@keyframes hgNext{from{transform:translate3d(0,0,0)}to{transform:translate3d(100%,0,0)}}
@keyframes hgNextInner{from{transform:translate3d(0,0,0)}to{transform:translate3d(-100%,0,0)}}
@keyframes hgPrev{from{transform:translate3d(0,0,0)}to{transform:translate3d(-100%,0,0)}}
@keyframes hgPrevInner{from{transform:translate3d(0,0,0)}to{transform:translate3d(100%,0,0)}}
@media (prefers-reduced-motion:reduce){
  .hg-curtain,.hg-curtain-inner{animation-duration:1ms !important}
}
.wr-reveal{animation:wrReveal 1000ms cubic-bezier(.5,0,.1,1) var(--d,0ms) both}
.wr-block{animation:wrBlock 460ms cubic-bezier(.2,.9,.3,1.12) var(--d,0ms) both}
.wr-day{transform-origin:center bottom;animation:wrDay 380ms cubic-bezier(.2,1.2,.4,1) var(--d,0ms) both}
.wr-run{transform-origin:left center;animation:wrRun 900ms linear var(--d,0ms) both}
.wr-sweep{animation:wrSweep 900ms linear var(--d,0ms) both}
.wr-tag{pointer-events:none;text-align:center;white-space:nowrap;line-height:1.1;letter-spacing:-.01em;font-weight:600;font-variant-numeric:tabular-nums;color:var(--hg-ink)}
.wr-tag>div>:first-child{font-weight:700;letter-spacing:-.045em;color:var(--hg-accent)}
.wr-tag[data-pointed="true"]>div{padding:6px 14px 8px;border-radius:14px;background:var(--hg-ink);color:var(--hg-bg)}
.wr-tag[data-pointed="true"]>div>:first-child{color:inherit}
.wr-out,.wr-win{fill:var(--hg-accent);transform-box:fill-box;transform-origin:center}
.wr-out{animation:wrOut 420ms ease-out var(--d,0ms) both}
@keyframes wrDay{from{transform:scale3d(1,0,1)}to{transform:scale3d(1,1,1)}}
@keyframes wrRun{from{transform:scale3d(0,1,1)}to{transform:scale3d(1,1,1)}}
@keyframes wrSweep{from{transform:translate3d(-100%,0,0)}to{transform:translate3d(0,0,0)}}
@keyframes wrOut{from{fill:var(--hg-accent);transform:scale(1)}45%{transform:scale(.45)}to{fill:rgba(247,242,255,.15);transform:scale(1)}}
@keyframes wrReveal{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
@keyframes wrBlock{from{opacity:0;transform:translate3d(0,-26cqh,0)}35%{opacity:1}to{opacity:1;transform:translate3d(0,0,0)}}
`;
