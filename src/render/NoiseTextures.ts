/**
 * Pre-generated noise textures matching the MilkDrop noise samplers, ported
 * from CPlugin::AddNoiseTex / AddNoiseVol (plugin.cpp:2419, 2553).
 *
 * MilkDrop generates six distinct textures that differ by *feature size*, not
 * resolution: a `zoom_factor` controls how many texels share an interpolated
 * cell (1 = pure per-texel random; 4/8 = random values every N texels with
 * cubic interpolation between, giving progressively smoother, larger blobs).
 *
 *   sampler_noise_lq       256×256 2D, zoom 1  (sharp)
 *   sampler_noise_mq       256×256 2D, zoom 4
 *   sampler_noise_hq       256×256 2D, zoom 8  (smoothest)
 *   sampler_noise_lq_lite   32×32  2D, zoom 1
 *   sampler_noisevol_lq     32³    3D, zoom 1
 *   sampler_noisevol_hq     32³    3D, zoom 4
 *
 * The pure generators (`generateNoise2D` / `generateNoise3D`) are unit-tested.
 * The exported factory uploads them as RGBA8 textures with mipmaps.
 */

import { constants } from "../config.ts";

/** Describes one of the engine's noise textures (see {@link NOISE_SPECS}). */
export interface NoiseSpec {
  /** Sampler uniform name, for example `sampler_noise_lq`. */
  sampler: string;
  /** Name of its `(size, size, 1/size, 1/size)` uniform. */
  texsize: string;
  /** Edge length in texels. */
  size: number;
  /** Feature scale (1 = per-texel noise, larger = smoother). */
  zoom: number;
  /** Whether this is a 3D (volume) texture. */
  volume: boolean;
}

const N = constants.noise;

/**
 * The six MilkDrop noise textures - the single description that texture
 * creation, shader declarations and uniform binding all derive from.
 */
export const NOISE_SPECS: readonly NoiseSpec[] = [
  noiseSpec("noise_lq", N.size2D, N.zoom2D[0]!, false),
  noiseSpec("noise_mq", N.size2D, N.zoom2D[1]!, false),
  noiseSpec("noise_hq", N.size2D, N.zoom2D[2]!, false),
  noiseSpec("noise_lq_lite", N.sizeLite, N.zoom2D[0]!, false),
  noiseSpec("noisevol_lq", N.size3D, N.zoom3D[0]!, true),
  noiseSpec("noisevol_hq", N.size3D, N.zoom3D[1]!, true),
];

function noiseSpec(
  name: string,
  size: number,
  zoom: number,
  volume: boolean,
): NoiseSpec {
  return {
    sampler: `sampler_${name}`,
    texsize: `texsize_${name}`,
    size,
    zoom,
    volume,
  };
}

/** A created noise texture together with its description. */
export interface NoiseTexture extends NoiseSpec {
  /** The GL texture. */
  texture: WebGLTexture;
}

/** The created noise textures, in {@link NOISE_SPECS} order. */
export type NoiseTextures = readonly NoiseTexture[];

/**
 * Cubic interpolation through four samples, 1:1 with `fCubicInterpolate`
 * (plugin.cpp:2382). `t` runs 0→1 from `y1` towards `y2`.
 *
 * @returns The interpolated value (not clamped).
 */
export function cubicInterpolate(
  y0: number,
  y1: number,
  y2: number,
  y3: number,
  t: number,
): number {
  const t2 = t * t;
  const a0 = y3 - y2 - y0 + y1;
  const a1 = y0 - y1 - a0;
  const a2 = y2 - y0;
  const a3 = y1;
  return a0 * t * t2 + a1 * t2 + a2 * t + a3;
}

/** A 0..1 random source (injectable so generation is unit-testable). */
export type Rand = () => number;

function randByte(rand: Rand, range: number): number {
  // ((rand % RANGE) + RANGE/2), truncated to a byte - matches the original's
  // DWORD-channel write, including its intentional 8-bit wraparound.
  return (((rand() * range) | 0) + (range >> 1)) & 0xff;
}

/**
 * Generate one RGBA8 2D noise plane (`size × size × 4` bytes). With `zoom > 1`,
 * random values are placed on a coarse `zoom`-spaced lattice and cubically
 * interpolated between - separably across X (on the lattice rows) then down Y
 * (every column), exactly as AddNoiseTex does.
 */
export function generateNoise2D(
  size: number,
  zoom: number,
  rand: Rand = Math.random,
): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const range = zoom > 1 ? N.rangeZoomed : N.rangePlain;
  for (let i = 0; i < data.length; i++) data[i] = randByte(rand, range);
  if (zoom <= 1) return data;

  const at = (x: number, y: number, c: number) => data[(y * size + x) * 4 + c]!;
  const set = (x: number, y: number, c: number, v: number) => {
    data[(y * size + x) * 4 + c] = Math.max(0, Math.min(1, v)) * 255;
  };

  // X pass: fill the lattice rows (y stepped by zoom)
  for (let y = 0; y < size; y += zoom)
    for (let x = 0; x < size; x++)
      if (x % zoom) {
        const bx = Math.floor(x / zoom) * zoom;
        const t = (x % zoom) / zoom;
        for (let c = 0; c < 4; c++)
          set(
            x,
            y,
            c,
            cubicInterpolate(
              at((bx - zoom + size) % size, y, c) / 255,
              at(bx % size, y, c) / 255,
              at((bx + zoom) % size, y, c) / 255,
              at((bx + 2 * zoom) % size, y, c) / 255,
              t,
            ),
          );
      }

  // Y pass: fill every column from the (now complete) lattice rows
  for (let x = 0; x < size; x++)
    for (let y = 0; y < size; y++)
      if (y % zoom) {
        const by = Math.floor(y / zoom) * zoom;
        const t = (y % zoom) / zoom;
        for (let c = 0; c < 4; c++)
          set(
            x,
            y,
            c,
            cubicInterpolate(
              at(x, (by - zoom + size) % size, c) / 255,
              at(x, by % size, c) / 255,
              at(x, (by + zoom) % size, c) / 255,
              at(x, (by + 2 * zoom) % size, c) / 255,
              t,
            ),
          );
      }

  return data;
}

