/**
 * `scripts/harness shot <path>…`: signs in as admin@ and saves each page at desktop and phone width, light and dark
 * (the four views docs/ui.md asks for), into data/shots/. Needs `scripts/harness dev` or `preview` running.
 *
 *   scripts/harness shot /alexs-portfolio/harbor-view/files
 *   scripts/harness shot --click 'text=Edit' '/alexs-portfolio/all/transactions?q=a'
 *
 * `--click <selector>` (repeatable, in order) opens a dialog or menu before the picture. A picture is what's on screen;
 * `--full` takes the whole page, which on a phone can be too tall to read.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright-core";
import { config } from "./config.ts";

const VIEWS = {
  desktop: { viewport: { width: 1280, height: 900 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};
const SCHEMES = ["light", "dark"] as const;

const { values, positionals: paths } = parseArgs({
  options: { click: { type: "string", multiple: true, default: [] }, full: { type: "boolean", default: false } },
  allowPositionals: true,
});
if (!paths.length || paths.some((p) => !p.startsWith("/"))) {
  console.error("Usage: scripts/harness shot [--full] [--click <selector>]… /<portfolio>/<property>/<page>…");
  process.exit(1);
}

const harness = JSON.parse(readFileSync(join(config.dataDir, "harness.json"), "utf8")) as {
  url: string;
  admin_session_cookie: string;
};
try {
  await fetch(`${harness.url}/healthz`);
} catch {
  console.error(`No server at ${harness.url}. Start one with scripts/harness dev --background.`);
  process.exit(1);
}

const [cookieName = "", cookieValue = ""] = harness.admin_session_cookie.split("=");
const outDir = join(config.dataDir, "shots");
mkdirSync(outDir, { recursive: true });

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.locator(".boot").waitFor({ state: "detached" });
  // Lets dialogs and fonts finish drawing after the last response.
  await page.waitForTimeout(300);
}

const browser = await chromium.launch();
try {
  for (const path of paths) {
    const slug = path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "home";
    const name = values.click.length ? `${slug}-clicked` : slug;
    for (const [view, options] of Object.entries(VIEWS)) {
      for (const scheme of SCHEMES) {
        const context = await browser.newContext({ ...options, colorScheme: scheme });
        await context.addCookies([{ name: cookieName, value: cookieValue, url: harness.url }]);
        const page = await context.newPage();
        const problems: string[] = [];
        page.on("pageerror", (e) => problems.push(e.message));
        page.on("console", (m) => {
          if (m.type() === "error") problems.push(m.text());
        });

        const file = join(outDir, `${name}-${view}-${scheme}.png`);
        try {
          await page.goto(harness.url + path);
          await settle(page);
          const landed = new URL(page.url());
          if (landed.pathname !== new URL(path, harness.url).pathname)
            problems.push(`redirected to ${landed.pathname}`);
          for (const selector of values.click) {
            await page.click(selector, { timeout: 5000 });
            await settle(page);
          }
          const width = (await page.evaluate("document.documentElement.scrollWidth")) as number;
          if (width > options.viewport.width) problems.push(`scrolls sideways: ${width}px wide`);
        } catch (err) {
          problems.push((err as Error).message.split("\n")[0] ?? "failed");
          process.exitCode = 1;
        }
        await page.screenshot({ path: file, fullPage: values.full });
        console.log(file);
        for (const problem of new Set(problems)) console.log(`  ! ${problem}`);
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
}
