/**
 * Check all preset shaders compile AND link in WebGL2 (via ANGLE in headless
 * Chrome), against the same vertex shaders the app links them with. Outputs
 * the failure count + first error line for each failing shader, and exits
 * non-zero if any shader fails.
 *
 * Usage: node scripts/check-shaders.mjs [presets-dir]
 * With no argument it checks the bundled presets (src/presets) plus the corpus
 * (test/presets if present, else the committed test/presets-gen).
 */
import { launchBrowser } from "./browser.mjs";
import { readFileSync, readdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { resolvePresetsDir } from "./corpus.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dir, "..");

// Enable `.yaml` imports (src/ transitively imports ../config.yaml) before the
// dynamic imports below.
const { register } = await import("node:module");
register("./yaml-loader.mjs", import.meta.url);

// Build the transpiled GLSL for every shader at Node level, then send to browser.
// Dynamic import (tsx/vite transforms) works here.
const { parseMilk } = await import(`${root}/src/preset/MilkParser.ts`);
const { transpile } = await import(`${root}/src/shader/transpile.ts`);
const { buildFragmentShader } = await import(
  `${root}/src/shader/environment.ts`
);

const { vertexShaderFor } = await import(`${root}/src/shader/PresetShaders.ts`);

const dirs = [resolvePresetsDir(root, process.argv[2])];
if (!process.argv[2]) dirs.unshift(`${root}/src/presets`);
const presetFiles = dirs.flatMap((dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".milk"))
    .map((f) => ({ f, path: `${dir}/${f}` })),
);

const shaders = [];
for (const { f, path } of presetFiles) {
  const src = readFileSync(path, "utf8");
  const p = parseMilk(src);
  for (const [kind, code] of [
    ["warp", p.warpShader],
    ["comp", p.compShader],
  ]) {
    if (!code) continue;
    try {
      const r = transpile(code);
      const glsl = buildFragmentShader(r, kind);
      shaders.push({ id: `${f}:${kind}`, kind, glsl });
    } catch (e) {
      shaders.push({ id: `${f}:${kind}`, error: String(e) });
    }
  }
}

console.log(`Transpiled ${shaders.length} shaders. Launching browser…`);

const browser = await launchBrowser();
const page = await browser.newPage();

// Inject a minimal HTML page with a WebGL2 canvas
await page.setContent(`<canvas id="c"></canvas>`);

const vertexShaders = {
  warp: vertexShaderFor("warp"),
  comp: vertexShaderFor("comp"),
};

const results = await page.evaluate(
  ({ shaders, vertexShaders }) => {
    const canvas = document.getElementById("c");
    const gl = canvas.getContext("webgl2");
    if (!gl) return [{ id: "SETUP", error: "WebGL2 unavailable" }];

    const out = [];
    const vs = {};
    for (const [kind, src] of Object.entries(vertexShaders)) {
      const sh = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS))
        out.push({
          id: `SETUP:${kind} vertex shader`,
          error: gl.getShaderInfoLog(sh) || "compile failed",
        });
      vs[kind] = sh;
    }
    if (out.length) return out;

    for (const { id, kind, glsl, error } of shaders) {
      if (error) {
        out.push({ id, error });
        continue;
      }
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, glsl);
      gl.compileShader(fs);
      if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(fs) || "";
        out.push({ id, error: log.substring(0, 400) });
      } else {
        // a shader can compile yet fail to link (for example, a varying the
        // vertex shader does not provide), so link it as the app would
        const prog = gl.createProgram();
        gl.attachShader(prog, vs[kind]);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
          const log = gl.getProgramInfoLog(prog) || "";
          out.push({ id, error: `LINK ERROR: ${log.substring(0, 400)}` });
        }
        gl.deleteProgram(prog);
      }
      gl.deleteShader(fs);
    }
    return out;
  },
  { shaders, vertexShaders },
);

await browser.close();

const failures = results.filter((r) => r.error);
const total = shaders.length;
console.log(`\n${failures.length}/${total} failures`);

// Group by unique error pattern
const byError = {};
for (const { id, error } of failures) {
  const key = error.split("\n").slice(0, 2).join("|");
  if (!byError[key]) byError[key] = { error, ids: [] };
  byError[key].ids.push(id);
}

for (const { error, ids } of Object.values(byError).sort(
  (a, b) => b.ids.length - a.ids.length,
)) {
  const firstLine =
    error.split("\n").find((l) => l.includes("ERROR")) || error.split("\n")[0];
  console.log(`\n[${ids.length}x] ${firstLine.trim().substring(0, 100)}`);
  ids.slice(0, 2).forEach((id) => console.log(`  ${id}`));
}

process.exit(failures.length ? 1 : 0);
