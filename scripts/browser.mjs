/**
 * Launch headless Chrome with software WebGL2 for the GPU-bound check scripts.
 *
 * Tries, in order: the browser at $CHROME_PATH, an installed Google Chrome,
 * then Playwright's own bundled Chromium (`npx playwright install chromium`).
 */
import { chromium } from "playwright";

const GL_ARGS = [
  "--use-gl=angle",
  "--use-angle=swiftshader",
  "--ignore-gpu-blocklist",
  "--enable-unsafe-swiftshader",
];

/**
 * @param {string[]} [extraArgs] additional Chrome flags
 * @returns {Promise<import("playwright").Browser>}
 */
export async function launchBrowser(extraArgs = []) {
  const args = [...GL_ARGS, ...extraArgs];
  const attempts = [];
  if (process.env.CHROME_PATH)
    attempts.push({ executablePath: process.env.CHROME_PATH, args });
  attempts.push({ channel: "chrome", args }, { args });
  let lastError;
  for (const options of attempts) {
    try {
      return await chromium.launch(options);
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    "Could not launch a browser. Install Google Chrome, set CHROME_PATH, or " +
      `run \`npx playwright install chromium\`.\n${lastError}`,
  );
}
