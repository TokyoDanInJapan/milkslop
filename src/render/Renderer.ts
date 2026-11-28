/**
 * Renders one preset's frame into an output texture (the Visualiser blits or
 * crossfades that to the screen). Mirrors the order in CPlugin::RenderFrame
 * (milkdropfs.cpp:752):
 *
 *   per_frame equations → motion vectors (into the pre-warp source)
 *   → warp blit (warp shader or decay feedback)
 *   → blur passes → custom shapes → custom waves → basic waveform → borders
 *   → composite (comp shader, or no-shader gamma/echo/invert) → swap buffers
 *
 * A preset may supply warp and/or composite shaders. Absent (or on a compile
 * failure) the corresponding no-shader path is used.
 */

import { computeAspect, type Aspect, type WarpParams } from "./warp.ts";
import { FullscreenQuad } from "./gl.ts";
import { FrameBuffers } from "./FrameBuffers.ts";
import { WarpMesh } from "./WarpMesh.ts";
import { Waveform } from "./Waveform.ts";
import { Borders } from "./Borders.ts";
import { MotionVectors } from "./MotionVectors.ts";
import { Composite } from "./Composite.ts";
import { CustomShapes } from "./CustomShapes.ts";
import { CustomWaves } from "./CustomWaves.ts";
import { BlurPasses } from "./BlurPasses.ts";
import { RenderTarget } from "./RenderTarget.ts";
import type { Bands } from "../audio/SoundAnalyser.ts";
import {
  createNoiseTextures,
  disposeNoiseTextures,
  type NoiseTextures,
} from "./NoiseTextures.ts";
import {
  PresetShaderCache,
  type PreparedShader,
  type PresetShader,
} from "../shader/PresetShaders.ts";
import type { ShaderFrameState } from "../shader/bindUniforms.ts";
import {
  FrameInputs,
  type CompiledPreset,
  type EquationError,
} from "../preset/CompiledPreset.ts";
import type { PreparedPreset, ShaderCompileError } from "./PreparedPreset.ts";
import { clamp } from "../util/math.ts";

export type { ShaderCompileError } from "./PreparedPreset.ts";

/** One frame of analysed audio supplied to {@link Renderer.frame}. */
export interface AudioFrame {
  /** averaged mono spectrum (0..1) */
  spectrum: Float32Array;
  /** mono waveform (-1..1) */
  waveform: Float32Array;
  /** per-channel waveform (-1..1) for custom waves */
  waveL: Float32Array;
  waveR: Float32Array;
  /** per-channel spectrum (0..1) for custom waves */
  specL: Float32Array;
  specR: Float32Array;
}

/**
 * GL resources that do not depend on the preset or the render size, shared by
 * every {@link Renderer} on a context (the two crossfade slots).
 */
export interface RenderShared {
  /** Linked preset shaders, reference-counted. */
  shaders: PresetShaderCache;
  /** The engine noise textures. */
  noise: NoiseTextures;
  /** User (image) textures keyed by sampler key. */
  userTextures: Map<string, WebGLTexture>;
  /** Neutral 1×1 white fallback for a declared-but-unprovided user sampler. */
  whiteTex: WebGLTexture;
}

/**
 * Create the resources shared between renderers.
 *
 * @param gl - The WebGL2 context.
 * @param userTextures - The (live) registry of user image textures.
 * @returns The shared resources. Free them with {@link disposeRenderShared}.
 */
export function createRenderShared(
  gl: WebGL2RenderingContext,
  userTextures: Map<string, WebGLTexture> = new Map(),
): RenderShared {
  const noise = createNoiseTextures(gl);
  const whiteTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, whiteTex);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([255, 255, 255, 255]),
  );
  gl.bindTexture(gl.TEXTURE_2D, null);
  return {
    shaders: new PresetShaderCache(gl, noise),
    noise,
    userTextures,
    whiteTex,
  };
}

