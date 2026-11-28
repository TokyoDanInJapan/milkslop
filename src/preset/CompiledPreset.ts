/**
 * Compiles a parsed PresetState's equation blocks into runnable EEL programs.
 *
 * The main preset blocks (per_frame_init / per_frame / per_pixel) share one
 * EelContext so variables flow between them (q1..q32, user vars). Each enabled
 * custom wave/shape gets its own context(s). Full frame orchestration - loading
 * var_pf_* inputs, the q/t handoff, running per_pixel per grid vertex - lives in
 * the renderer. This class is the compile-and-run substrate.
 */

import { EelContext, EelProgram, Globals } from "../eel/index.ts";
import type { CustomShape, CustomWave, PresetState } from "./types.ts";
import { constants } from "../config.ts";

const NUM_Q_VARS = constants.eel.numQVars;
const NUM_T_VARS = constants.eel.numTVars;

/** `["q1", … "q32"]`, built once so the hot paths never format a name. */
const Q_NAMES: readonly string[] = Array.from(
  { length: NUM_Q_VARS },
  (_, i) => `q${i + 1}`,
);
/** `["t1", … "t8"]`, built once. */
const T_NAMES: readonly string[] = Array.from(
  { length: NUM_T_VARS },
  (_, i) => `t${i + 1}`,
);

/**
 * The read-only values the host supplies to every equation block each frame,
 * in the order {@link FrameInputs.values} stores them.
 */
export const FRAME_INPUT_NAMES = [
  "time",
  "frame",
  "fps",
  "progress",
  "meshx",
  "meshy",
  "pixelsx",
  "pixelsy",
  "aspectx",
  "aspecty",
  "bass",
  "mid",
  "treb",
  "bass_att",
  "mid_att",
  "treb_att",
] as const;

/** One of the host-supplied per-frame input variables. */
export type FrameInputName = (typeof FRAME_INPUT_NAMES)[number];

const INPUT_INDEX = new Map<string, number>(
  FRAME_INPUT_NAMES.map((n, i) => [n, i]),
);

/**
 * One frame's host inputs as a flat array, reused from frame to frame.
 *
 * @remarks
 * The renderer hands the same inputs to the main equations, the per-pixel
 * context, and every custom wave and shape instance. As a plain object that
 * meant an `Object.entries` walk and a name lookup per value per context per
 * frame. Stored positionally, each context copies them by cached slot index.
 */
export class FrameInputs {
  /** The values, indexed like {@link FRAME_INPUT_NAMES}. */
  readonly values = new Float64Array(FRAME_INPUT_NAMES.length);

  /** Set one input by name. */
  set(name: FrameInputName, value: number): void {
    this.values[INPUT_INDEX.get(name)!] = value;
  }

  /**
   * Read one input by name.
   *
   * @returns The current value.
   */
  get(name: FrameInputName): number {
    return this.values[INPUT_INDEX.get(name)!]!;
  }
}

/**
 * Per-frame inputs in either form: the reusable {@link FrameInputs} the
 * renderer uses, or a plain name→value record (convenient in tests and tools).
 */
export type Inputs = FrameInputs | Record<string, number>;

/** An equation block that failed to compile (and so does not run). */
export interface EquationError {
  /** Which block, for example `per_frame` or `wave 2 per_point`. */
  block: string;
  /** The compile error message. */
  message: string;
}

/**
 * The q/t/input slot indices of one {@link EelContext}, resolved once.
 *
 * @remarks
 * `seedQ`/`seedT` run once per custom wave and once per *shape instance* every
 * frame. Resolving 40 names each time (and formatting the name strings) was
 * pure overhead, since the indices never change for a given pool.
 */
class QtSlots {
  readonly q: Int32Array;
  readonly t: Int32Array;
  readonly inputs: Int32Array;
  constructor(ctx: EelContext) {
    this.q = ctx.vars.indices(Q_NAMES);
    this.t = ctx.vars.indices(T_NAMES);
    this.inputs = ctx.vars.indices(FRAME_INPUT_NAMES);
  }
}

/**
 * Compile one equation block, or return `null` when it is empty **or fails to
 * compile** - a failure is recorded in `errors` so one bad block does not sink
 * the whole preset.
 */
