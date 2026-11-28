/**
 * Reduces the raw spectrum to bass/mid/treb at two timescales, normalised so
 * each hovers around 1.0 (cf. AnalyzeNewSound in pluginshell.cpp). This is what
 * drives the bass / bass_att / mid / treb / ... variables in preset equations.
 *
 * A faithful multi-timescale port (imm/avg/med_avg/long_avg) is a later refinement.
 * This gives the immediate value and an attenuated (smoothed) value per band.
 */

import { constants } from "../config.ts";

/** Bass/mid/treb at immediate and attenuated (smoothed) timescales. */
export interface Bands {
  bass: number;
  mid: number;
  treb: number;
  bassAtt: number;
  midAtt: number;
  trebAtt: number;
}

/** Reduces a spectrum to normalised bass/mid/treb bands at two timescales. */
export class SoundAnalyser {
  // long-term averages used to normalise (so imm_rel ≈ 1)
  private avg = [1, 1, 1];
  private att = [1, 1, 1];
  private readonly imm = [0, 0, 0];

  // reused result (see update)
  private readonly bands: Bands = {
    bass: 0,
    mid: 0,
    treb: 0,
    bassAtt: 0,
    midAtt: 0,
    trebAtt: 0,
  };

  /**
   * Update from a mono/averaged spectrum (magnitudes 0..1).
   *
   * @remarks
   * Returns a **reused** object, refreshed on each call - it runs every frame.
   * Copy the fields if they must outlive the next update.
   *
   * @param spectrum - Frequency magnitudes, 0..1.
   * @param dt - Seconds since the previous update.
   * @returns The bands for this frame.
   */
  update(spectrum: Float32Array, dt: number): Bands {
    const n = spectrum.length;
    // band edges roughly matching MilkDrop's bass/mid/treb split
    const b1 = Math.max(1, Math.floor(n * constants.audio.bassEdge));
    const b2 = Math.max(b1 + 1, Math.floor(n * constants.audio.midEdge));

    let bass = 0;
    let mid = 0;
    let treb = 0;
    for (let i = 0; i < b1; i++) bass += spectrum[i] ?? 0;
    for (let i = b1; i < b2; i++) mid += spectrum[i] ?? 0;
    for (let i = b2; i < n; i++) treb += spectrum[i] ?? 0;
    this.imm[0] = bass / b1;
    this.imm[1] = mid / (b2 - b1);
    this.imm[2] = treb / (n - b2);

    // adapt the long-term average towards the immediate value (slow)
    const avgK = 1 - Math.exp(-dt / constants.audio.avgTimeConstant);
    const attK = 1 - Math.exp(-dt / constants.audio.attTimeConstant);
    const out = this.bands;
    out.bass = this.step(0, avgK, attK);
    out.bassAtt = this.att[0]!;
    out.mid = this.step(1, avgK, attK);
    out.midAtt = this.att[1]!;
    out.treb = this.step(2, avgK, attK);
    out.trebAtt = this.att[2]!;
    return out;
  }

  /** Advance band `i`'s averages; returns its normalised immediate value. */
  private step(i: number, avgK: number, attK: number): number {
    this.avg[i] = this.avg[i]! + (this.imm[i]! - this.avg[i]!) * avgK;
    const norm = this.avg[i] > 1e-4 ? this.imm[i]! / this.avg[i] : 0;
    this.att[i] = this.att[i]! + (norm - this.att[i]!) * attK;
    return norm;
  }
}