/**
 * Delete resources made by {@link createRenderShared} (not the user textures,
 * which belong to whoever registered them).
 */
export function disposeRenderShared(
  gl: WebGL2RenderingContext,
  shared: RenderShared,
): void {
  shared.shaders.dispose();
  disposeNoiseTextures(gl, shared.noise);
  gl.deleteTexture(shared.whiteTex);
}

/**
 * The per_frame variables the renderer reads back each frame. Their slots in
 * the preset's variable pool are resolved once per preset (see
 * {@link Renderer.loadPreset}), so a frame reads them by index rather than
 * doing ~70 name lookups.
 */
const FRAME_VARS = [
  "zoom",
  "zoomexp",
  "rot",
  "warp",
  "cx",
  "cy",
  "dx",
  "dy",
  "sx",
  "sy",
  "decay",
  "mv_x",
  "mv_y",
  "mv_dx",
  "mv_dy",
  "mv_l",
  "mv_r",
  "mv_g",
  "mv_b",
  "mv_a",
  "blur1_min",
  "blur2_min",
  "blur3_min",
  "blur1_max",
  "blur2_max",
  "blur3_max",
  "blur1_edge_darken",
  "wave_mode",
  "wave_a",
  "wave_mystery",
  "wave_x",
  "wave_y",
  "wave_r",
  "wave_g",
  "wave_b",
  "wave_brighten",
  "wave_additive",
  "wave_usedots",
  "wave_thick",
  "ob_size",
  "ob_r",
  "ob_g",
  "ob_b",
  "ob_a",
  "ib_size",
  "ib_r",
  "ib_g",
  "ib_b",
  "ib_a",
  "gamma",
  "echo_zoom",
  "echo_alpha",
  "echo_orient",
  "brighten",
  "darken",
  "solarize",
  "invert",
] as const;

/** Position of each {@link FRAME_VARS} name in the resolved slot array. */
const V = Object.fromEntries(FRAME_VARS.map((n, i) => [n, i])) as Record<
  (typeof FRAME_VARS)[number],
  number
>;

/** Renders one preset's frame into an output texture (see the module overview). */
export class Renderer {
  private gl: WebGL2RenderingContext;
  private fb: FrameBuffers;
  private mesh: WarpMesh;
  private wave: Waveform;
  private borders: Borders;
  private motionVectors: MotionVectors;
  private composite: Composite;
  private shapes: CustomShapes;
  private customWaves: CustomWaves;
  private blur: BlurPasses;
  private quad: FullscreenQuad;
  private output: RenderTarget;

  private shared: RenderShared;
  private ownsShared: boolean;
  private preset: CompiledPreset | null = null;
  private _shaderErrors: ShaderCompileError[] = [];
  private compShader: PresetShader | null = null;
  private warpShader: PresetShader | null = null;
  // highest blur level either shader samples: only those are generated
  private blurLevels = 0;
  private randPreset = new Float32Array(4);
  // per-preset random phase offsets for the animated hue_shader corner colours
  private hueOffsets: [number, number, number, number] = [0, 0, 0, 0];
  private aspect: Aspect;
  private texW: number;
  private texH: number;
  private frameNo = 0;
  private time = 0;
  private presetStart = 0;
  private presetDuration = 30;
  // Smoothed frames-per-second reported to preset equations and the `fps`
  // shader uniform (MilkDrop's GetFps()). Supplied by the host each frame.
  // Presets normalise per-frame rates against it, so a stale/constant value
  // makes them misbehave whenever the real rate isn't 60.
  private fps = 60;

  // --- per-frame scratch, reused so a frame allocates next to nothing ---
  private inputs = new FrameInputs();
  // slots of FRAME_VARS in the current preset's per_frame pool
  private varSlots: Int32Array = new Int32Array(FRAME_VARS.length);
  // the per_frame pool's backing array, captured after per_frame has run
  private varBuf: Float64Array = new Float64Array(0);
  private shaderState: ShaderFrameState;

