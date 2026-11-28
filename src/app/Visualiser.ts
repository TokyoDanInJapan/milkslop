/**
 * Top-level visualiser: manages a preset playlist, timed auto-cycling, optional
 * beat-driven hard cuts, and crossfade blending between two presets.
 *
 * Each preset renders in its own Renderer slot (its own feedback buffer), so a
 * blend keeps both presets fully alive - a dual-state transition like MilkDrop's,
 * presented via a cosine-eased crossfade.
 */

import {
  createRenderShared,
  disposeRenderShared,
  Renderer,
  type AudioFrame,
  type RenderShared,
  type ShaderCompileError,
} from "../render/Renderer.ts";
import {
  preparePreset,
  type PreparedPreset,
} from "../render/PreparedPreset.ts";
import { Present } from "../render/Present.ts";
import { RenderTarget } from "../render/RenderTarget.ts";
import type { EquationError } from "../preset/index.ts";
import { Globals } from "../eel/index.ts";
import { SoundAnalyser } from "../audio/SoundAnalyser.ts";
import { tunables, constants } from "../config.ts";
import { fitRenderSize } from "./renderSize.ts";

/** A named preset source in the playlist. */
export interface PresetEntry {
  name: string;
  source: string;
}

/**
 * One frame of the hard-cut loudness test (milkdropfs.cpp:907), as a pure
 * function. The threshold jumps ×2 on a trigger (a self-limiting refractory)
 * and otherwise decays towards `base` with the original's per-frame multiplier
 * `exp(-ln(4) / (halflife·fps))` - that is, the excess falls to a quarter over
 * `halflife` seconds. Below 1 fps the test is skipped.
 *
 * @param thresh - Current threshold.
 * @param loudness - Sum of imm_rel bass+mid+treb (each ≈ 1).
 * @param base - Resting loudness threshold (`hardCutLoudness`).
 * @param halflife - Decay time constant in seconds.
 * @param fps - Current frames per second.
 * @returns The next threshold and whether a cut fires this frame.
 */
export function stepHardCut(
  thresh: number,
  loudness: number,
  base: number,
  halflife: number,
  fps: number,
): { thresh: number; trigger: boolean } {
  if (fps <= 1) return { thresh, trigger: false };
  if (loudness > thresh * 3) return { thresh: thresh * 2, trigger: true };
  const mult = Math.exp(constants.hardCut.decayConstant / (halflife * fps));
  return { thresh: (thresh - base) * mult + base, trigger: false };
}

/** Options controlling auto-cycling, blending, and hard cuts. */
export interface VisualiserOptions {
  /** seconds a preset shows before auto-cycling (excludes blend time) */
  timeBetweenPresets?: number;
  /** crossfade duration in seconds */
  blendDuration?: number;
  /** randomise playlist order on each cycle */
  shuffle?: boolean;
  /** enable beat-driven hard cuts */
  hardCuts?: boolean;
  /** loudness threshold for hard cuts (original default 2.5) */
  hardCutLoudness?: number;
  /** hard-cut threshold decay time constant in seconds (original default 60) */
  hardCutHalflife?: number;
  /** internal render resolution budget in pixels (see `fitRenderSize`) */
  maxRenderPixels?: number;
  /**
   * Callback for shader-compile failures (see {@link Visualiser.onShaderError}).
   * Passing it here (rather than assigning the property afterwards) lets the
   * constructor report failures in the initial preset too.
   */
  onShaderError?: (name: string, errors: readonly ShaderCompileError[]) => void;
  /** Callback for equation-compile failures (see {@link Visualiser.onEquationError}). */
  onEquationError?: (name: string, errors: readonly EquationError[]) => void;
  /** Callback for presets that could not be loaded (see {@link Visualiser.onLoadError}). */
  onLoadError?: (name: string, message: string) => void;
}

/**
 * Seconds a canvas size must hold steady before the internal render targets
 * are reallocated to match. Dragging a window edge changes the size every
 * frame, and each reallocation recreates (and blanks) every float target.
 */
const RESIZE_SETTLE_SECONDS = 0.15;

/**
 * Seconds after a preset settles before the next one is prepared. Far enough
 * in to stay clear of the transition itself, early enough to finish well
 * before the next one.
 */
const PREPARE_AFTER_SECONDS = 1.5;

