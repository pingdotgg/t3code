// BlossomView.swift: Metal optical-refraction Blossom orb inside the Tandem pill.
// Swirls with FFT speech energy, spins gently while thinking, physically deforms its petals when
// the agent cursor launches out of or docks into it, and pauses its render loop completely at rest.

import AppKit
import Metal
import MetalKit
import simd

private let blossomMetalSource = """
#include <metal_stdlib>
using namespace metal;

struct BlossomUniforms {
  float time;
  float voice;       // 0..1 active voice blend
  float speech;      // 0..1 instantaneous FFT speech envelope
  float thinking;    // 0..1 thinking spin intensity
  float2 pull;       // normalized cursor-crossing deformation vector
  float dockedIcon;  // 0..1 visibility of docked cursor glyph inside orb
  float reduced;     // 1.0 when Reduce Motion is enabled
};

struct VSOut {
  float4 pos [[position]];
  float2 uv;
};

vertex VSOut blossomVS(uint id [[vertex_id]]) {
  float2 uv = float2((id << 1u) & 2u, id & 2u);
  VSOut out;
  out.pos = float4(uv.x * 2.0f - 1.0f, 1.0f - uv.y * 2.0f, 0.0f, 1.0f);
  out.uv = uv * 2.0f - 1.0f;
  return out;
}

static float2 rotate2D(float2 p, float a) {
  float c = cos(a), s = sin(a);
  return float2(c * p.x - s * p.y, s * p.x + c * p.y);
}

static float2 twistPool(float2 p, float turn) {
  float r2 = dot(p, p);
  return rotate2D(p, turn * saturate(1.0f - r2));
}

fragment half4 blossomFS(VSOut in [[stage_in]], constant BlossomUniforms& u [[buffer(0)]]) {
  // Soft petal deformation when the agent cursor launches or docks.
  float2 p = in.uv;
  float pullMag = length(u.pull);
  if (pullMag > 0.001f && u.reduced < 0.5f) {
    float2 dir = u.pull / pullMag;
    float align = max(0.0f, dot(normalize(p + 1e-4f), dir));
    float stretch = 1.0f + 0.18f * min(1.0f, pullMag) * align * align;
    p /= stretch;
  }

  float r = length(p);
  float edge = 0.86f;
  float aa = max(0.015f, fwidth(r));
  float coverage = 1.0f - smoothstep(edge - aa, edge + aa, r);
  if (coverage <= 0.001f) return half4(0.0h);

  float nr = saturate(r / edge);
  float phase = u.reduced > 0.5f ? 0.0f : (u.time * (1.1f + 2.4f * u.thinking + 1.8f * u.voice));

  // Optical refraction normal on a shallow beveled glass orb.
  float bevel = saturate((nr - 0.78f) / 0.22f);
  float z = sqrt(max(0.001f, 1.0f - 0.72f * nr * nr));
  float3 n = normalize(float3(p * (0.45f + 0.55f * bevel), z));
  float3 refr = refract(float3(0, 0, -1), n, 1.0f / 1.47f);
  float2 sp = p + refr.xy * 0.08f;

  // Two counter-twisting pigment pools (inspired by Skydive's BlossomSurface.metal).
  float active = saturate(max(u.voice, 0.72f * u.thinking));
  float drive = smoothstep(0.02f, 0.70f, u.speech) * u.voice;
  float2 upper = sp - float2(0.14f, -0.34f);
  float2 lower = sp - float2(-0.10f, 0.30f);
  if (u.reduced < 0.5f) {
    float2 s = float2(sin(phase * 0.97f), sin(phase * 0.72f));
    float2 c = float2(cos(phase * 0.97f), cos(phase * 0.72f));
    upper -= active * float2(0.22f * s.x, 0.14f * (1.0f - c.x));
    lower -= active * float2(0.16f * (1.0f - c.y), 0.19f * s.y);
    upper = twistPool(upper, 1.15f * active * s.x);
    lower = twistPool(lower, -1.30f * active * s.y);
  }
  float lightPool = exp2(-2.1f * dot(upper * float2(1.2f, 1.5f), upper * float2(1.2f, 1.5f)));
  float depthPool = exp2(-2.1f * dot(lower * float2(1.5f, 1.4f), lower * float2(1.5f, 1.4f)));
  float current = saturate(0.56f - 0.10f * sp.y + (0.40f + 0.14f * drive) * lightPool - (0.48f + 0.12f * drive) * depthPool);

  // Neutral silver-graphite at rest -> OpenAI/Tandem blue rgb(53, 102, 240) when listening or thinking.
  float3 idleCol = mix(float3(0.28f, 0.30f, 0.35f), float3(0.76f, 0.79f, 0.84f), current);
  float3 blueDeep = float3(0.14f, 0.31f, 0.86f);
  float3 blueBright = float3(0.36f, 0.62f, 1.00f);
  float3 blueCol = mix(blueDeep, blueBright, current);
  float3 body = mix(idleCol, blueCol, saturate(active * 0.92f + 0.25f));

  // Frosted rim shoulder + directional specular caustic glint.
  float frost = smoothstep(0.58f, 0.98f, nr);
  float3 shoulder = mix(float3(0.84f, 0.86f, 0.90f), mix(float3(1.0f), blueBright, 0.45f), active);
  float3 col = mix(body, shoulder, frost * 0.72f);

  float rimBand = smoothstep(0.76f, 0.92f, nr) * (1.0f - smoothstep(0.93f, 1.0f, nr));
  float2 dir = p / max(r, 0.001f);
  float2 glintDir = rotate2D(normalize(float2(-0.55f, -0.83f)), phase * 0.35f);
  float glint = pow(max(0.0f, dot(dir, glintDir)), 4.0f);
  col += float3(1.0f) * rimBand * (0.30f + 0.42f * glint * (0.5f + 0.5f * active + 0.6f * drive));

  // Top-left bevel highlight.
  float bevelLit = max(0.0f, dot(n.xy, float2(-0.5f, -0.86f)));
  col += float3(0.16f) * bevelLit * (1.0f - frost * 0.5f);

  // Subtle white docked cursor dart silhouette inside the orb when the agent cursor is docked.
  if (u.dockedIcon > 0.02f) {
    float2 cp = (p + float2(0.16f, 0.16f)) * 1.95f;
    // Simple SDF-like dart triangle check inside [-0.2..0.8]
    bool inDart = (cp.x >= 0.0f && cp.y >= 0.0f && (cp.x + cp.y) <= 0.78f && cp.y >= cp.x * 0.32f && cp.x >= cp.y * 0.32f);
    if (inDart) {
      col = mix(col, float3(1.0f), 0.82f * u.dockedIcon);
    }
  }

  float alpha = coverage * (0.86f + 0.12f * frost);
  return half4(half3(saturate(col) * alpha), half(alpha));
}
"""