  /**
   * Build the full render pipeline at `texW`×`texH` internal resolution.
   *
   * @param gl - The WebGL2 context to render with.
   * @param texW - Internal render-target width in pixels.
   * @param texH - Internal render-target height in pixels.
   * @param shared - Resources shared with other renderers on this context.
   *   Omit for a standalone renderer, which then creates (and owns) its own.
   */
  constructor(
    gl: WebGL2RenderingContext,
    texW: number,
    texH: number,
    shared?: RenderShared,
  ) {
    this.gl = gl;
    this.ownsShared = shared === undefined;
    this.shared = shared ?? createRenderShared(gl);
    this.texW = texW;
    this.texH = texH;
    this.aspect = computeAspect(texW, texH);
    this.fb = new FrameBuffers(gl, texW, texH);
    this.fb.clear();
    this.mesh = new WarpMesh(gl);
    this.mesh.rebuild(this.aspect);
    this.wave = new Waveform(gl);
    this.borders = new Borders(gl);
    this.motionVectors = new MotionVectors(gl);
    this.composite = new Composite(gl);
    this.shapes = new CustomShapes(gl);
    this.customWaves = new CustomWaves(gl);
    this.blur = new BlurPasses(gl, texW, texH, this.shared.whiteTex);
    this.quad = new FullscreenQuad(gl);
    this.output = new RenderTarget(gl, texW, texH);
    this.output.clear();

    const white = this.shared.whiteTex;
    this.shaderState = {
      time: 0,
      fps: 60,
      frame: 0,
      progress: 0,
      bass: 0,
      mid: 0,
      treb: 0,
      bassAtt: 0,
      midAtt: 0,
      trebAtt: 0,
      texW,
      texH,
      aspectX: 1,
      aspectY: 1,
      decay: 1,
      randFrame: new Float32Array(4),
      randPreset: this.randPreset,
      hueCorners: new Float32Array(12),
      q: new Float64Array(32),
      mainTex: white,
      blur1: white,
      blur2: white,
      blur3: white,
      userTextures: this.shared.userTextures,
      whiteTex: white,
    };
  }

  /** The composited frame (the Visualiser blits/crossfades this to screen). */
  get outputTexture(): WebGLTexture {
    return this.output.tex;
  }

  /**
   * Shader stages of the current preset that failed to compile (and so fell back
   * to a no-shader path). Empty when the preset's shaders all compiled. Refreshed
   * by every {@link loadPreset} call.
   */
  get shaderErrors(): readonly ShaderCompileError[] {
    return this._shaderErrors;
  }

  /**
   * Equation blocks of the current preset that failed to compile (and are
   * skipped). Empty when all compiled, or when no preset is loaded.
   */
  get equationErrors(): readonly EquationError[] {
    return this.preset?.errors ?? [];
  }

  /**
   * Start compiling a prepared preset's shaders in the background, so a later
   * {@link loadPreset} of it does not wait for the driver.
   */
  prewarm(prepared: PreparedPreset): void {
    if (prepared.comp) this.shared.shaders.prewarm(prepared.comp);
    if (prepared.warp) this.shared.shaders.prewarm(prepared.warp);
  }