/** A preset prepared ahead of its transition. */
interface Prepared {
  index: number;
  /** The playlist entry it was prepared from (detects playlist changes). */
  entry: PresetEntry;
  preset: PreparedPreset;
}

/** Top-level visualiser: playlist, cycling, hard cuts, and crossfade blending. */
export class Visualiser {
  private gl: WebGL2RenderingContext;
  private shared: RenderShared;
  private slotA: Renderer;
  private slotB: Renderer;
  private present: Present;

  // user textures (dropped images), keyed by lowercased base filename, shared
  // by both renderer slots so a sampler_<name> resolves regardless of slot
  private userTextures = new Map<string, WebGLTexture>();

  // gmegabuf + reg00..reg99: shared by every preset, as in MilkDrop, so a
  // preset can read what the previous one left behind
  private globals = new Globals();

  private playlist: PresetEntry[];
  private names: string[];
  private index = 0;
  // index held by the `previous` slot during a live (non-capture) blend, so a
  // re-selection of it can reverse the crossfade instead of restarting one
  private prevIndex = 0;

  private current: Renderer;
  private previous: Renderer | null = null;

  private timeBetweenPresets: number;
  private blendDuration: number;
  private shuffle: boolean;
  hardCutsEnabled: boolean;

  private sinceSwitch = 0;
  private blending = false;
  private blendProgress = 0;
  private blendDur = 0;
  // When a blend is interrupted by an explicit jump, the live composite is
  // snapshotted into a capture target and the new crossfade runs from it
  // (pop-free) rather than from a live slot. Two targets are ping-ponged so an
  // interrupt of an already-capture-based blend can read the current source
  // while writing the next snapshot. `fromCapture` selects that source while
  // set. `captureSrc` is the target currently feeding the blend. Both are
  // allocated on first use: most sessions never interrupt a blend.
  private captures: [RenderTarget | null, RenderTarget | null] = [null, null];
  private captureSrc: RenderTarget | null = null;
  private fromCapture = false;

  // canvas (presentation) size, and the internal render size derived from it
  private canvasW: number;
  private canvasH: number;
  private w: number;
  private h: number;
  private maxRenderPixels: number;
  // seconds the canvas size has differed from what the targets were built for
  private resizePending = 0;

  // The next preset, chosen and prepared (parsed, compiled, transpiled, its
  // shaders compiling in the background) shortly after each switch, so the
  // transition frame itself only links ready programs.
  private prepared: Prepared | null = null;
  // whether preparing ahead has been tried since the last switch (so a preset
  // that cannot be prepared is not retried every frame)
  private prepareTried = false;
  // entries that could not be loaded: skipped when choosing the next preset
  private broken = new WeakSet<PresetEntry>();

  // one band analysis per frame, shared by both slots and the hard-cut test
  private analyser = new SoundAnalyser();
  // hard-cut detection (faithful port of RenderFrame's loudness logic): the
  // imm_rel bands against a self-raising/decaying threshold
  private hardCutLoudness: number;
  private hardCutHalflife: number;
  private hardCutThresh: number;

  // parsed fRating per playlist entry (for weighted shuffle)
  private ratings = new WeakMap<PresetEntry, number>();