private struct BlossomUniforms {
  var time: Float = 0
  var voice: Float = 0
  var speech: Float = 0
  var thinking: Float = 0
  var pull: SIMD2<Float> = .zero
  var dockedIcon: Float = 1
  var reduced: Float = 0
}

final class BlossomView: NSView, MTKViewDelegate {
  private var mtkView: MTKView?
  private var queue: MTLCommandQueue?
  private var pipeline: MTLRenderPipelineState?
  private var fallbackLayer = CAGradientLayer()

  private var targetVoice: Float = 0
  private var targetSpeech: Float = 0
  private var targetThinking: Float = 0
  private var targetPull: SIMD2<Float> = .zero
  private var targetDocked: Float = 1
  private var uniforms = BlossomUniforms()
  private var lastDraw = CACurrentMediaTime()

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    setupMetal()
  }

  required init?(coder: NSCoder) { fatalError() }

  private func setupMetal() {
    guard let device = MTLCreateSystemDefaultDevice(),
      let cmdQueue = device.makeCommandQueue(),
      let lib = try? device.makeLibrary(source: blossomMetalSource, options: nil),
      let vs = lib.makeFunction(name: "blossomVS"),
      let fs = lib.makeFunction(name: "blossomFS")
    else {
      setupFallback()
      return
    }
    let desc = MTLRenderPipelineDescriptor()
    desc.vertexFunction = vs
    desc.fragmentFunction = fs
    desc.colorAttachments[0].pixelFormat = .bgra8Unorm
    desc.colorAttachments[0].isBlendingEnabled = true
    desc.colorAttachments[0].rgbBlendOperation = .add
    desc.colorAttachments[0].alphaBlendOperation = .add
    desc.colorAttachments[0].sourceRGBBlendFactor = .one
    desc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
    desc.colorAttachments[0].sourceAlphaBlendFactor = .one
    desc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
    guard let state = try? device.makeRenderPipelineState(descriptor: desc) else {
      setupFallback()
      return
    }
    let mv = MTKView(frame: bounds, device: device)
    mv.autoresizingMask = [.width, .height]
    mv.clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
    mv.layer?.isOpaque = false
    mv.enableSetNeedsDisplay = true
    mv.isPaused = true
    mv.preferredFramesPerSecond = 60
    mv.delegate = self
    addSubview(mv)
    self.mtkView = mv
    self.queue = cmdQueue
    self.pipeline = state
    mv.needsDisplay = true
  }

  private func setupFallback() {
    fallbackLayer.colors = [srgb(0x5E9BFF).cgColor, srgb(0x3566F0).cgColor]
    fallbackLayer.cornerRadius = bounds.width / 2
    fallbackLayer.frame = bounds
    layer?.addSublayer(fallbackLayer)
  }

  override func layout() {
    super.layout()
    mtkView?.frame = bounds
    fallbackLayer.frame = bounds
    fallbackLayer.cornerRadius = min(bounds.width, bounds.height) / 2
  }

  func setState(voice: Bool, thinking: Bool, speech: Float) {
    targetVoice = voice ? 1 : 0
    targetThinking = thinking ? 1 : 0
    targetSpeech = speech
    wakeIfNeeded()
  }

  func setCrossing(delta: CGPoint, reveal: Double, active: Bool) {
    if active {
      let scale: Float = 1.0 / 32.0
      targetPull = SIMD2<Float>(
        max(-1, min(1, Float(delta.x) * scale)),
        max(-1, min(1, Float(delta.y) * scale)))
      targetDocked = Float(1.0 - reveal)
    } else {
      targetPull = .zero
      targetDocked = cursorEngine.isShown ? 0 : 1
    }
    wakeIfNeeded()
  }

  private func wakeIfNeeded() {
    guard let mtkView else { return }
    let active = targetVoice > 0.01 || targetThinking > 0.01 || simd_length(targetPull) > 0.01
      || abs(uniforms.voice - targetVoice) > 0.01
      || abs(uniforms.thinking - targetThinking) > 0.01
      || abs(uniforms.dockedIcon - targetDocked) > 0.01
      || simd_length(uniforms.pull - targetPull) > 0.01
    if active {
      if mtkView.isPaused {
        lastDraw = CACurrentMediaTime()
        mtkView.isPaused = false
      }
    } else {
      mtkView.isPaused = true
      mtkView.needsDisplay = true
    }
  }

  func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

  func draw(in view: MTKView) {
    let now = CACurrentMediaTime()
    let dt = Float(max(0.001, min(0.05, now - lastDraw)))
    lastDraw = now

    let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    uniforms.reduced = reduced ? 1 : 0
    if !reduced { uniforms.time += dt }

    let k = min(1.0, dt * 10.0)
    uniforms.voice += (targetVoice - uniforms.voice) * k
    uniforms.thinking += (targetThinking - uniforms.thinking) * k
    uniforms.speech += (targetSpeech - uniforms.speech) * min(1.0, dt * 18.0)
    uniforms.pull += (targetPull - uniforms.pull) * min(1.0, dt * 16.0)
    uniforms.dockedIcon += (targetDocked - uniforms.dockedIcon) * min(1.0, dt * 12.0)

    guard let pipeline, let queue,
      let pass = view.currentRenderPassDescriptor,
      let drawable = view.currentDrawable,
      let cmd = queue.makeCommandBuffer(),
      let enc = cmd.makeRenderCommandEncoder(descriptor: pass)
    else { return }

    enc.setRenderPipelineState(pipeline)
    enc.setFragmentBytes(&uniforms, length: MemoryLayout<BlossomUniforms>.stride, index: 0)
    enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
    enc.endEncoding()
    cmd.present(drawable)
    cmd.commit()

    let settled = targetVoice < 0.01 && targetThinking < 0.01
      && simd_length(targetPull) < 0.01
      && uniforms.voice < 0.01 && uniforms.thinking < 0.01
      && simd_length(uniforms.pull) < 0.01
      && abs(uniforms.dockedIcon - targetDocked) < 0.01
    if settled {
      view.isPaused = true
    }
  }
}