  /**
   * Switch to a new preset: link its shaders, reset random/hue state, refresh
   * {@link shaderErrors}, and run its `per_frame_init` code.
   *
   * @remarks
   * The new shaders are acquired before anything is replaced. A stage that
   * fails to compile falls back to its no-shader path (and is reported), so a
   * load always leaves the renderer in a consistent state.
   *
   * @param prepared - The preset, from `preparePreset`. Its compiled equations
   *   carry state, so each prepared preset goes to one renderer only.
   * @param duration - Intended on-screen lifetime in seconds (drives `progress`).
   */
  loadPreset(prepared: PreparedPreset, duration = 30): void {
    const errors = [...prepared.shaderErrors];
    const comp = this.acquire(prepared.comp, "comp", errors);
    const warp = this.acquire(prepared.warp, "warp", errors);

    // commit: release what the outgoing preset held, install the new
    this.releaseShaders();
    this.compShader = comp;
    this.warpShader = warp;
    this.mesh.setWarpShader(warp);
    this._shaderErrors = errors;
    this.blurLevels = Math.max(
      comp?.binding.blurLevels ?? 0,
      warp?.binding.blurLevels ?? 0,
    );
    // A warp shader reads the previous frame's blur before this frame has
    // generated any. Blur used to be generated every frame, so that was always
    // there. Now a level may be newly needed (blank) or left over from an
    // older preset, so bring the levels up to date from the retained feedback.
    const warpBlur = warp?.binding.blurLevels ?? 0;
    if (warpBlur > 0) this.blur.generate(this.fb.sourceTexture, warpBlur);

    const preset = prepared.compiled;
    this.preset = preset;
    this.frameNo = 0;
    this.presetStart = this.time;
    this.presetDuration = duration;
    for (let i = 0; i < 4; i++) this.randPreset[i] = Math.random();
    // Per-preset random phase offsets for the animated hue_shader corner colours,
    // 1:1 with MilkDrop 2 (plugin.cpp:7410-7413: m_fRandStart[i] =
    // (warand() % {64841,53751,42661,31571}) * 0.01). [0] is generated for parity
    // but unused by the corner formulas (MilkDrop seeds corners from [3],[1],[2]).
    this.hueOffsets = [
      Math.floor(Math.random() * 64841) * 0.01,
      Math.floor(Math.random() * 53751) * 0.01,
      Math.floor(Math.random() * 42661) * 0.01,
      Math.floor(Math.random() * 31571) * 0.01,
    ];

    this.varSlots = preset.ctx.vars.indices(FRAME_VARS);
    preset.globals.beginFrame();
    this.fillInputs(null);
    preset.runInit(this.inputs);
  }

  /** Link one shader stage, recording a failure and returning `null` for it. */
  private acquire(
    shader: PreparedShader | null,
    stage: "warp" | "comp",
    errors: ShaderCompileError[],
  ): PresetShader | null {
    if (!shader) return null;
    try {
      return this.shared.shaders.acquire(shader);
    } catch (err) {
      console.warn(
        `${stage} shader compile failed; using the no-shader path:`,
        err,
      );
      errors.push({ stage, message: String(err) });
      return null;
    }
  }

  private releaseShaders(): void {
    if (this.compShader) this.shared.shaders.release(this.compShader);
    if (this.warpShader) this.shared.shaders.release(this.warpShader);
    this.compShader = null;
    this.warpShader = null;
    this.mesh.setWarpShader(null);
  }

  /** Resize the internal render targets and rebuild the warp mesh; no-op if unchanged. */
  resize(texW: number, texH: number): void {
    if (texW === this.texW && texH === this.texH) return;
    this.texW = texW;
    this.texH = texH;
    this.aspect = computeAspect(texW, texH);
    this.fb.resize(texW, texH);
    this.mesh.rebuild(this.aspect);
    this.blur.resize(texW, texH);
    this.output.resize(texW, texH);
  }

  /**
   * Refresh the host inputs for this frame.
   *
   * @param b - The analysed bands, or `null` to zero them (preset init).
   */
  private fillInputs(b: Bands | null): void {
    const v = this.inputs.values;
    // order: FRAME_INPUT_NAMES
    v[0] = this.time - this.presetStart;
    v[1] = this.frameNo;
    v[2] = this.fps;
    v[3] = this.progress();
    v[4] = this.mesh.gridX;
    v[5] = this.mesh.gridY;
    v[6] = this.texW;
    v[7] = this.texH;
    v[8] = this.aspect.invAspectX;
    v[9] = this.aspect.invAspectY;
    v[10] = b ? b.bass : 0;
    v[11] = b ? b.mid : 0;
    v[12] = b ? b.treb : 0;
    v[13] = b ? b.bassAtt : 0;
    v[14] = b ? b.midAtt : 0;
    v[15] = b ? b.trebAtt : 0;
  }

