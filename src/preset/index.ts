/**
 * Public surface of the preset module: .milk parsing + equation compilation.
 */
export * from "./types.ts";
export { parseMilk } from "./MilkParser.ts";
export {
  CompiledPreset,
  CompiledWave,
  CompiledShape,
  FrameInputs,
  FRAME_INPUT_NAMES,
  type EquationError,
  type FrameInputName,
  type Inputs,
} from "./CompiledPreset.ts";