  /**
   * Create the two render slots and load the first preset.
   *
   * @param gl - The WebGL2 context to render with.
   * @param w - Canvas (presentation) width in pixels.
   * @param h - Canvas (presentation) height in pixels.
   * @param playlist - Initial preset playlist (falls back to a blank preset if empty).
   * @param opts - Optional timing/shuffle/hard-cut overrides (default to config).
   */
  constructor(
    gl: WebGL2RenderingContext,
    w: number,
    h: number,
    playlist: PresetEntry[],
    opts: VisualiserOptions = {},
  ) {
    this.playlist = playlist.length
      ? playlist
      : [{ name: "blank", source: "[preset00]\n" }];
    this.names = this.playlist.map((p) => p.name);
    this.timeBetweenPresets =
      opts.timeBetweenPresets ?? tunables.timeBetweenPresets;
    this.blendDuration = opts.blendDuration ?? tunables.blendDuration;
    this.shuffle = opts.shuffle ?? tunables.shuffle;
    this.hardCutsEnabled = opts.hardCuts ?? tunables.hardCutsEnabled;
    this.hardCutLoudness = opts.hardCutLoudness ?? tunables.hardCutLoudness;
    this.hardCutHalflife = opts.hardCutHalflife ?? tunables.hardCutHalflife;
    this.hardCutThresh = this.hardCutLoudness * 2;
    this.maxRenderPixels = opts.maxRenderPixels ?? tunables.maxRenderPixels;

    this.canvasW = w;
    this.canvasH = h;
    const size = fitRenderSize(w, h, this.maxRenderPixels);
    this.w = size.w;
    this.h = size.h;

    this.gl = gl;
    this.shared = createRenderShared(gl, this.userTextures);
    this.slotA = new Renderer(gl, this.w, this.h, this.shared);
    this.slotB = new Renderer(gl, this.w, this.h, this.shared);
    this.present = new Present(gl);

    this.current = this.slotA;
    this.onShaderError = opts.onShaderError ?? null;
    this.onEquationError = opts.onEquationError ?? null;
    this.onLoadError = opts.onLoadError ?? null;
    const first = this.prepare(this.index);
    if (first) {
      this.current.loadPreset(first, this.presetLifetime());
      this.reportProblems(this.current);
    }
  }

  /** Name of the currently-active preset (`"?"` if unknown). */
  get currentName(): string {
    return this.playlist[this.index]?.name ?? "?";
  }
  /** Whether a crossfade between presets is currently in progress. */
  get isBlending(): boolean {
    return this.blending;
  }
  /**
   * The names of every preset in the playlist, in order. The same array is
   * returned until the playlist changes, so callers can compare by identity.
   */
  get presetNames(): readonly string[] {
    return this.names;
  }
  /** Playlist index of the currently-active preset. */
  get currentIndex(): number {
    return this.index;
  }
  /** The internal render resolution currently in use, in pixels. */
  get renderSize(): { w: number; h: number } {
    return { w: this.w, h: this.h };
  }

  /** Optional callback fired when the active preset changes. */
  onPresetChange: ((name: string, index: number) => void) | null = null;

  /**
   * Optional callback fired when a newly-loaded preset has one or more shader
   * stages that failed to compile (and so fell back to a no-shader path).
   */
  onShaderError:
    ((name: string, errors: readonly ShaderCompileError[]) => void) | null =
    null;

  /**
   * Optional callback fired when a newly-loaded preset has one or more equation
   * blocks that failed to compile. Those blocks are skipped; the rest of the
   * preset runs.
   */
  onEquationError:
    ((name: string, errors: readonly EquationError[]) => void) | null = null;

  /**
   * Optional callback fired when a preset could not be loaded at all. The
   * visualiser stays on the preset it was showing.
   */
  onLoadError: ((name: string, message: string) => void) | null = null;