  /** Fraction (0..1) of the preset's intended lifetime that has elapsed. */
  private progress(): number {
    return this.presetDuration > 0
      ? Math.min(1, (this.time - this.presetStart) / this.presetDuration)
      : 0;
  }

  /** The per_frame variable at {@link V} position `i`, after per_frame ran. */
  private val(i: number): number {
    return this.varBuf[this.varSlots[i]!]!;
  }

  /**
   * Render one frame.
   *
   * @param audio - This frame's waveform/spectrum data.
   * @param bands - This frame's analysed bass/mid/treb (see `SoundAnalyser`).
   * @param dt - Elapsed time since the previous frame, in seconds.
   * @param fps - Smoothed frame rate the host is achieving. Surfaced to preset
   *   equations and the `fps` shader uniform. Defaults to the previous value.
   */
  frame(audio: AudioFrame, bands: Bands, dt: number, fps = this.fps): void {
    this.time += dt;
    if (fps > 0 && Number.isFinite(fps)) this.fps = fps;
    const preset = this.preset;
    if (!preset) {
      this.output.clear();
      return;
    }

    // refill the shared loop allowance for this frame's equation code
    preset.globals.beginFrame();
    this.fillInputs(bands);
    const inputs = this.inputs;

    // 1. per_frame equations
    const ctx = preset.runPerFrame(inputs);
    this.varBuf = ctx.vars.buf;

    // mirror the read-only inputs into the per_pixel context, and bridge q-vars
    preset.prepPerPixelFrame(inputs);

    const motion: WarpParams = {
      zoom: this.val(V.zoom),
      zoomExp: this.val(V.zoomexp),
      rot: this.val(V.rot),
      warp: this.val(V.warp),
      cx: this.val(V.cx),
      cy: this.val(V.cy),
      dx: this.val(V.dx),
      dy: this.val(V.dy),
      sx: this.val(V.sx),
      sy: this.val(V.sy),
    };
    const decay = clamp(this.val(V.decay), 0, 1);
    const mainQ = preset.mainQ();
    const vals = preset.state.vals;

    // motion vectors into the previous frame (the original's
    // DrawMotionVectors → VS0), traced through last frame's warp UVs so the
    // warp below picks them up immediately
    if (this.val(V.mv_a) >= 0.001) {
      this.fb.bindSource();
      this.motionVectors.render(
        {
          mvX: this.val(V.mv_x),
          mvY: this.val(V.mv_y),
          mvDx: this.val(V.mv_dx),
          mvDy: this.val(V.mv_dy),
          mvL: this.val(V.mv_l),
          r: clamp(this.val(V.mv_r), 0, 1),
          g: clamp(this.val(V.mv_g), 0, 1),
          b: clamp(this.val(V.mv_b), 0, 1),
          a: clamp(this.val(V.mv_a), 0, 1),
        },
        this.mesh.gridX,
        this.mesh.gridY,
        this.mesh.vertexData,
        this.texW,
      );
    }

    // 2. warp blit: sample previous frame → write to target. A warp shader (if
    //    present) samples the previous frame + its one-frame-old blur textures.
    this.fb.bindTarget();
    this.mesh.render(
      preset,
      motion,
      {
        time: this.time - this.presetStart,
        warpAnimSpeed: vals.warp_anim_speed ?? 1,
        warpScale: vals.warp_scale ?? 1,
        texSizeX: this.texW,
        texSizeY: this.texH,
      },
      this.aspect,
      this.fb.sourceTexture,
      decay,
      this.warpShader
        ? this.fillShaderState(
            this.fb.sourceTexture,
            bands,
            mainQ,
            decay,
            false,
          )
        : undefined,
    );

    // 3. blur passes from the warped frame (before shapes/waves), so comp/warp
    //    shaders can sample GetBlur1/2/3. Only the levels they sample are made.
    if (this.blurLevels > 0) {
      this.blur.generate(this.fb.targetTexture, this.blurLevels, {
        mins: [
          this.val(V.blur1_min),
          this.val(V.blur2_min),
          this.val(V.blur3_min),
        ],
        maxs: [
          this.val(V.blur1_max),
          this.val(V.blur2_max),
          this.val(V.blur3_max),
        ],
        edgeDarken: clamp(this.val(V.blur1_edge_darken), 0, 1),
      });
      this.fb.bindTarget();
    }

    // 4. custom shapes (first, so waves draw over them), then custom waves
    this.shapes.render(
      preset,
      mainQ,
      inputs,
      this.aspect,
      this.texW,
      this.texH,
      this.fb.sourceTexture, // textured shapes sample the previous frame (VS0)
    );
    this.customWaves.render(
      preset,
      mainQ,
      inputs,
      audio,
      vals.wave_scale ?? 1,
      this.aspect,
      this.texW,
      this.texH,
    );

    // 4. basic waveform overlay (into the same target) - full DrawWave port
    this.wave.render(
      audio.waveL,
      audio.waveR,
      {
        mode: this.val(V.wave_mode),
        alpha: this.val(V.wave_a),
        mystery: this.val(V.wave_mystery),
        x: this.val(V.wave_x),
        y: this.val(V.wave_y),
        r: this.val(V.wave_r),
        g: this.val(V.wave_g),
        b: this.val(V.wave_b),
        scale: vals.wave_scale ?? 1,
        modByVolume: (vals.wave_mod_alpha_by_volume ?? 0) > 0.5,
        modAlphaStart: vals.wave_mod_alpha_start ?? 0.75,
        modAlphaEnd: vals.wave_mod_alpha_end ?? 0.95,
        vol: (bands.bass + bands.mid + bands.treb) / 3,
        treb: bands.treb,
        time: this.time,
        blending: false,
        brighten: this.val(V.wave_brighten) > 0.5,
        additive: this.val(V.wave_additive) > 0.5,
        dots: this.val(V.wave_usedots) > 0.5,
        thick: this.val(V.wave_thick) > 0.5,
      },
      this.aspect,
      this.texW,
      this.texH,
    );

    // darken-center fan + borders (outer then inner) into the same target -
    // the tail of DrawSprites in the original, so they feed back through the warp
    if ((vals.darken_center ?? 0) > 0.5)
      this.borders.renderDarkenCenter(this.aspect.aspectY);
    this.borders.render({
      obSize: this.val(V.ob_size),
      obR: clamp(this.val(V.ob_r), 0, 1),
      obG: clamp(this.val(V.ob_g), 0, 1),
      obB: clamp(this.val(V.ob_b), 0, 1),
      obA: clamp(this.val(V.ob_a), 0, 1),
      ibSize: this.val(V.ib_size),
      ibR: clamp(this.val(V.ib_r), 0, 1),
      ibG: clamp(this.val(V.ib_g), 0, 1),
      ibB: clamp(this.val(V.ib_b), 0, 1),
      ibA: clamp(this.val(V.ib_a), 0, 1),
    });

    // 5. composite into the output texture - shader path if the preset has one
    this.output.bind();
    if (this.compShader) {
      this.compShader.program.use();
      this.compShader.binding.bind(
        this.fillShaderState(this.fb.targetTexture, bands, mainQ, decay, true),
      );
      this.gl.disable(this.gl.BLEND);
      this.quad.draw();
    } else {
      this.composite.render(this.fb.targetTexture, {
        gamma: clamp(this.val(V.gamma), 0, 8),
        echoZoom: this.val(V.echo_zoom),
        echoAlpha: clamp(this.val(V.echo_alpha), 0, 1),
        echoOrient: Math.round(this.val(V.echo_orient)) & 3,
        brighten: this.val(V.brighten) > 0.5,
        darken: this.val(V.darken) > 0.5,
        solarize: this.val(V.solarize) > 0.5,
        invert: this.val(V.invert) > 0.5,
      });
    }

    // 5. swap feedback buffers
    this.fb.swap();
    this.frameNo++;
  }

