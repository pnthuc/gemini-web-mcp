import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

export const GEMINI_HOME_URL = "https://gemini.google.com/app";
const DEFAULT_CDP_PORT = 9231;

export interface BrowserConfig {
  cdpPort: number;
  cdpUrl: string;
  userDataDir: string;
  browserPath: string | null;
  defaultHeadless: boolean;
}

export interface CdpVersionInfo {
  alive: boolean;
  headless: boolean;
  browserVersion: string | null;
}

let cachedBrowser: Browser | null = null;

/**
 * Resolves an installed genuine Chromium-based browser on Windows (Chrome, Brave, or Edge)
 * so Google login runs in a normal browser without Playwright's --enable-automation flag.
 */
export function resolveBrowserExecutable(): string | null {
  if (process.env.GEMINI_WEB_BROWSER_PATH && fs.existsSync(process.env.GEMINI_WEB_BROWSER_PATH)) {
    return process.env.GEMINI_WEB_BROWSER_PATH;
  }

  const localAppData = process.env.LOCALAPPDATA ?? "";
  const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";

  const candidates = [
    path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function getBrowserConfig(): BrowserConfig {
  const cdpPort = Number(process.env.GEMINI_WEB_CDP_PORT || DEFAULT_CDP_PORT);
  const cdpUrl = (process.env.GEMINI_WEB_CDP_URL || `http://127.0.0.1:${cdpPort}`).replace(
    /\/$/,
    ""
  );
  const browserPath = resolveBrowserExecutable();
  const browserTag = browserPath
    ? path.basename(browserPath, path.extname(browserPath)).toLowerCase()
    : "default";
  const userDataDir =
    process.env.GEMINI_WEB_USER_DATA_DIR ||
    path.join(PROJECT_ROOT, `.browser-profile-${browserTag}`);
  const defaultHeadless = process.env.GEMINI_WEB_HEADLESS !== "false";

  return {
    cdpPort,
    cdpUrl,
    userDataDir,
    browserPath,
    defaultHeadless,
  };
}

export async function getCdpVersionInfo(cdpUrl: string): Promise<CdpVersionInfo> {
  try {
    const res = await fetch(`${cdpUrl}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return { alive: false, headless: false, browserVersion: null };
    }
    const data = (await res.json()) as { Browser?: string; "User-Agent"?: string };
    const ua = data["User-Agent"] ?? "";
    const browserVersion = data.Browser ?? null;
    const headless = /Headless/i.test(ua) || /Headless/i.test(browserVersion ?? "");
    return { alive: true, headless, browserVersion };
  } catch {
    return { alive: false, headless: false, browserVersion: null };
  }
}

export async function isCdpEndpointAlive(cdpUrl: string): Promise<boolean> {
  const info = await getCdpVersionInfo(cdpUrl);
  return info.alive;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cleanly terminates the currently running CDP browser instance (if any) via CDP Browser.close,
 * releasing the persistent profile lock so we can switch cleanly between visible and headless modes.
 */
export async function closeCdpBrowser(cdpUrl?: string): Promise<boolean> {
  const config = getBrowserConfig();
  const targetUrl = cdpUrl ?? config.cdpUrl;

  const info = await getCdpVersionInfo(targetUrl);
  if (!info.alive) {
    cachedBrowser = null;
    return false;
  }

  try {
    const browser =
      cachedBrowser && cachedBrowser.isConnected()
        ? cachedBrowser
        : await chromium.connectOverCDP(targetUrl);
    const session = await browser.newBrowserCDPSession();
    await session.send("Browser.close").catch(() => undefined);
    await browser.close().catch(() => undefined);
  } catch {
    // Ignore errors if browser closed immediately
  } finally {
    cachedBrowser = null;
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!(await isCdpEndpointAlive(targetUrl))) {
      await sleep(300);
      return true;
    }
    await sleep(250);
  }
  return true;
}

/**
 * Spawns the real installed browser (Chrome/Brave/Edge) as a detached OS process
 * with a dedicated persistent profile and local-only CDP debugging port.
 * Supports silent background `--headless=new` mode after the user's one-time Google sign-in.
 */
async function launchDetachedRealBrowser(
  config: BrowserConfig,
  options?: { headless?: boolean }
): Promise<void> {
  if (!config.browserPath) {
    throw new Error(
      "Không tìm thấy trình duyệt Chrome, Brave hoặc Microsoft Edge trên máy. Hãy đặt biến môi trường GEMINI_WEB_BROWSER_PATH trỏ tới file .exe của trình duyệt."
    );
  }

  const headless = options?.headless ?? config.defaultHeadless;
  fs.mkdirSync(config.userDataDir, { recursive: true });

  const urlObj = new URL(config.cdpUrl);
  const port = urlObj.port || String(config.cdpPort);

  const args = [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${config.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1440,900",
  ];

  if (headless) {
    args.push("--headless=new", "--mute-audio");
  }

  args.push(GEMINI_HOME_URL);

  const child = spawn(config.browserPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: headless,
  });
  child.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await isCdpEndpointAlive(config.cdpUrl)) {
      return;
    }
    await sleep(400);
  }

  throw new Error(
    `Đã khởi chạy trình duyệt (${path.basename(config.browserPath)}, headless=${headless}) nhưng không kết nối được cổng CDP tại ${config.cdpUrl} sau 15 giây.`
  );
}

export async function connectBrowser(options?: {
  autoLaunch?: boolean;
  headless?: boolean;
  relaunchModeIfDifferent?: boolean;
}): Promise<{
  browser: Browser | null;
  config: BrowserConfig;
  launchedNew: boolean;
  headless: boolean;
}> {
  const autoLaunch = options?.autoLaunch ?? true;
  const config = getBrowserConfig();
  const desiredHeadless = options?.headless ?? config.defaultHeadless;
  const relaunchModeIfDifferent = options?.relaunchModeIfDifferent ?? false;

  let cdpInfo = await getCdpVersionInfo(config.cdpUrl);

  if (cdpInfo.alive && relaunchModeIfDifferent && cdpInfo.headless !== desiredHeadless) {
    await closeCdpBrowser(config.cdpUrl);
    cdpInfo = { alive: false, headless: false, browserVersion: null };
  }

  if (cdpInfo.alive && cachedBrowser && cachedBrowser.isConnected()) {
    return {
      browser: cachedBrowser,
      config,
      launchedNew: false,
      headless: cdpInfo.headless,
    };
  }
  cachedBrowser = null;

  let launchedNew = false;
  if (!cdpInfo.alive) {
    if (!autoLaunch) {
      return { browser: null, config, launchedNew: false, headless: false };
    }
    await launchDetachedRealBrowser(config, { headless: desiredHeadless });
    launchedNew = true;
    cdpInfo = await getCdpVersionInfo(config.cdpUrl);
  }

  cachedBrowser = await chromium.connectOverCDP(config.cdpUrl);
  cachedBrowser.on("disconnected", () => {
    cachedBrowser = null;
  });

  return {
    browser: cachedBrowser,
    config,
    launchedNew,
    headless: cdpInfo.headless,
  };
}

export function isGoogleAuthUrl(url: string): boolean {
  return /accounts\.google\.com|myaccount\.google\.com|consent\.google\.com/i.test(url);
}

function isBlankTabUrl(url: string): boolean {
  return (
    !url ||
    url === "about:blank" ||
    /^(?:chrome|brave|edge):\/\/newtab/i.test(url)
  );
}

/**
 * Finds or opens the Gemini Web tab without interrupting active Google login/2FA flows.
 */
export async function getGeminiPage(options?: {
  autoLaunch?: boolean;
  ensureLoaded?: boolean;
  headless?: boolean;
  relaunchModeIfDifferent?: boolean;
}): Promise<{
  page: Page | null;
  config: BrowserConfig;
  launchedNew: boolean;
  headless: boolean;
}> {
  const autoLaunch = options?.autoLaunch ?? true;
  const ensureLoaded = options?.ensureLoaded ?? true;

  const { browser, config, launchedNew, headless } = await connectBrowser({
    autoLaunch,
    headless: options?.headless,
    relaunchModeIfDifferent: options?.relaunchModeIfDifferent,
  });

  if (!browser) {
    return { page: null, config, launchedNew: false, headless: false };
  }

  const context = browser.contexts()[0];
  if (!context) {
    throw new Error("Không tìm thấy BrowserContext từ kết nối CDP.");
  }

  const pages = context.pages().filter((p) => !p.isClosed());

  // 1. Prefer an existing Gemini tab or an in-progress Google auth tab
  let page =
    pages.find((p) => /gemini\.google\.com\/(?:u\/\d+\/)?app/i.test(p.url())) ??
    pages.find((p) => /gemini\.google\.com/i.test(p.url())) ??
    pages.find((p) => isGoogleAuthUrl(p.url()));

  // 2. Otherwise reuse a blank newtab or create a new tab
  if (!page || page.isClosed()) {
    page = pages.find((p) => isBlankTabUrl(p.url())) ?? (await context.newPage());
  }

  const currentUrl = page.url();

  // Never interrupt an active Google Sign-In / 2FA flow
  if (isGoogleAuthUrl(currentUrl)) {
    return { page, config, launchedNew, headless };
  }

  if (ensureLoaded && !/gemini\.google\.com/i.test(currentUrl)) {
    await page.goto(GEMINI_HOME_URL, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
  }

  return { page, config, launchedNew, headless };
}
