/**
 * Choosing the internal render resolution for a given canvas size.
 */

/** A width × height in whole pixels. */
export interface Size {
  w: number;
  h: number;
}

/**
 * Fit a canvas size within a pixel budget, keeping its aspect ratio.
 *
 * @remarks
 * Each renderer holds several float render targets at the internal resolution,
 * and there are two renderers. At 3840×2160 that comes to hundreds of
 * megabytes of GPU memory. The canvas is still presented at full size - only
 * the preset's internal resolution is capped, then scaled up.
 *
 * @param w - Canvas backing-store width in pixels.
 * @param h - Canvas backing-store height in pixels.
 * @param maxPixels - The budget (width × height).
 * @returns `w`×`h` unchanged when within budget, otherwise the largest size of
 *   the same aspect ratio that fits. Never smaller than 1×1.
 */
export function fitRenderSize(w: number, h: number, maxPixels: number): Size {
  w = Math.max(1, Math.floor(w));
  h = Math.max(1, Math.floor(h));
  if (!(maxPixels > 0) || w * h <= maxPixels) return { w, h };
  const scale = Math.sqrt(maxPixels / (w * h));
  return {
    w: Math.max(1, Math.floor(w * scale)),
    h: Math.max(1, Math.floor(h * scale)),
  };
}
