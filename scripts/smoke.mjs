// Headless smoke test of the real app: boots a Vite dev server, loads the app
// in Chrome with software WebGL2, and checks the GPU-bound code end to end:
//
//   - every bundled preset renders a non-trivial frame, through real
//     crossfades, with no console errors and no shader/equation fallback
//   - the canvas survives a resize
//   - freeze genuinely holds the image
//
// Saves a screenshot to $SMOKE_SCREENSHOT (default: none).
//
// Usage: `node scripts/smoke.mjs`. Set URL=http://… to test an already-running
// server instead of starting one.
import { launchBrowser } from "./browser.mjs";

let server = null;
let url = process.env.URL;
if (!url) {
  const { createServer } = await import("vite");
  server = await createServer({
    server: { port: 0, host: "127.0.0.1" },
    logLevel: "error",
  });
  await server.listen();
  url = server.resolvedUrls.local[0];
}

const browser = await launchBrowser([
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream",
]);
const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
const problems = [];
page.on("console", (m) => {
  const text = m.text();
  if (m.type() === "error" && !text.includes("favicon"))
    problems.push("CONSOLE ERROR: " + text);
  // a preset silently degrading to its fallback path is a failure here
  if (
    m.type() === "warning" &&
    /shader|equation|could not be loaded/i.test(text)
  )
    problems.push("FALLBACK: " + text.split("\n")[0]);
});
page.on("pageerror", (e) => problems.push("PAGEERROR: " + e.message));

/** Read the canvas back: size, share of non-black pixels, and a checksum. */
const readCanvas = () =>
  page.evaluate(
    () =>
      new Promise((res) => {
        requestAnimationFrame(() => {
          const c = document.getElementById("stage");
          const gl = c.getContext("webgl2");
          const w = c.width,
            h = c.height;
          const px = new Uint8Array(w * h * 4);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
          let nonblack = 0,
            sum = 0;
          for (let i = 0; i < px.length; i += 4) {
            const v = px[i] + px[i + 1] + px[i + 2];
            if (v > 10) nonblack++;
            sum = (sum + v * ((i >> 2) % 251)) % 2147483647;
          }
          res({
            w,
            h,
            nonblackPct: +((100 * nonblack) / (w * h)).toFixed(1),
            checksum: sum,
          });
        });
      }),
  );

const check = (label, ok, detail) => {
  console.log(
    `${ok ? "ok  " : "FAIL"} ${label}${detail ? ` - ${detail}` : ""}`,
  );
  if (!ok) problems.push(`${label}: ${detail ?? "failed"}`);
};

try {
  // ?fast shortens the auto-cycle, so real timed crossfades happen too
  await page.goto(url + "?fast", { waitUntil: "load" });
  await page.click("#start").catch(() => {});
  await page.waitForTimeout(2500);

  let s = await readCanvas();
  check("first preset renders", s.nonblackPct > 5, JSON.stringify(s));

  // step through every bundled preset (4), reading mid-blend and settled
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("n");
    await page.waitForTimeout(700);
    const mid = await readCanvas();
    await page.waitForTimeout(2600);
    s = await readCanvas();
    check(
      `preset ${i + 2} renders (mid-blend ${mid.nonblackPct}%)`,
      s.nonblackPct > 5 && mid.nonblackPct > 5,
      `${s.nonblackPct}% non-black`,
    );
  }

  // interrupt a blend with another jump (the capture path)
  await page.keyboard.press("n");
  await page.waitForTimeout(300);
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(300);
  await page.keyboard.press("n");
  await page.waitForTimeout(1200);
  s = await readCanvas();
  check("interrupted blend renders", s.nonblackPct > 5, `${s.nonblackPct}%`);

  // resize: the canvas follows and keeps rendering
  await page.setViewportSize({ width: 801, height: 533 });
  await page.waitForTimeout(1200);
  s = await readCanvas();
  check(
    "resize",
    s.w === 801 && s.h === 533 && s.nonblackPct > 5,
    JSON.stringify(s),
  );

  // freeze: two reads apart in time must be identical, then differ once
  // unfrozen (the feedback loop never repeats a frame exactly)
  await page.keyboard.press(" ");
  await page.waitForTimeout(300);
  const f1 = await readCanvas();
  await page.waitForTimeout(600);
  const f2 = await readCanvas();
  check(
    "freeze holds the image",
    f1.checksum === f2.checksum && f1.nonblackPct > 5,
    `${f1.checksum} vs ${f2.checksum}`,
  );
  await page.keyboard.press(" ");
  await page.waitForTimeout(600);
  const f3 = await readCanvas();
  check("unfreeze resumes", f3.checksum !== f2.checksum);

  if (process.env.SMOKE_SCREENSHOT)
    await page.screenshot({ path: process.env.SMOKE_SCREENSHOT });
} catch (err) {
  problems.push("SCRIPT ERROR: " + (err?.stack ?? err));
} finally {
  await browser.close();
  await server?.close();
}

console.log(
  "problems:",
  problems.length ? "\n  " + problems.join("\n  ") : "none",
);
console.log(problems.length ? "SMOKE FAIL" : "SMOKE OK");
process.exit(problems.length ? 1 : 0);