function compileOrNull(
  ctx: EelContext,
  code: string,
  block: string,
  errors: EquationError[],
): EelProgram | null {
  if (code.trim().length === 0) return null;
  try {
    return ctx.compile(code);
  } catch (err) {
    errors.push({
      block,
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function seedQ(dst: EelContext, slots: QtSlots, q: Float64Array): void {
  const buf = dst.vars.buf;
  for (let i = 0; i < NUM_Q_VARS; i++) buf[slots.q[i]!] = q[i]!;
}
function seedT(dst: EelContext, slots: QtSlots, t: Float64Array): void {
  const buf = dst.vars.buf;
  for (let i = 0; i < NUM_T_VARS; i++) buf[slots.t[i]!] = t[i]!;
}
function captureT(src: EelContext, slots: QtSlots): Float64Array<ArrayBuffer> {
  const out = new Float64Array(NUM_T_VARS);
  const buf = src.vars.buf;
  for (let i = 0; i < NUM_T_VARS; i++) out[i] = buf[slots.t[i]!]!;
  return out;
}
function setInputs(ctx: EelContext, slots: QtSlots, inputs: Inputs): void {
  if (inputs instanceof FrameInputs) {
    const buf = ctx.vars.buf;
    const values = inputs.values;
    const s = slots.inputs;
    for (let i = 0; i < s.length; i++) buf[s[i]!] = values[i]!;
    return;
  }
  for (const [k, v] of Object.entries(inputs)) ctx.vars.set(k.toLowerCase(), v);
}

/** Per-frame variables a custom wave seeds from its spec, in slot order. */
const WAVE_FRAME_VARS = ["r", "g", "b", "a", "samples"] as const;

/**
 * Variables exchanged with a custom shape's `per_frame` block, in slot order.
 * {@link CompiledShape.runPerFrame} indexes these positionally.
 */
const SHAPE_VARS = [
  "x",
  "y",
  "rad",
  "ang",
  "tex_zoom",
  "tex_ang",
  "sides",
  "additive",
  "textured",
  "instances",
  "instance",
  "thick",
  "r",
  "g",
  "b",
  "a",
  "r2",
  "g2",
  "b2",
  "a2",
  "border_r",
  "border_g",
  "border_b",
  "border_a",
] as const;

/**
 * Variables exchanged with a custom wave's `per_point` block, in slot order:
 * 0-2 are inputs only, 3-8 are seeded then read back.
 * {@link CompiledWave.runPerPoint} indexes these positionally.
 */
const PP_POINT_VARS = [
  "sample",
  "value1",
  "value2",
  "x",
  "y",
  "r",
  "g",
  "b",
  "a",
] as const;

/** Per-frame wave properties resolved before iterating its points. */
export interface WaveBaseProps {
  samples: number;
  r: number;
  g: number;
  b: number;
  a: number;
  spectrum: boolean;
  useDots: boolean;
  thick: boolean;
  additive: boolean;
  smoothing: number;
  scaling: number;
  sep: number;
}
/** Per-point wave outputs (position + colour) after `per_point` runs. */
export interface WavePointProps {
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * A compiled custom wave. `init` + `per_frame` share one context; `per_point`
 * has its own, with q-vars and t-vars bridged across each frame.
 */
export class CompiledWave {
  ctx: EelContext;
  ppCtx: EelContext;
  init: EelProgram | null;
  perFrame: EelProgram | null;
  perPoint: EelProgram | null;
  private tAfterInit = new Float64Array(NUM_T_VARS);
  private slots: QtSlots;
  private ppSlots: QtSlots;
  // per_point inputs (0-5) and outputs (2-7). See PP_POINT_VARS
  private ppPointSlots: Int32Array;
  // reused per-point result: filled and consumed within one loop iteration
  private point: WavePointProps = { x: 0, y: 0, r: 0, g: 0, b: 0, a: 0 };

  // slots of WAVE_FRAME_VARS in the per_frame pool
  private frameSlots: Int32Array;
  // reused per-frame result (see runPerFrame)
  private base: WaveBaseProps;

  /**
   * Compile a custom wave's blocks.
   *
   * @param spec - The parsed wave.
   * @param globals - Globals shared with the rest of the preset.
   * @param errors - Receives any block that fails to compile.
   * @param label - Prefix naming this wave in error reports.
   */
  constructor(
    public spec: CustomWave,
    globals: Globals,
    errors: EquationError[] = [],
    label = "wave",
  ) {
    this.ctx = new EelContext(globals);
    this.ppCtx = new EelContext(globals);
    this.init = compileOrNull(this.ctx, spec.initCode, `${label} init`, errors);
    this.perFrame = compileOrNull(
      this.ctx,
      spec.perFrameCode,
      `${label} per_frame`,
      errors,
    );
    this.perPoint = compileOrNull(
      this.ppCtx,
      spec.perPointCode,
      `${label} per_point`,
      errors,
    );
    this.slots = new QtSlots(this.ctx);
    this.ppSlots = new QtSlots(this.ppCtx);
    this.ppPointSlots = this.ppCtx.vars.indices(PP_POINT_VARS);
    this.frameSlots = this.ctx.vars.indices(WAVE_FRAME_VARS);
    this.base = {
      samples: 0,
      r: 0,
      g: 0,
      b: 0,
      a: 0,
      spectrum: spec.spectrum,
      useDots: spec.useDots,
      thick: spec.drawThick,
      additive: spec.additive,
      smoothing: spec.smoothing,
      scaling: spec.scaling,
      sep: spec.sep,
    };
  }

  /** Run this wave's init code once and snapshot its t-variables. */
  runInit(): void {
    this.init?.run();
    this.tAfterInit = captureT(this.ctx, this.slots);
  }

  /**
   * Run per_frame; returns the base draw props and bridges q/t to per_point.
   *
   * @remarks
   * Returns a **reused** object, refreshed on each call.
   */
  runPerFrame(mainQ: Float64Array, inputs: Inputs): WaveBaseProps {
    const s = this.spec;
    const f = this.frameSlots;
    seedQ(this.ctx, this.slots, mainQ);
    seedT(this.ctx, this.slots, this.tAfterInit);
    let buf = this.ctx.vars.buf;
    buf[f[0]!] = s.r;
    buf[f[1]!] = s.g;
    buf[f[2]!] = s.b;
    buf[f[3]!] = s.a;
    buf[f[4]!] = s.samples;
    setInputs(this.ctx, this.slots, inputs);
    this.perFrame?.run();

    // bridge q (constant) + t to per_point context
    seedQ(this.ppCtx, this.ppSlots, mainQ);
    setInputs(this.ppCtx, this.ppSlots, inputs);
    // read both arrays only now: a record-form input may have grown a pool
    buf = this.ctx.vars.buf;
    const dst = this.ppCtx.vars.buf;
    for (let i = 0; i < NUM_T_VARS; i++)
      dst[this.ppSlots.t[i]!] = buf[this.slots.t[i]!]!;

    const base = this.base;
    base.r = buf[f[0]!]!;
    base.g = buf[f[1]!]!;
    base.b = buf[f[2]!]!;
    base.a = buf[f[3]!]!;
    base.samples = Math.min(512, Math.round(buf[f[4]!]!));
    return base;
  }

  /**
   * Run per_point for one sample. Sample/value1/value2 in, position+colour out.
   *
   * @remarks
   * Runs up to 512 times per wave per frame, so it touches the variable pool by
   * cached slot index and returns a **reused** object. Read the fields (or copy
   * them) before the next call - the caller in `CustomWaves` writes them
   * straight into its vertex buffer.
   *
   * @param sample - Normalised position along the wave, 0..1.
   * @param value1 - First channel's sample at this point.
   * @param value2 - Second channel's sample at this point.
   * @param base - The per-frame base properties from {@link runPerFrame}.
   * @returns The point's position and colour (reused between calls).
   */
  runPerPoint(
    sample: number,
    value1: number,
    value2: number,
    base: WaveBaseProps,
  ): WavePointProps {
    const s = this.ppPointSlots;
    const buf = this.ppCtx.vars.buf;
    buf[s[0]!] = sample;
    buf[s[1]!] = value1;
    buf[s[2]!] = value2;
    buf[s[3]!] = 0.5 + value1;
    buf[s[4]!] = 0.5 + value2;
    buf[s[5]!] = base.r;
    buf[s[6]!] = base.g;
    buf[s[7]!] = base.b;
    buf[s[8]!] = base.a;

    this.perPoint?.run();

    // re-read: per_point code touching a new variable grows (and reassigns) buf
    const after = this.ppCtx.vars.buf;
    const out = this.point;
    out.x = after[s[3]!]!;
    out.y = after[s[4]!]!;
    out.r = after[s[5]!]!;
    out.g = after[s[6]!]!;
    out.b = after[s[7]!]!;
    out.a = after[s[8]!]!;
    return out;
  }
}

/** Resolved per-instance shape properties produced by `per_frame`. */
export interface ShapeDrawProps {
  x: number;
  y: number;
  rad: number;
  ang: number;
  sides: number;
  r: number;
  g: number;
  b: number;
  a: number;
  r2: number;
  g2: number;
  b2: number;
  a2: number;
  borderR: number;
  borderG: number;
  borderB: number;
  borderA: number;
  additive: boolean;
  thick: boolean;
  textured: boolean;
  texAng: number;
  texZoom: number;
}

/** A compiled custom shape. `init` + `per_frame` share a single context. */
export class CompiledShape {
  ctx: EelContext;
  init: EelProgram | null;
  perFrame: EelProgram | null;
  private tAfterInit = new Float64Array(NUM_T_VARS);
  private slots: QtSlots;

  private varSlots: Int32Array;
  // reused per-instance result (see runPerFrame)
  private props: ShapeDrawProps = {
    x: 0,
    y: 0,
    rad: 0,
    ang: 0,
    sides: 3,
    r: 0,
    g: 0,
    b: 0,
    a: 0,
    r2: 0,
    g2: 0,
    b2: 0,
    a2: 0,
    borderR: 0,
    borderG: 0,
    borderB: 0,
    borderA: 0,
    additive: false,
    thick: false,
    textured: false,
    texAng: 0,
    texZoom: 1,
  };

  /**
   * Compile a custom shape's blocks.
   *
   * @param spec - The parsed shape.
   * @param globals - Globals shared with the rest of the preset.
   * @param errors - Receives any block that fails to compile.
   * @param label - Prefix naming this shape in error reports.
   */
  constructor(
    public spec: CustomShape,
    globals: Globals,
    errors: EquationError[] = [],
    label = "shape",
  ) {
    this.ctx = new EelContext(globals);
    this.init = compileOrNull(this.ctx, spec.initCode, `${label} init`, errors);
    this.perFrame = compileOrNull(
      this.ctx,
      spec.perFrameCode,
      `${label} per_frame`,
      errors,
    );
    this.slots = new QtSlots(this.ctx);
    this.varSlots = this.ctx.vars.indices(SHAPE_VARS);
  }

  /** Run this shape's init code once and snapshot its t-variables. */
  runInit(): void {
    this.init?.run();
    this.tAfterInit = captureT(this.ctx, this.slots);
  }

  /**
   * Run per_frame for one instance; returns the resolved draw properties.
   *
   * @remarks
   * Runs once per shape *instance* per frame (up to 1024 each), so it touches
   * the variable pool by cached slot index and returns a **reused** object.
   * Read the fields (or copy them) before the next call.
   */
  runPerFrame(
    instance: number,
    mainQ: Float64Array,
    inputs: Inputs,
  ): ShapeDrawProps {
    const s = this.spec;
    const v = this.varSlots;
    seedQ(this.ctx, this.slots, mainQ);
    seedT(this.ctx, this.slots, this.tAfterInit);
    let buf = this.ctx.vars.buf;
    buf[v[0]!] = s.x;
    buf[v[1]!] = s.y;
    buf[v[2]!] = s.rad;
    buf[v[3]!] = s.ang;
    buf[v[4]!] = s.texZoom;
    buf[v[5]!] = s.texAng;
    buf[v[6]!] = s.sides;
    buf[v[7]!] = s.additive ? 1 : 0;
    buf[v[8]!] = s.textured ? 1 : 0;
    buf[v[9]!] = s.instances;
    buf[v[10]!] = instance;
    buf[v[11]!] = s.thickOutline ? 1 : 0;
    buf[v[12]!] = s.r;
    buf[v[13]!] = s.g;
    buf[v[14]!] = s.b;
    buf[v[15]!] = s.a;
    buf[v[16]!] = s.r2;
    buf[v[17]!] = s.g2;
    buf[v[18]!] = s.b2;
    buf[v[19]!] = s.a2;
    buf[v[20]!] = s.borderR;
    buf[v[21]!] = s.borderG;
    buf[v[22]!] = s.borderB;
    buf[v[23]!] = s.borderA;
    setInputs(this.ctx, this.slots, inputs);
    this.perFrame?.run();

    // re-read: a record-form input may have grown (and reassigned) the pool
    buf = this.ctx.vars.buf;
    const p = this.props;
    p.x = buf[v[0]!]!;
    p.y = buf[v[1]!]!;
    p.rad = buf[v[2]!]!;
    p.ang = buf[v[3]!]!;
    p.texZoom = buf[v[4]!]!;
    p.texAng = buf[v[5]!]!;
    p.sides = Math.max(3, Math.min(100, Math.round(buf[v[6]!]!)));
    p.additive = buf[v[7]!]! > 0.5;
    p.textured = buf[v[8]!]! > 0.5;
    p.thick = buf[v[11]!]! > 0.5;
    p.r = buf[v[12]!]!;
    p.g = buf[v[13]!]!;
    p.b = buf[v[14]!]!;
    p.a = buf[v[15]!]!;
    p.r2 = buf[v[16]!]!;
    p.g2 = buf[v[17]!]!;
    p.b2 = buf[v[18]!]!;
    p.a2 = buf[v[19]!]!;
    p.borderR = buf[v[20]!]!;
    p.borderG = buf[v[21]!]!;
    p.borderB = buf[v[22]!]!;
    p.borderA = buf[v[23]!]!;
    return p;
  }
}

/**
 * A preset compiled and ready to drive a frame: the main equation programs,
 * the compiled custom waves/shapes, and the q/t handoff bookkeeping.
 */
export class CompiledPreset {
  readonly state: PresetState;
  readonly globals: Globals;
  /** per_frame_init + per_frame share this context. */
  readonly ctx: EelContext;
  /** per_pixel has its own context (only q-vars + motion vars bridge in). */
  readonly ppCtx: EelContext;

  readonly perFrameInit: EelProgram | null;
  readonly perFrame: EelProgram | null;
  readonly perPixel: EelProgram | null;

  readonly waves: CompiledWave[];
  readonly shapes: CompiledShape[];

  /**
   * Equation blocks that failed to compile. Each is skipped (treated as
   * empty), so the rest of the preset still runs. Empty when all compiled.
   */
  readonly errors: readonly EquationError[];

  /** q1..q32 captured at the end of per_frame_init, used to seed each frame. */
  private qAfterInit = new Float64Array(NUM_Q_VARS);
  private initialised = false;
  private slots: QtSlots;
  private ppSlots: QtSlots;
  // The .milk scalar baseline, flattened to (slot, value) pairs once at compile
  // time - runPerFrame re-seeds all of it every frame, and walking
  // Object.entries of an ~80-key object per frame was pure overhead.
  private baselineSlots: Int32Array;
  private baselineValues: Float64Array;
  // reused snapshot returned by mainQ()
  private qSnapshot = new Float64Array(NUM_Q_VARS);

  constructor(state: PresetState, globals: Globals = new Globals()) {
    this.state = state;
    this.globals = globals;
    this.ctx = new EelContext(globals);
    this.ppCtx = new EelContext(globals);

    // Compile errors are surfaced per-block (see `errors`) so one bad block
    // doesn't sink the whole preset: the block is skipped and the rest runs.
    const errors: EquationError[] = [];
    this.errors = errors;
    this.perFrameInit = compileOrNull(
      this.ctx,
      state.perFrameInitCode,
      "per_frame_init",
      errors,
    );
    this.perFrame = compileOrNull(
      this.ctx,
      state.perFrameCode,
      "per_frame",
      errors,
    );
    this.perPixel = compileOrNull(
      this.ppCtx,
      state.perPixelCode,
      "per_pixel",
      errors,
    );

    this.slots = new QtSlots(this.ctx);
    this.ppSlots = new QtSlots(this.ppCtx);

    const entries = Object.entries(state.vals);
    this.baselineSlots = this.ctx.vars.indices(entries.map(([k]) => k));
    this.baselineValues = Float64Array.from(entries, ([, val]) => val);

    this.waves = [];
    state.waves.forEach((w, i) => {
      if (w.enabled)
        this.waves.push(new CompiledWave(w, globals, errors, `wave ${i}`));
    });
    this.shapes = [];
    state.shapes.forEach((sh, i) => {
      if (sh.enabled)
        this.shapes.push(new CompiledShape(sh, globals, errors, `shape ${i}`));
    });
  }

  /** Seed the baseline scalar values (from the .milk file) into the var bag. */
  loadBaselineVars(extra: Inputs = {}): void {
    this.seedBaseline();
    setInputs(this.ctx, this.slots, extra);
  }

  /** Write the .milk scalar baseline into the per_frame pool by slot. */
  private seedBaseline(): void {
    const buf = this.ctx.vars.buf;
    const slots = this.baselineSlots;
    const values = this.baselineValues;
    for (let i = 0; i < slots.length; i++) buf[slots[i]!] = values[i]!;
  }

  /** Run per_frame_init once and capture q1..q32 for later frames. */
  runInit(inputs: Inputs = {}): void {
    this.loadBaselineVars(inputs);
    this.perFrameInit?.run();
    const buf = this.ctx.vars.buf;
    for (let i = 0; i < NUM_Q_VARS; i++)
      this.qAfterInit[i] = buf[this.slots.q[i]!]!;
    for (const w of this.waves) w.runInit();
    for (const s of this.shapes) s.runInit();
    this.initialised = true;
  }

  /**
   * Snapshot the main per_frame q1..q32 (input to custom waves/shapes).
   *
   * @remarks
   * Returns a **reused** array, refreshed on each call - the per-frame callers
   * (custom shapes and waves) read it within the same frame. Copy it if you
   * need it to outlive the next call.
   *
   * @returns q1..q32 as of the last `per_frame` run.
   */
  mainQ(): Float64Array {
    const q = this.qSnapshot;
    const buf = this.ctx.vars.buf;
    for (let i = 0; i < NUM_Q_VARS; i++) q[i] = buf[this.slots.q[i]!]!;
    return q;
  }

  /**
   * Run per_frame for one frame. `inputs` are the read-only audio/time values
   * (bass, treb, time, frame, ...) the host supplies before each frame.
   * Returns the EelContext so the caller can read back zoom, rot, the q-vars and so on.
   */
  runPerFrame(inputs: Inputs): EelContext {
    if (!this.initialised) this.runInit(inputs);
    // Re-seed scalar baseline each frame (mirrors LoadPerFrameEvallibVars in C:
    // zoom, rot, decay, wave_r and so on are reset to .milk values before per_frame so
    // per_frame always starts from the file baseline, not its own previous output).
    this.seedBaseline();
    // Re-seed q1..q32 from the post-init snapshot each frame (MilkDrop behaviour).
    const buf = this.ctx.vars.buf;
    for (let i = 0; i < NUM_Q_VARS; i++)
      buf[this.slots.q[i]!] = this.qAfterInit[i]!;
    setInputs(this.ctx, this.slots, inputs);
    this.perFrame?.run();
    return this.ctx;
  }

  /**
   * Bridge per_frame outputs into the per_pixel context: copy q1..q32 (constant
   * for the frame) and the motion vars (per-vertex starting values). Call once
   * per frame after runPerFrame, before iterating grid vertices.
   *
   * @param inputs - This frame's host inputs, mirrored into the per_pixel
   *   context so its code can read `time`, `bass` and so on. Omit to bridge
   *   only the q-variables.
   */
  prepPerPixelFrame(inputs?: Inputs): void {
    if (inputs) setInputs(this.ppCtx, this.ppSlots, inputs);
    const src = this.ctx.vars.buf;
    const dst = this.ppCtx.vars.buf;
    for (let i = 0; i < NUM_Q_VARS; i++)
      dst[this.ppSlots.q[i]!] = src[this.slots.q[i]!]!;
  }

  /** Run per_pixel once for a single grid vertex (x,y,rad,ang preset by host). */
  runPerPixel(): void {
    this.perPixel?.run();
  }
}