  /**
   * Refresh the reused shader state for one pass.
   *
   * @param comp - Whether this is the composite pass (the only one that reads
   *   the hue corners).
   */
  private fillShaderState(
    mainTex: WebGLTexture,
    b: Bands,
    q: Float64Array,
    decay: number,
    comp: boolean,
  ): ShaderFrameState {
    const s = this.shaderState;
    const elapsed = this.time - this.presetStart;
    s.time = elapsed;
    s.fps = this.fps;
    s.frame = this.frameNo;
    s.progress = this.progress();
    s.bass = b.bass;
    s.mid = b.mid;
    s.treb = b.treb;
    s.bassAtt = b.bassAtt;
    s.midAtt = b.midAtt;
    s.trebAtt = b.trebAtt;
    s.texW = this.texW;
    s.texH = this.texH;
    s.aspectX = this.aspect.invAspectX;
    s.aspectY = this.aspect.invAspectY;
    s.decay = decay;
    // drawn afresh for each pass, as before
    const rand = s.randFrame as Float32Array;
    for (let i = 0; i < 4; i++) rand[i] = Math.random();
    if (comp) this.hueCorners(elapsed, s.hueCorners as Float32Array);
    s.q = q;
    s.mainTex = mainTex;
    s.blur1 = this.blur.texture(1);
    s.blur2 = this.blur.texture(2);
    s.blur3 = this.blur.texture(3);
    return s;
  }

