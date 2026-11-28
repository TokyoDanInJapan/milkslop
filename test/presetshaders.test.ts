import { describe, it, expect } from "vitest";
import { prepareShader } from "../src/shader/PresetShaders.ts";
import { preparePreset } from "../src/render/PreparedPreset.ts";
import { maskComments, transpile } from "../src/shader/transpile.ts";
import { FrameInputs, CompiledPreset, parseMilk } from "../src/preset/index.ts";
import { Globals } from "../src/eel/index.ts";

const COMP =
  "shader_body { ret = tex2D(sampler_pifano, uv).xyz * GetBlur1(uv); }";

describe("prepareShader", () => {
  it("builds a complete fragment shader and lists user samplers", () => {
    const r = prepareShader(COMP, "comp");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.shader.kind).toBe("comp");
    expect(r.shader.fragment).toContain("#version 300 es");
    expect(r.shader.userSamplers).toEqual(["sampler_pifano"]);
  });

  it("memoises: the same source returns the same result object", () => {
    expect(prepareShader(COMP, "comp")).toBe(prepareShader(COMP, "comp"));
    // warp and comp wrap the body differently, so they are distinct entries
    expect(prepareShader(COMP, "warp")).not.toBe(prepareShader(COMP, "comp"));
  });
});

describe("preparePreset", () => {
  const milk = (extra: string) => `[preset00]\nzoom=1.0\n${extra}`;

  it("prepares equations and both shader stages", () => {
    const p = preparePreset(
      milk(
        "MILKDROP_PRESET_VERSION=201\nPSVERSION_WARP=2\nPSVERSION_COMP=2\n" +
          "per_frame_1=zoom = 1.05;\n" +
          "warp_1=`shader_body { ret = tex2D(sampler_main, uv).xyz; }\n" +
          "comp_1=`shader_body { ret = tex2D(sampler_main, uv).xyz; }\n",
      ),
      "t",
    );
    expect(p.warp?.kind).toBe("warp");
    expect(p.comp?.kind).toBe("comp");
    expect(p.shaderErrors).toEqual([]);
    expect(p.compiled.errors).toEqual([]);
  });

  it("has no shader stages for a preset without shaders", () => {
    const p = preparePreset(milk("per_frame_1=zoom = 1.05;\n"));
    expect(p.warp).toBeNull();
    expect(p.comp).toBeNull();
  });

  it("skips a broken equation block, reports it, and still runs the rest", () => {
    const p = preparePreset(
      milk("per_frame_1=zoom = 1.25;\nper_pixel_1=rot = nosuchfn(1);\n"),
    );
    expect(p.compiled.errors.map((e) => e.block)).toEqual(["per_pixel"]);
    expect(p.compiled.errors[0]!.message).toMatch(/nosuchfn/);
    expect(p.compiled.perPixel).toBeNull();
    p.compiled.runInit({});
    expect(p.compiled.runPerFrame({ time: 1 }).vars.get("zoom")).toBe(1.25);
  });

  it("names the failing custom wave / shape block", () => {
    const p = preparePreset(
      milk(
        "wavecode_1_enabled=1\nwave_1_per_point1=x = (;\n" +
          "shapecode_0_enabled=1\nshape_0_per_frame1=rad = );\n",
      ),
    );
    expect(p.compiled.errors.map((e) => e.block).sort()).toEqual([
      "shape 0 per_frame",
      "wave 1 per_point",
    ]);
  });

  it("shares the supplied globals between presets", () => {
    const g = new Globals();
    const a = preparePreset(milk("per_frame_1=reg05 = 42;\n"), "a", g);
    const b = preparePreset(milk("per_frame_1=zoom = reg05;\n"), "b", g);
    a.compiled.runInit({});
    a.compiled.runPerFrame({});
    b.compiled.runInit({});
    expect(b.compiled.runPerFrame({}).vars.get("zoom")).toBe(42);
  });
});

describe("FrameInputs", () => {
  it("drives the equations exactly like a record of inputs", () => {
    const src = "[preset00]\nper_frame_1=zoom = 1 + bass*0.1 + time + fps;\n";
    const viaRecord = new CompiledPreset(parseMilk(src));
    const viaInputs = new CompiledPreset(parseMilk(src));
    const inputs = new FrameInputs();
    inputs.set("bass", 2);
    inputs.set("time", 3);
    inputs.set("fps", 60);
    expect(inputs.get("bass")).toBe(2);
    viaRecord.runInit({});
    viaInputs.runInit(inputs);
    const a = viaRecord.runPerFrame({ bass: 2, time: 3, fps: 60 });
    const b = viaInputs.runPerFrame(inputs);
    expect(b.vars.get("zoom")).toBe(a.vars.get("zoom"));
    expect(b.vars.get("zoom")).toBeCloseTo(64.2, 10);
  });

  it("mirrors inputs into the per_pixel context", () => {
    const p = new CompiledPreset(
      parseMilk("[preset00]\nper_pixel_1=zoom = treb;\n"),
    );
    const inputs = new FrameInputs();
    inputs.set("treb", 1.5);
    p.runInit(inputs);
    p.runPerFrame(inputs);
    p.prepPerPixelFrame(inputs);
    p.runPerPixel();
    expect(p.ppCtx.vars.get("zoom")).toBe(1.5);
  });
});

describe("comment-aware shader structure", () => {
  it("maskComments blanks comment text but keeps offsets and newlines", () => {
    const src = "a // x }\nb /* { \n } */ c";
    const masked = maskComments(src);
    expect(masked).toHaveLength(src.length);
    expect(masked).toBe("a       \nb      \n      c");
    expect(masked.indexOf("c")).toBe(src.lastIndexOf("c"));
  });

  it("is not fooled by a brace or shader_body inside a comment", () => {
    const r = transpile(
      "// shader_body { ret = 0; }\n" +
        "shader_body {\n" +
        "  // closing brace in a comment } does not end the body\n" +
        "  /* nor does this one } */\n" +
        "  ret = tex2D(sampler_main, uv).xyz;\n" +
        "}",
    );
    expect(r.hasBody).toBe(true);
    expect(r.body).toContain("tex2D(sampler_main, uv)");
  });
});