/**
 * Generate one RGBA8 3D noise volume (`size³ × 4` bytes), cubically
 * interpolated on a `zoom`-spaced lattice across X, then Y, then Z - the 3D
 * analogue of {@link generateNoise2D} (AddNoiseVol).
 */
export function generateNoise3D(
  size: number,
  zoom: number,
  rand: Rand = Math.random,
): Uint8Array {
  const data = new Uint8Array(size * size * size * 4);
  const range = zoom > 1 ? N.rangeZoomed : N.rangePlain;
  for (let i = 0; i < data.length; i++) data[i] = randByte(rand, range);
  if (zoom <= 1) return data;

  const idx = (x: number, y: number, z: number, c: number) =>
    ((z * size + y) * size + x) * 4 + c;
  const at = (x: number, y: number, z: number, c: number) =>
    data[idx(x, y, z, c)]!;
  const set = (x: number, y: number, z: number, c: number, v: number) => {
    data[idx(x, y, z, c)] = Math.max(0, Math.min(1, v)) * 255;
  };
  const sample = (x: number, y: number, z: number, c: number) =>
    at(x, y, z, c) / 255;

  // X pass on lattice rows/slices
  for (let z = 0; z < size; z += zoom)
    for (let y = 0; y < size; y += zoom)
      for (let x = 0; x < size; x++)
        if (x % zoom) {
          const b = Math.floor(x / zoom) * zoom;
          const t = (x % zoom) / zoom;
          for (let c = 0; c < 4; c++)
            set(
              x,
              y,
              z,
              c,
              cubicInterpolate(
                sample((b - zoom + size) % size, y, z, c),
                sample(b % size, y, z, c),
                sample((b + zoom) % size, y, z, c),
                sample((b + 2 * zoom) % size, y, z, c),
                t,
              ),
            );
        }

  // Y pass on lattice slices
  for (let z = 0; z < size; z += zoom)
    for (let x = 0; x < size; x++)
      for (let y = 0; y < size; y++)
        if (y % zoom) {
          const b = Math.floor(y / zoom) * zoom;
          const t = (y % zoom) / zoom;
          for (let c = 0; c < 4; c++)
            set(
              x,
              y,
              z,
              c,
              cubicInterpolate(
                sample(x, (b - zoom + size) % size, z, c),
                sample(x, b % size, z, c),
                sample(x, (b + zoom) % size, z, c),
                sample(x, (b + 2 * zoom) % size, z, c),
                t,
              ),
            );
        }

  // Z pass on every voxel
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++)
      for (let z = 0; z < size; z++)
        if (z % zoom) {
          const b = Math.floor(z / zoom) * zoom;
          const t = (z % zoom) / zoom;
          for (let c = 0; c < 4; c++)
            set(
              x,
              y,
              z,
              c,
              cubicInterpolate(
                sample(x, y, (b - zoom + size) % size, c),
                sample(x, y, b % size, c),
                sample(x, y, (b + zoom) % size, c),
                sample(x, y, (b + 2 * zoom) % size, c),
                t,
              ),
            );
        }

  return data;
}

/**
 * Create the six MilkDrop noise textures (see the module overview).
 *
 * @param gl - The WebGL2 context.
 * @returns The created {@link NoiseTextures}.
 */
export function createNoiseTextures(gl: WebGL2RenderingContext): NoiseTextures {
  return NOISE_SPECS.map((spec) => ({
    ...spec,
    texture: spec.volume
      ? upload3D(gl, spec.size, generateNoise3D(spec.size, spec.zoom))
      : upload2D(gl, spec.size, generateNoise2D(spec.size, spec.zoom)),
  }));
}

/** Delete textures made by {@link createNoiseTextures}. */
export function disposeNoiseTextures(
  gl: WebGL2RenderingContext,
  noise: NoiseTextures,
): void {
  for (const n of noise) gl.deleteTexture(n.texture);
}

function upload2D(
  gl: WebGL2RenderingContext,
  size: number,
  data: Uint8Array,
): WebGLTexture {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    size,
    size,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    data,
  );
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
  return tex;
}

function upload3D(
  gl: WebGL2RenderingContext,
  size: number,
  data: Uint8Array,
): WebGLTexture {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D, tex);
  gl.texImage3D(
    gl.TEXTURE_3D,
    0,
    gl.RGBA,
    size,
    size,
    size,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    data,
  );
  gl.texParameteri(
    gl.TEXTURE_3D,
    gl.TEXTURE_MIN_FILTER,
    gl.LINEAR_MIPMAP_LINEAR,
  );
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);
  gl.generateMipmap(gl.TEXTURE_3D);
  gl.bindTexture(gl.TEXTURE_3D, null);
  return tex;
}