  /**
   * The four animated corner colours for the composite `hue_shader`, 1:1 with
   * MilkDrop 2 (`milkdropfs.cpp:4129-4131`, the `shade[i]` per-frame calc): each
   * corner is a triple of slow sinusoids - phase-seeded by the per-preset {@link hueOffsets}
   * - normalised by its max channel then lifted into `[0.5, 1]`. Written flat as
   * four RGB triples (length 12) for the `hue_shader_corners[4]` uniform. The comp
   * shader bilinearly interpolates them across the screen.
   *
   * @param time - Seconds since the preset loaded.
   * @param out - Receives 12 floats: corner0 rgb … corner3 rgb.
   */
  private hueCorners(time: number, out: Float32Array): void {
    const o = this.hueOffsets;
    for (let i = 0; i < 4; i++) {
      const r = 0.6 + 0.3 * Math.sin(time * 30 * 0.0143 + 3 + i * 21 + o[3]);
      const g = 0.6 + 0.3 * Math.sin(time * 30 * 0.0107 + 1 + i * 13 + o[1]);
      const b = 0.6 + 0.3 * Math.sin(time * 30 * 0.0129 + 6 + i * 9 + o[2]);
      const mx = Math.max(r, g, b);
      out[i * 3] = 0.5 + 0.5 * (r / mx);
      out[i * 3 + 1] = 0.5 + 0.5 * (g / mx);
      out[i * 3 + 2] = 0.5 + 0.5 * (b / mx);
    }
  }

  /**
   * Delete every GL resource this renderer owns and release its shaders. The
   * renderer must not be used afterwards.
   */
  dispose(): void {
    this.releaseShaders();
    this.preset = null;
    this.fb.dispose();
    this.mesh.dispose();
    this.wave.dispose();
    this.borders.dispose();
    this.motionVectors.dispose();
    this.composite.dispose();
    this.shapes.dispose();
    this.customWaves.dispose();
    this.blur.dispose();
    this.quad.dispose();
    this.output.dispose();
    if (this.ownsShared) disposeRenderShared(this.gl, this.shared);
  }
}