  /**
   * Register dropped images as user textures. A preset shader referencing
   * `sampler_<name>` (for example, `sampler_pifano`) will sample the image dropped as
   * `<name>.<ext>`. Re-registering a name replaces (and frees) the prior one.
   */
  registerImages(images: { name: string; bitmap: ImageBitmap }[]): void {
    const gl = this.gl;
    for (const { name, bitmap } of images) {
      const existing = this.userTextures.get(name);
      if (existing) gl.deleteTexture(existing);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        bitmap,
      );
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        gl.LINEAR_MIPMAP_LINEAR,
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindTexture(gl.TEXTURE_2D, null);
      this.userTextures.set(name, tex);
      bitmap.close();
    }
  }

  /** Replace the whole playlist and switch to its first entry. */
  setPlaylist(
    entries: PresetEntry[],
    blendDuration = this.blendDuration,
  ): void {
    if (!entries.length) return;
    this.playlist = entries;
    this.names = entries.map((p) => p.name);
    this.prepared = null;
    this.transitionTo(0, blendDuration);
  }

  /** Append presets; optionally jump to the first newly-added one. */
  appendPresets(entries: PresetEntry[], jump = true): void {
    if (!entries.length) return;
    const firstNew = this.playlist.length;
    this.playlist = this.playlist.concat(entries);
    this.names = this.playlist.map((p) => p.name);
    if (jump) this.transitionTo(firstNew, this.blendDuration);
  }

  /** Blend to a specific playlist index. */
  jumpTo(index: number, blendDuration = this.blendDuration): void {
    if (index < 0 || index >= this.playlist.length) return;
    // Skip only when a blend towards this exact preset is already running, so
    // re-clicking the incoming one doesn't restart it. Selecting the settled
    // current preset re-triggers it. Any other preset transitions - so an
    // explicit click always does something.
    if (this.blending && index === this.index) return;
    // Rapid back-and-forth: re-selecting the preset we're currently fading FROM
    // just reverses the in-flight crossfade. Both slots are live and already
    // hold the two presets, so this avoids reloading and the capture path -
    // which otherwise keeps snapshotting the bright outgoing frame, leaving the
    // incoming preset looking washed-out until the blend finally settles.
    if (this.blending && !this.fromCapture && index === this.prevIndex) {
      this.reverseBlend();
      return;
    }
    this.transitionTo(index, blendDuration);
  }

  /** Reverse the in-flight (live, two-slot) crossfade by swapping its ends. */
  private reverseBlend(): void {
    const slot = this.current;
    this.current = this.previous!;
    this.previous = slot;
    const idx = this.index;
    this.index = this.prevIndex;
    this.prevIndex = idx;
    this.blendProgress = 1 - this.blendProgress;
    this.sinceSwitch = 0;
    this.onPresetChange?.(this.currentName, this.index);
  }

  /**
   * Tell the visualiser the canvas size. The image is presented at this size
   * straight away. The internal render targets follow once the size has held
   * steady for a moment (see {@link RESIZE_SETTLE_SECONDS}), at the resolution
   * the pixel budget allows.
   *
   * @param w - Canvas backing-store width in pixels.
   * @param h - Canvas backing-store height in pixels.
   */
  resize(w: number, h: number): void {
    if (w === this.canvasW && h === this.canvasH) return;
    this.canvasW = w;
    this.canvasH = h;
    this.resizePending = 0;
  }

  /** Reallocate the render targets once a new canvas size has settled. */
  private settleResize(dt: number): void {
    const size = fitRenderSize(
      this.canvasW,
      this.canvasH,
      this.maxRenderPixels,
    );
    if (size.w === this.w && size.h === this.h) return;
    this.resizePending += dt;
    if (this.resizePending < RESIZE_SETTLE_SECONDS) return;
    this.resizePending = 0;
    this.w = size.w;
    this.h = size.h;
    this.slotA.resize(size.w, size.h);
    this.slotB.resize(size.w, size.h);
    for (const c of this.captures) c?.resize(size.w, size.h);
  }

  /** Advance to the next preset with a blend (or instantly if duration ≤ 0). */
  next(blendDuration = this.blendDuration): void {
    if (this.blending) return; // ignore while already transitioning
    this.transitionTo(this.upcoming()?.index ?? this.pickNext(), blendDuration);
  }

  /** The prepared next preset, if it is still valid for the playlist. */
  private upcoming(): Prepared | null {
    const p = this.prepared;
    if (p && this.playlist[p.index] === p.entry && p.index !== this.index)
      return p;
    return null;
  }

  /**
   * Parse, compile and transpile the preset at playlist index `i`.
   *
   * @returns The prepared preset, or `null` (after reporting through
   *   {@link onLoadError}) if it could not be prepared at all.
   */
  private prepare(i: number): PreparedPreset | null {
    const entry = this.playlist[i]!;
    try {
      return preparePreset(entry.source, entry.name, this.globals);
    } catch (err) {
      this.broken.add(entry);
      this.onLoadError?.(
        entry.name,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  /**
   * Choose and prepare the next preset ahead of its transition, and start its
   * shaders compiling in the background.
   */
  private prepareAhead(): void {
    this.prepareTried = true;
    if (this.playlist.length <= 1) return;
    const index = this.pickNext();
    const preset = this.prepare(index);
    if (!preset) return;
    this.prepared = { index, entry: this.playlist[index]!, preset };
    this.current.prewarm(preset);
  }

  /** Report a freshly-loaded preset's shader and equation compile failures. */
  private reportProblems(slot: Renderer): void {
    if (slot.shaderErrors.length)
      this.onShaderError?.(this.currentName, slot.shaderErrors);
    if (slot.equationErrors.length)
      this.onEquationError?.(this.currentName, slot.equationErrors);
  }

  /** The capture target at `i`, allocated on first use. */
  private capture(i: 0 | 1): RenderTarget {
    return (this.captures[i] ??= new RenderTarget(this.gl, this.w, this.h));
  }

  /**
   * Load the preset at `index` into the idle slot and begin a crossfade to it
   * (or switch instantly when `blendDuration` ≤ 0).
   *
   * If a blend is already running this interrupts it rather than dropping the
   * request: the live composite is snapshotted into the capture target and the
   * new crossfade resumes from it (pop-free), instead of snapping to the
   * abandoned blend's target. Auto-cycling keeps its own guard in {@link next}
   * so it never stacks a new blend on top of a running one.
   *
   * The preset is prepared before any state changes, so one that cannot be
   * loaded leaves the visualiser exactly as it was.
   */
  private transitionTo(index: number, blendDuration: number): void {
    const ahead = this.upcoming();
    const preset =
      ahead && ahead.index === index ? ahead.preset : this.prepare(index);
    this.prepared = null;
    this.prepareTried = false;
    this.sinceSwitch = 0;
    if (!preset) return;

    // Interrupting a running crossfade: snapshot the live composite into the
    // idle capture target first (before the incoming load overwrites a slot), so
    // the new blend resumes from exactly what's on screen. The "from" image is
    // the outgoing slot for a live blend, or the current capture for one that's
    // already capture-based - reading that capture while writing the other is why
    // the targets ping-pong (otherwise a chained interrupt would lose the
    // on-screen image and pop to a wrong/stale frame).
    const interrupting = this.blending && blendDuration > 0;
    if (interrupting) {
      const dst =
        this.captureSrc === this.captures[0]
          ? this.capture(1)
          : this.capture(0);
      const fromTex = this.fromCapture
        ? this.captureSrc!.tex
        : this.previous
          ? this.previous.outputTexture
          : null;
      this.present.toTarget(
        this.current.outputTexture,
        fromTex,
        this.blendProgress,
        dst,
      );
      this.captureSrc = dst;
    }

    // the preset we're leaving is what the outgoing slot keeps (used by the
    // reverse-blend fast path when it's a live, non-capture crossfade)
    this.prevIndex = this.index;
    this.index = index;
    const incoming = this.current === this.slotA ? this.slotB : this.slotA;
    incoming.loadPreset(preset, this.presetLifetime());
    this.reportProblems(incoming);

    if (blendDuration <= 0) {
      this.current = incoming;
      this.previous = null;
      this.blending = false;
      this.fromCapture = false;
    } else {
      // On interrupt the "from" image is the frozen capture, so we drop the
      // previous slot. Otherwise it's the (live) outgoing preset as usual.
      this.previous = interrupting ? null : this.current;
      this.current = incoming;
      this.fromCapture = interrupting;
      this.blending = true;
      this.blendProgress = 0;
      this.blendDur = blendDuration;
    }
    this.onPresetChange?.(this.currentName, this.index);
  }

  /**
   * Advance and render one frame: step the hard-cut/auto-advance logic, render
   * the active preset (plus the outgoing one while blending), and present the
   * result to the screen.
   *
   * @param audio - This frame's waveform/spectrum audio data.
   * @param dt - Elapsed time since the previous frame, in seconds.
   * @param fps - Smoothed frame rate the host is achieving, passed through to
   *   the preset equations and the `fps` shader uniform.
   */
  frame(audio: AudioFrame, dt: number, fps = 60): void {
    this.sinceSwitch += dt;
    this.settleResize(dt);

    // One band analysis per frame, for both slots and the hard-cut test.
    const bands = this.analyser.update(audio.spectrum, dt || 1 / 60);

    // Run the hard-cut threshold dynamics every frame (as the original does),
    // but only act on a trigger when not already mid-blend (≈ "no load underway").
    const loudness = bands.bass + bands.mid + bands.treb;
    const wantHardCut =
      this.detectHardCut(loudness, dt) && this.hardCutsEnabled;

    if (this.blending) {
      this.blendProgress += dt / this.blendDur;
      if (this.blendProgress >= 1) {
        this.blending = false;
        this.previous = null;
        this.fromCapture = false;
      }
    } else {
      if (wantHardCut) {
        this.next(0); // instant
      } else if (this.sinceSwitch >= this.timeBetweenPresets) {
        this.next();
      } else if (
        !this.prepareTried &&
        this.sinceSwitch >=
          Math.min(PREPARE_AFTER_SECONDS, this.timeBetweenPresets / 2)
      ) {
        this.prepareAhead();
      }
    }

    // render the active preset(s). On a capture-blend only `current` is live
    this.current.frame(audio, bands, dt, fps);
    if (this.blending && this.previous)
      this.previous.frame(audio, bands, dt, fps);

    this.presentToScreen();
  }

  /**
   * Present the image as it stands, without advancing anything: no equations,
   * no feedback, no blend progress, no audio. Used while frozen, so the picture
   * genuinely holds (and still fills the canvas if it is resized meanwhile).
   */
  redraw(): void {
    this.presentToScreen();
  }

  /**
   * Present / crossfade to the screen. The "from" image is the outgoing slot
   * for a normal blend, or the frozen capture for an interrupted one.
   */
  private presentToScreen(): void {
    const fromTex = !this.blending
      ? null
      : this.fromCapture
        ? this.captureSrc!.tex
        : (this.previous?.outputTexture ?? null);
    this.present.toScreen(
      this.current.outputTexture,
      fromTex,
      this.blendProgress,
      this.canvasW,
      this.canvasH,
    );
  }

  /**
   * Faithful port of the hard-cut loudness test in RenderFrame
   * (milkdropfs.cpp:907). The sum of the immediate-relative bass/mid/treb bands
   * (each ≈ 1) is compared against a threshold that jumps ×2 on every trigger
   * (a self-limiting refractory) and otherwise decays back towards
   * `hardCutLoudness` with the original's per-frame multiplier. Updates the
   * threshold every frame and returns whether a cut should fire this frame.
   */
  private detectHardCut(loudness: number, dt: number): boolean {
    const r = stepHardCut(
      this.hardCutThresh,
      loudness,
      this.hardCutLoudness,
      this.hardCutHalflife,
      dt > 0 ? 1 / dt : 60,
    );
    this.hardCutThresh = r.thresh;
    return r.trigger;
  }

  /**
   * The cached `fRating` (0..5, default 3) of playlist entry `i`, used for
   * rating-weighted shuffle: a 5-star preset is picked 5× as often as a 1-star.
   * An entry that failed to load weighs 0, so it is not picked again.
   */
  private ratingOf(i: number): number {
    const entry = this.playlist[i]!;
    if (this.broken.has(entry)) return 0;
    let r = this.ratings.get(entry);
    if (r === undefined) {
      const m = entry.source.match(/^fRating=([\d.]+)/m);
      r = m ? Math.max(0, Math.min(5, parseFloat(m[1]!))) : 3;
      this.ratings.set(entry, r);
    }
    return r;
  }

  /** Choose the next preset index - rating-weighted random when shuffling, else sequential. */
  private pickNext(): number {
    if (this.playlist.length <= 1) return this.index;
    if (this.shuffle) {
      let total = 0;
      for (let i = 0; i < this.playlist.length; i++)
        if (i !== this.index) total += this.ratingOf(i);
      if (total > 0) {
        let roll = Math.random() * total;
        for (let i = 0; i < this.playlist.length; i++) {
          if (i === this.index) continue;
          roll -= this.ratingOf(i);
          if (roll <= 0) return i;
        }
      }
    }
    // sequential: the next entry that is not known to be unloadable
    const n = this.playlist.length;
    for (let step = 1; step < n; step++) {
      const i = (this.index + step) % n;
      if (!this.broken.has(this.playlist[i]!)) return i;
    }
    return (this.index + 1) % n;
  }

  /** Intended on-screen lifetime of a preset in seconds (display time + blend). */
  private presetLifetime(): number {
    return this.timeBetweenPresets + this.blendDuration;
  }

  /**
   * Delete every GL resource the visualiser created: both render slots, the
   * shared shaders and noise textures, the captures and the user textures. The
   * visualiser must not be used afterwards.
   */
  dispose(): void {
    this.slotA.dispose();
    this.slotB.dispose();
    this.present.dispose();
    for (const c of this.captures) c?.dispose();
    this.captures = [null, null];
    disposeRenderShared(this.gl, this.shared);
    for (const tex of this.userTextures.values()) this.gl.deleteTexture(tex);
    this.userTextures.clear();
    this.prepared = null;
  }
}
