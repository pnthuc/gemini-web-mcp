import type { Page } from "playwright-core";
import {
  GEMINI_HOME_URL,
  closeCdpBrowser,
  getBrowserConfig,
  getGeminiPage,
  isGoogleAuthUrl,
  sleep,
} from "./browser.js";

export interface AuthStatus {
  browserRunning: boolean;
  headless: boolean;
  cdpUrl: string;
  browserPath: string | null;
  userDataDir: string;
  authenticated: boolean;
  inAuthFlow: boolean;
  currentUrl: string | null;
  conversationId: string | null;
  composerReady: boolean;
  activeMode: string | null;
  message: string;
}

export interface ConversationSummary {
  id: string;
  url: string;
  title: string;
  pinned: boolean;
}

export interface ConversationTurn {
  turnIndex: number;
  turnId: string | null;
  user: string;
  model: string;
  thoughts?: string;
}

export interface ReadConversationResult {
  conversationId: string | null;
  url: string;
  title: string | null;
  activeMode: string | null;
  totalTurns: number;
  returnedTurns: number;
  turns: ConversationTurn[];
}

export interface ModeOption {
  name: string;
  description: string;
  selected: boolean;
}

export interface AskGeminiResult {
  conversationId: string | null;
  url: string;
  mode: string | null;
  prompt: string;
  response: string;
  thoughts?: string;
  turnCount: number;
  elapsedMs: number;
  timedOut: boolean;
}

const COMPOSER_SELECTOR =
  'rich-textarea div.ql-editor[role="textbox"][contenteditable="true"], div.ql-editor.textarea[contenteditable="true"]';

const MODE_BUTTON_SELECTOR =
  'button[data-test-id="bard-mode-menu-button"], .pill-ui-logo-container button, gem-button.gds-mode-switch-button button, .logo-pill-btn button, bard-mode-switcher button';
const MODE_LABEL_SELECTOR =
  'div[data-test-id="logo-pill-label-container"] span.picker-primary-text, .pill-ui-logo-container button, gem-button.gds-mode-switch-button button, button[data-test-id="bard-mode-menu-button"]';

let operationQueue: Promise<unknown> = Promise.resolve();

/**
 * Serializes all browser tab operations so concurrent MCP calls never collide on the same tab.
 */
function withPageLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = operationQueue.then(fn, fn);
  operationQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export function extractConversationIdFromUrl(url: string): string | null {
  const match = url.match(/\/(?:u\/\d+\/)?app\/([a-f0-9]{8,})/i);
  return match ? match[1] : null;
}

export function normalizeConversationId(input: string): { id: string; url: string } {
  const trimmed = input.trim();
  const fromUrl = extractConversationIdFromUrl(trimmed);
  if (fromUrl) {
    return {
      id: fromUrl,
      url: `https://gemini.google.com/app/${fromUrl}`,
    };
  }

  const stripped = trimmed.replace(/^c_/i, "").replace(/^\/+/, "");
  if (!/^[a-f0-9]{8,}$/i.test(stripped)) {
    throw new Error(
      `conversation_id không hợp lệ: "${input}". Hãy truyền hex ID (vd: "f831a4b310c69e0f"), "c_<id>", hoặc URL đầy đủ "https://gemini.google.com/app/<id>".`
    );
  }

  return {
    id: stripped,
    url: `https://gemini.google.com/app/${stripped}`,
  };
}

async function inspectPageState(page: Page): Promise<{
  url: string;
  inAuthFlow: boolean;
  hasSignInButton: boolean;
  composerReady: boolean;
  hasSidebar: boolean;
  activeMode: string | null;
}> {
  const url = page.url();
  if (isGoogleAuthUrl(url)) {
    return {
      url,
      inAuthFlow: true,
      hasSignInButton: true,
      composerReady: false,
      hasSidebar: false,
      activeMode: null,
    };
  }

  return page.evaluate(
    ({ composerSelector, modeLabelSelector }) => {
      const composer = document.querySelector(composerSelector);
      const sidebar =
        document.querySelector("bard-sidenav") ||
        document.querySelector('[data-test-id="all-conversations"]') ||
        document.querySelector('gem-nav-list-item[data-test-id="new-chat-button"]');

      const signInEl = Array.from(document.querySelectorAll("a, button")).find((el) => {
        const href = (el as HTMLAnchorElement).href || "";
        const text = (el.textContent || "").trim().toLowerCase();
        if (href.includes("accounts.google.com/ServiceLogin")) return true;
        return text === "sign in" || text === "đăng nhập";
      });

      const modeEl = document.querySelector(modeLabelSelector);
      const rawAriaMode = modeEl?.getAttribute("aria-label") || "";
      const ariaModeMatch = rawAriaMode.match(/(?:hiện tại là|currently)\s+(.+)$/i);
      const activeMode =
        ariaModeMatch?.[1]?.trim() ||
        (modeEl ? ((modeEl as HTMLElement).innerText || modeEl.textContent || "").trim().replace(/\s+/g, " ") : null);

      return {
        url: window.location.href,
        inAuthFlow: false,
        hasSignInButton: Boolean(signInEl),
        composerReady: Boolean(composer),
        hasSidebar: Boolean(sidebar),
        activeMode: activeMode || null,
      };
    },
    { composerSelector: COMPOSER_SELECTOR, modeLabelSelector: MODE_LABEL_SELECTOR }
  );
}

export async function openBrowserSession(options?: {
  headless?: boolean;
}): Promise<AuthStatus> {
  const headless = options?.headless ?? false;
  return withPageLock(async () => {
    const { page, config, launchedNew, headless: runningHeadless } = await getGeminiPage({
      autoLaunch: true,
      ensureLoaded: true,
      headless,
      relaunchModeIfDifferent: true,
    });
    if (!page) {
      return {
        browserRunning: false,
        headless: false,
        cdpUrl: config.cdpUrl,
        browserPath: config.browserPath,
        userDataDir: config.userDataDir,
        authenticated: false,
        inAuthFlow: false,
        currentUrl: null,
        conversationId: null,
        composerReady: false,
        activeMode: null,
        message: "Không mở được trình duyệt CDP.",
      };
    }

    if (!runningHeadless) {
      try {
        await page.bringToFront();
      } catch {
        // Ignore focus errors if OS window focus is restricted
      }
    }

    await sleep(launchedNew ? 2000 : 600);
    return buildAuthStatusFromPage(page, config, runningHeadless);
  });
}

export async function closeBrowserSession(): Promise<{ closed: boolean; message: string }> {
  return withPageLock(async () => {
    const closed = await closeCdpBrowser();
    return {
      closed,
      message: closed
        ? "Đã đóng phiên trình duyệt Gemini Web CDP. Lần gọi tool tiếp theo sẽ tự chạy ngầm ở chế độ headless."
        : "Không có phiên trình duyệt Gemini Web CDP nào đang chạy.",
    };
  });
}

export async function getAuthStatus(options?: { autoLaunch?: boolean }): Promise<AuthStatus> {
  return withPageLock(async () => {
    const config = getBrowserConfig();
    const { page, launchedNew, headless } = await getGeminiPage({
      autoLaunch: options?.autoLaunch ?? false,
      ensureLoaded: options?.autoLaunch ?? false,
    });

    if (!page) {
      return {
        browserRunning: false,
        headless: false,
        cdpUrl: config.cdpUrl,
        browserPath: config.browserPath,
        userDataDir: config.userDataDir,
        authenticated: false,
        inAuthFlow: false,
        currentUrl: null,
        conversationId: null,
        composerReady: false,
        activeMode: null,
        message:
          "Trình duyệt Gemini Web CDP chưa chạy. Lần đầu hãy gọi gemini_open_browser (headless: false) để đăng nhập 1 lần; sau đó các tool sẽ tự chạy ngầm ở chế độ headless không hiện cửa sổ.",
      };
    }

    if (launchedNew) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const status = await buildAuthStatusFromPage(page, config, headless);
        if (status.authenticated || status.inAuthFlow) {
          return status;
        }
        await sleep(400);
      }
    }

    return buildAuthStatusFromPage(page, config, headless);
  });
}

async function buildAuthStatusFromPage(
  page: Page,
  config: ReturnType<typeof getBrowserConfig>,
  headless: boolean
): Promise<AuthStatus> {
  const state = await inspectPageState(page);
  const authenticated =
    /gemini\.google\.com/i.test(state.url) &&
    !state.inAuthFlow &&
    !state.hasSignInButton &&
    (state.composerReady || state.hasSidebar);

  const modeTag = headless ? "chạy ngầm headless" : "cửa sổ hiển thị";
  let message: string;
  if (authenticated) {
    message = `Đã đăng nhập Gemini Web sẵn sàng (${modeTag}${state.activeMode ? `, chế độ: ${state.activeMode}` : ""}).`;
  } else if (state.inAuthFlow || state.hasSignInButton) {
    message = headless
      ? "Phiên chạy ngầm chưa đăng nhập Google. Hãy gọi gemini_open_browser (headless: false) để đăng nhập 1 lần, sau đó chuyển lại sang chạy ngầm."
      : "Chưa đăng nhập Google trên cửa sổ trình duyệt Gemini Web MCP. Hãy đăng nhập trực tiếp trên cửa sổ vừa mở, sau đó đóng cửa sổ hoặc gọi gemini_open_browser(headless: true) để chạy ngầm.";
  } else {
    message =
      "Trình duyệt đã mở nhưng trang Gemini Web chưa tải xong hoàn toàn. Hãy thử lại sau vài giây.";
  }

  return {
    browserRunning: true,
    headless,
    cdpUrl: config.cdpUrl,
    browserPath: config.browserPath,
    userDataDir: config.userDataDir,
    authenticated,
    inAuthFlow: state.inAuthFlow,
    currentUrl: state.url,
    conversationId: extractConversationIdFromUrl(state.url),
    composerReady: state.composerReady,
    activeMode: state.activeMode,
    message,
  };
}

async function requireAuthenticatedPage(): Promise<Page> {
  const { page, launchedNew } = await getGeminiPage({
    autoLaunch: true,
    ensureLoaded: true,
  });

  if (!page) {
    throw new Error(
      "Không thể kết nối trình duyệt Gemini Web. Hãy gọi gemini_open_browser trước."
    );
  }

  if (launchedNew) {
    await sleep(2000);
  }

  // Wait briefly for Gemini SPA shell if page just loaded
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const state = await inspectPageState(page);
    if (state.inAuthFlow || state.hasSignInButton) {
      throw new Error(
        "Cần đăng nhập tài khoản Google trên cửa sổ trình duyệt Gemini Web MCP (profile riêng). Hãy gọi gemini_open_browser, đăng nhập 1 lần trên cửa sổ đó rồi thử lại."
      );
    }
    if (/gemini\.google\.com/i.test(state.url) && (state.composerReady || state.hasSidebar)) {
      return page;
    }
    await sleep(400);
  }

  throw new Error(
    `Trang Gemini Web chưa sẵn sàng sau 10 giây (URL hiện tại: ${page.url()}). Hãy gọi gemini_open_browser để kiểm tra.`
  );
}

async function ensureSidebarOpen(page: Page): Promise<void> {
  const isReadyWithTitles = async () =>
    page.evaluate(() => {
      const convs = Array.from(
        document.querySelectorAll('gem-nav-list-item[data-test-id="conversation"]')
      );
      if (convs.length === 0) return false;
      const hasVisibleTitle = convs.some((item) => {
        const rect = item.getBoundingClientRect();
        const titleText = (
          item.querySelector("span.title-text")?.textContent ||
          item.querySelector("a")?.getAttribute("aria-label") ||
          ""
        ).trim();
        return rect.width > 80 && rect.height > 10 && titleText.length > 0;
      });
      return hasVisibleTitle;
    });

  if (await isReadyWithTitles()) return;

  const toggleSelectors = [
    'button[aria-label*="Mở trình đơn"]',
    'button[aria-label*="Open menu"]',
    'button[aria-label*="Mở thanh bên"]',
    'button[aria-label*="Expand"]',
    'button:has(mat-icon[fonticon="side_nav"])',
    'button:has(mat-icon[fonticon="menu"])',
    ".close-sidenav-button button",
    'button[data-test-id="side-nav-menu-button"]',
  ];

  for (const sel of toggleSelectors) {
    const btn = page.locator(sel).first();
    if ((await btn.count()) > 0 && (await btn.isVisible())) {
      const expanded = await btn.getAttribute("aria-expanded").catch(() => null);
      if (expanded === "true") continue;
      await btn.click();
      await sleep(700);
      if (await isReadyWithTitles()) return;
    }
  }
}

export async function listConversations(options?: {
  limit?: number;
  query?: string;
  scrollMore?: number;
}): Promise<{ conversations: ConversationSummary[]; totalVisible: number }> {
  return withPageLock(async () => {
    const page = await requireAuthenticatedPage();
    await ensureSidebarOpen(page);

    const limit = Math.max(1, Math.min(options?.limit ?? 20, 100));
    const scrollMore = Math.max(0, Math.min(options?.scrollMore ?? 0, 10));
    const query = options?.query?.trim().toLowerCase() ?? "";

    // Wait briefly for sidebar conversation items to populate
    try {
      await page.waitForSelector('gem-nav-list-item[data-test-id="conversation"]', {
        timeout: 5000,
      });
    } catch {
      // May legitimately have 0 conversations
    }

    for (let i = 0; i < scrollMore; i++) {
      const before = await page.locator('gem-nav-list-item[data-test-id="conversation"]').count();
      await page.evaluate(() => {
        const scroller =
          document.querySelector("bard-sidenav infinite-scroller") ||
          document.querySelector("side-navigation-content infinite-scroller") ||
          document.querySelector('[data-test-id="all-conversations"]')?.closest("infinite-scroller");
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      });
      await sleep(700);
      const after = await page.locator('gem-nav-list-item[data-test-id="conversation"]').count();
      if (after <= before) break;
    }

    const rawItems = await page.evaluate(() => {
      const nodes = Array.from(
        document.querySelectorAll('gem-nav-list-item[data-test-id="conversation"]')
      );
      const results: Array<{ id: string; url: string; title: string; pinned: boolean }> = [];
      const seen = new Set<string>();

      for (const item of nodes) {
        const anchor = item.querySelector("a") as HTMLAnchorElement | null;
        const rawDataId = item.getAttribute("data-conversation-id") || "";
        const href = anchor?.getAttribute("href") || "";

        let id = rawDataId.replace(/^c_/i, "").trim();
        if (!id && href) {
          const m = href.match(/\/(?:u\/\d+\/)?app\/([a-f0-9]{8,})/i);
          if (m) id = m[1];
        }
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const titleEl = item.querySelector("span.title-text");
        const title = (
          titleEl?.textContent ||
          anchor?.getAttribute("aria-label") ||
          item.textContent ||
          ""
        )
          .trim()
          .replace(/\s+/g, " ");

        const pinned = Boolean(
          item.querySelector('.conversation-pin-icon, mat-icon[fonticon="push_pin"]')
        );

        results.push({
          id,
          url: `https://gemini.google.com/app/${id}`,
          title: title || "(Không có tiêu đề)",
          pinned,
        });
      }
      return results;
    });

    const filtered = query
      ? rawItems.filter(
          (c) => c.title.toLowerCase().includes(query) || c.id.toLowerCase().includes(query)
        )
      : rawItems;

    return {
      conversations: filtered.slice(0, limit),
      totalVisible: filtered.length,
    };
  });
}

async function extractTurnsFromPage(
  page: Page,
  includeThoughts: boolean
): Promise<{
  title: string | null;
  activeMode: string | null;
  turns: ConversationTurn[];
}> {
  return page.evaluate(
    ({ includeThoughtsArg, modeLabelSelector }) => {
      function serializeNode(node: Node, listDepth = 0): string {
        if (node.nodeType === Node.TEXT_NODE) {
          return node.textContent || "";
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
          return "";
        }

        const el = node as HTMLElement;
        const tag = el.tagName.toLowerCase();

        // Skip UI buttons, icons, copy toolbars, and visually hidden labels
        if (
          tag === "button" ||
          tag === "mat-icon" ||
          tag === "gem-icon-button" ||
          tag === "svg" ||
          tag === "script" ||
          tag === "style" ||
          el.classList.contains("code-block-decoration") ||
          el.classList.contains("cdk-visually-hidden") ||
          el.classList.contains("buttons")
        ) {
          return "";
        }

        // Handle Gemini's <code-block> custom element cleanly
        if (tag === "code-block") {
          const langLabel = (
            el.querySelector(".code-block-decoration span")?.textContent || ""
          )
            .trim()
            .toLowerCase();
          const codeEl = el.querySelector("pre code") || el.querySelector("pre");
          const classMatch = (codeEl?.className || "").match(/language-([a-z0-9_+#-]+)/i);
          const lang = langLabel || (classMatch ? classMatch[1] : "");
          const rawCode = (codeEl?.textContent || "").replace(/\n$/, "");
          return `\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
        }

        if (tag === "pre") {
          const codeEl = el.querySelector("code") || el;
          const classMatch = (codeEl.className || "").match(/language-([a-z0-9_+#-]+)/i);
          const lang = classMatch ? classMatch[1] : "";
          const rawCode = (codeEl.textContent || "").replace(/\n$/, "");
          return `\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
        }

        if (tag === "code") {
          const text = (el.textContent || "").trim();
          return text ? `\`${text}\`` : "";
        }

        if (tag === "br") return "\n";
        if (tag === "hr") return "\n---\n\n";

        if (/^h[1-6]$/.test(tag)) {
          const level = Number(tag[1]);
          const inner = childrenToMd(el, listDepth).trim();
          return inner ? `\n${"#".repeat(level)} ${inner}\n\n` : "";
        }

        if (tag === "p") {
          const inner = childrenToMd(el, listDepth).trim();
          return inner ? `${inner}\n\n` : "";
        }

        if (tag === "strong" || tag === "b") {
          const inner = childrenToMd(el, listDepth).trim();
          return inner ? `**${inner}**` : "";
        }

        if (tag === "em" || tag === "i") {
          const inner = childrenToMd(el, listDepth).trim();
          return inner ? `*${inner}*` : "";
        }

        if (tag === "a") {
          const href = el.getAttribute("href") || "";
          const text = childrenToMd(el, listDepth).trim() || href;
          if (!href || href.startsWith("javascript:")) return text;
          return `[${text}](${href})`;
        }

        if (tag === "blockquote") {
          const inner = childrenToMd(el, listDepth).trim();
          if (!inner) return "";
          const quoted = inner
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n");
          return `\n${quoted}\n\n`;
        }

        if (tag === "ul" || tag === "ol") {
          const items = Array.from(el.children).filter(
            (c) => c.tagName.toLowerCase() === "li"
          );
          const indent = "  ".repeat(listDepth);
          const lines = items.map((li, idx) => {
            const prefix = tag === "ol" ? `${idx + 1}. ` : "- ";
            const content = childrenToMd(li, listDepth + 1)
              .trim()
              .replace(/\n{2,}/g, "\n")
              .replace(/\n/g, `\n${indent}  `);
            return `${indent}${prefix}${content}`;
          });
          return `\n${lines.join("\n")}\n${listDepth === 0 ? "\n" : ""}`;
        }

        if (tag === "table") {
          const rows = Array.from(el.querySelectorAll("tr"));
          if (rows.length === 0) return "";
          const mdRows = rows.map((tr) => {
            const cells = Array.from(tr.querySelectorAll("th, td")).map((cell) =>
              childrenToMd(cell, listDepth)
                .trim()
                .replace(/\n+/g, " ")
                .replace(/\|/g, "\\|")
            );
            return `| ${cells.join(" | ")} |`;
          });
          if (mdRows.length >= 1) {
            const colCount = rows[0].querySelectorAll("th, td").length;
            const sep = `| ${Array(Math.max(1, colCount)).fill("---").join(" | ")} |`;
            mdRows.splice(1, 0, sep);
          }
          return `\n${mdRows.join("\n")}\n\n`;
        }

        return childrenToMd(el, listDepth);
      }

      function childrenToMd(el: Element, listDepth: number): string {
        let out = "";
        for (const child of Array.from(el.childNodes)) {
          out += serializeNode(child, listDepth);
        }
        return out;
      }

      function elementToMarkdown(root: Element | null): string {
        if (!root) return "";
        const md = serializeNode(root, 0)
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        if (md) return md;
        return ((root as HTMLElement).innerText || root.textContent || "").trim();
      }

      const containers = Array.from(document.querySelectorAll("div.conversation-container"));
      const turns: Array<{
        turnIndex: number;
        turnId: string | null;
        user: string;
        model: string;
        thoughts?: string;
      }> = [];

      containers.forEach((container, index) => {
        const userEl =
          container.querySelector("user-query .query-text") ||
          container.querySelector("user-query");
        const modelEl =
          container.querySelector("model-response message-content .markdown.markdown-main-panel") ||
          container.querySelector("model-response message-content .markdown") ||
          container.querySelector("model-response message-content");

        const userText = ((userEl as HTMLElement | null)?.innerText || userEl?.textContent || "").trim();
        const modelMarkdown = elementToMarkdown(modelEl);

        const turn: {
          turnIndex: number;
          turnId: string | null;
          user: string;
          model: string;
          thoughts?: string;
        } = {
          turnIndex: index + 1,
          turnId: container.getAttribute("id") || null,
          user: userText,
          model: modelMarkdown,
        };

        if (includeThoughtsArg) {
          const thoughtEl =
            container.querySelector("model-response .thoughts-content") ||
            container.querySelector("model-response thinking-overlay");
          const thoughts = (
            (thoughtEl as HTMLElement | null)?.innerText ||
            thoughtEl?.textContent ||
            ""
          ).trim();
          if (thoughts) {
            turn.thoughts = thoughts;
          }
        }

        if (turn.user || turn.model) {
          turns.push(turn);
        }
      });

      // Fallback if page has standalone user-query/model-response outside div.conversation-container
      if (turns.length === 0) {
        const users = Array.from(document.querySelectorAll("user-query"));
        const models = Array.from(document.querySelectorAll("model-response"));
        const count = Math.max(users.length, models.length);
        for (let i = 0; i < count; i++) {
          const u = users[i]?.querySelector(".query-text") || users[i];
          const m =
            models[i]?.querySelector("message-content .markdown.markdown-main-panel") ||
            models[i]?.querySelector("message-content");
          turns.push({
            turnIndex: i + 1,
            turnId: null,
            user: ((u as HTMLElement | null)?.innerText || u?.textContent || "").trim(),
            model: elementToMarkdown(m || null),
          });
        }
      }

      // Active conversation title from sidebar or document title
      const currentIdMatch = window.location.href.match(/\/(?:u\/\d+\/)?app\/([a-f0-9]{8,})/i);
      let title: string | null = null;
      if (currentIdMatch) {
        const activeNav = document.querySelector(
          `gem-nav-list-item[data-conversation-id="c_${currentIdMatch[1]}"] span.title-text`
        );
        if (activeNav?.textContent?.trim()) {
          title = activeNav.textContent.trim();
        }
      }
      if (!title && document.title && document.title !== "Google Gemini") {
        title = document.title.replace(/\s*[-–|]\s*Google Gemini$/i, "").trim();
      }

      const modeEl = document.querySelector(modeLabelSelector);
      const rawAriaMode = modeEl?.getAttribute("aria-label") || "";
      const ariaModeMatch = rawAriaMode.match(/(?:hiện tại là|currently)\s+(.+)$/i);
      const activeMode =
        ariaModeMatch?.[1]?.trim() ||
        (modeEl ? ((modeEl as HTMLElement).innerText || modeEl.textContent || "").trim().replace(/\s+/g, " ") : null);

      return { title, activeMode, turns };
    },
    { includeThoughtsArg: includeThoughts, modeLabelSelector: MODE_LABEL_SELECTOR }
  );
}

async function navigateToConversation(page: Page, conversationId: string): Promise<void> {
  const { id, url } = normalizeConversationId(conversationId);
  const currentId = extractConversationIdFromUrl(page.url());
  if (currentId && currentId.toLowerCase() === id.toLowerCase()) {
    return;
  }

  // Fast path: if the conversation link is already in the sidebar, click it for SPA navigation
  const sidebarLink = page
    .locator(`gem-nav-list-item[data-conversation-id="c_${id}"] a`)
    .first();

  if ((await sidebarLink.count()) > 0 && (await sidebarLink.isVisible())) {
    await sidebarLink.click();
    try {
      await page.waitForURL(new RegExp(`/app/${id}`, "i"), { timeout: 8000 });
    } catch {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    }
  } else {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  }

  // Wait for conversation turns or composer to render
  try {
    await page.waitForSelector("div.conversation-container, user-query, model-response", {
      timeout: 12000,
    });
  } catch {
    await page.waitForSelector(COMPOSER_SELECTOR, { timeout: 5000 }).catch(() => undefined);
  }
  await sleep(400);
}

export async function readConversation(options?: {
  conversationId?: string;
  loadFullHistory?: boolean;
  lastNTurns?: number;
  includeThoughts?: boolean;
}): Promise<ReadConversationResult> {
  return withPageLock(async () => {
    const page = await requireAuthenticatedPage();

    if (options?.conversationId) {
      await navigateToConversation(page, options.conversationId);
    }

    if (options?.loadFullHistory) {
      for (let i = 0; i < 12; i++) {
        const before = await page.locator("div.conversation-container").count();
        await page.evaluate(() => {
          const scroller =
            document.querySelector("div#chat-history") ||
            document.querySelector('infinite-scroller[data-test-id="chat-history-container"]');
          if (scroller) {
            scroller.scrollTop = 0;
          }
        });
        await sleep(700);
        const after = await page.locator("div.conversation-container").count();
        if (after <= before) break;
      }
    }

    const extracted = await extractTurnsFromPage(page, options?.includeThoughts ?? false);
    const totalTurns = extracted.turns.length;
    const turns =
      options?.lastNTurns && options.lastNTurns > 0
        ? extracted.turns.slice(-options.lastNTurns)
        : extracted.turns;

    const currentUrl = page.url();
    return {
      conversationId: extractConversationIdFromUrl(currentUrl),
      url: currentUrl,
      title: extracted.title,
      activeMode: extracted.activeMode,
      totalTurns,
      returnedTurns: turns.length,
      turns,
    };
  });
}

async function readModeOptionsFromOpenMenu(page: Page): Promise<ModeOption[]> {
  return page.evaluate(() => {
    const radioItems = Array.from(
      document.querySelectorAll('.cdk-overlay-pane [role="menuitemradio"]')
    );
    const items =
      radioItems.length > 0
        ? radioItems
        : Array.from(
            document.querySelectorAll(
              '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane .mat-mdc-menu-item, .cdk-overlay-pane button.bard-mode-list-button'
            )
          );

    const results: Array<{ name: string; description: string; selected: boolean }> = [];
    const seen = new Set<string>();

    for (const el of items) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (el.classList.contains("expandable") || el.closest(".expandable")) continue;

      const rawText = ((el as HTMLElement).innerText || el.textContent || "").trim();
      if (!rawText) continue;

      const lines = rawText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const name = lines[0] || rawText;
      const description = lines.slice(1).join(" ");
      const key = `${name}|${description}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const selected =
        el.getAttribute("aria-checked") === "true" ||
        el.getAttribute("aria-selected") === "true" ||
        el.classList.contains("selected") ||
        el.classList.contains("is-selected") ||
        Boolean(el.querySelector('mat-icon[fonticon="check"], mat-icon[fonticon="check_circle"]'));

      results.push({ name, description, selected });
    }
    return results;
  });
}

async function readActiveModeLabel(page: Page): Promise<string | null> {
  return page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const aria = el.getAttribute("aria-label") || "";
    const m = aria.match(/(?:hiện tại là|currently)\s+(.+)$/i);
    if (m?.[1]?.trim()) return m[1].trim();
    const txt = ((el as HTMLElement).innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    return txt || null;
  }, MODE_LABEL_SELECTOR);
}

export async function listModes(): Promise<{
  currentMode: string | null;
  availableModes: ModeOption[];
}> {
  return withPageLock(async () => {
    const page = await requireAuthenticatedPage();

    const modeBtn = page.locator(MODE_BUTTON_SELECTOR).first();
    try {
      await modeBtn.waitFor({ state: "visible", timeout: 5000 });
    } catch {
      return { currentMode: null, availableModes: [] };
    }

    const currentMode = await readActiveModeLabel(page);

    await modeBtn.click();
    await sleep(450);

    const availableModes = await readModeOptionsFromOpenMenu(page);
    await page.keyboard.press("Escape").catch(() => undefined);
    await sleep(200);

    return { currentMode, availableModes };
  });
}

async function selectModeOnPage(page: Page, targetMode: string): Promise<string | null> {
  const normalizedTarget = targetMode.trim().toLowerCase();
  const modeBtn = page.locator(MODE_BUTTON_SELECTOR).first();
  if ((await modeBtn.count()) === 0) {
    return null;
  }

  const currentLabel = (await readActiveModeLabel(page)) ?? "";

  if (currentLabel.toLowerCase().includes(normalizedTarget)) {
    return currentLabel;
  }

  await modeBtn.click();
  await sleep(450);

  const clicked = await page.evaluate((target) => {
    const items = Array.from(
      document.querySelectorAll(
        '.cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane .mat-mdc-menu-item, .cdk-overlay-pane button.bard-mode-list-button'
      )
    );
    for (const el of items) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (el.classList.contains("expandable")) continue;
      const text = ((el as HTMLElement).innerText || el.textContent || "").trim().toLowerCase();
      if (text.includes(target)) {
        (el as HTMLElement).click();
        return true;
      }
    }
    return false;
  }, normalizedTarget);

  if (!clicked) {
    await page.keyboard.press("Escape").catch(() => undefined);
    throw new Error(
      `Không tìm thấy chế độ/model khớp với "${targetMode}" trong menu của Gemini Web. Hãy gọi gemini_list_modes để xem danh sách chế độ hiện có.`
    );
  }

  await sleep(400);
  return (await readActiveModeLabel(page)) ?? targetMode;
}

async function startFreshChat(page: Page): Promise<void> {
  const currentUrl = page.url();
  const hasExistingConv = Boolean(extractConversationIdFromUrl(currentUrl));
  const turnCount = await page.locator("div.conversation-container, model-response").count();

  if (!hasExistingConv && turnCount === 0 && /gemini\.google\.com\/(?:u\/\d+\/)?app/i.test(currentUrl)) {
    return;
  }

  // Fast SPA click on New Chat if available
  const newChatLink = page
    .locator('gem-nav-list-item[data-test-id="new-chat-button"] a')
    .first();

  if ((await newChatLink.count()) > 0 && (await newChatLink.isVisible())) {
    await newChatLink.click();
    await sleep(600);
  } else {
    await page.goto(GEMINI_HOME_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  }

  await page.waitForSelector(COMPOSER_SELECTOR, { timeout: 15000 });
  await sleep(400);
}

async function insertPromptIntoComposer(page: Page, prompt: string): Promise<void> {
  const editor = page.locator(COMPOSER_SELECTOR).first();
  await editor.waitFor({ state: "visible", timeout: 15000 });
  await editor.click();
  await sleep(100);

  // Clear any leftover draft text
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await sleep(100);

  // Primary: native execCommand('insertText') preserves newlines in Quill without triggering Enter submit
  const insertedText = await page.evaluate(
    ({ selector, text }) => {
      const el = document.querySelector(selector) as HTMLElement | null;
      if (!el) return "";
      el.focus();
      document.execCommand("insertText", false, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return (el.innerText || el.textContent || "").trim();
    },
    { selector: COMPOSER_SELECTOR, text: prompt }
  );

  if (insertedText.length > 0) {
    return;
  }

  // Fallback: line-by-line keyboard insertText with Shift+Enter for newlines
  const lines = prompt.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      await page.keyboard.insertText(lines[i]);
    }
    if (i < lines.length - 1) {
      await page.keyboard.press("Shift+Enter");
    }
  }
}

async function clickSendButton(page: Page): Promise<void> {
  await sleep(250);

  const sendSelectors = [
    'input-area-v2 button:has(mat-icon[fonticon="arrow_upward"])',
    'input-area-v2 button:has(mat-icon[fonticon="send"])',
    'input-area-v2 button[aria-label*="Gửi"]',
    'input-area-v2 button[aria-label*="Send"]',
    'button.send-button:not(.stop)',
    'button[data-test-id="send-button"]',
    '.send-button-container button:not(.stop)',
  ];

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    for (const sel of sendSelectors) {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0 && (await btn.isVisible())) {
        const disabled = await btn.isDisabled().catch(() => false);
        if (!disabled) {
          await btn.click();
          return;
        }
      }
    }
    await sleep(150);
  }

  // Fallback: Enter key submits the prompt in Gemini Web
  await page.keyboard.press("Enter");
}

export async function askGemini(options: {
  prompt: string;
  conversationId?: string;
  newChat?: boolean;
  mode?: string;
  timeoutSeconds?: number;
  includeThoughts?: boolean;
}): Promise<AskGeminiResult> {
  const prompt = options.prompt.trim();
  if (!prompt) {
    throw new Error("prompt không được để trống.");
  }

  return withPageLock(async () => {
    const startedAt = Date.now();
    const page = await requireAuthenticatedPage();

    if (options.conversationId) {
      await navigateToConversation(page, options.conversationId);
    } else if (options.newChat !== false) {
      await startFreshChat(page);
    }

    let activeMode: string | null = null;
    if (options.mode) {
      activeMode = await selectModeOnPage(page, options.mode);
    } else {
      activeMode = await page
        .locator(MODE_LABEL_SELECTOR)
        .first()
        .innerText()
        .then((t) => t.trim().replace(/\s+/g, " "))
        .catch(() => null);
    }

    const beforeState = await page.evaluate(() => ({
      modelCount: document.querySelectorAll("model-response").length,
      userCount: document.querySelectorAll("user-query").length,
    }));

    await insertPromptIntoComposer(page, prompt);
    await clickSendButton(page);

    const timeoutMs = Math.max(15, Math.min(options.timeoutSeconds ?? 180, 600)) * 1000;
    const deadline = Date.now() + timeoutMs;

    let responseStarted = false;
    let lastText = "";
    let lastChangeAt = Date.now();
    let timedOut = true;

    while (Date.now() < deadline) {
      await sleep(350);

      const probe = await page.evaluate((prevModelCount) => {
        const modelResponses = Array.from(document.querySelectorAll("model-response"));
        const modelCount = modelResponses.length;
        const latest = modelResponses[modelCount - 1] || null;

        const stopBtn = Array.from(
          document.querySelectorAll(
            'button.stop, .send-button.stop, button[aria-label*="Dừng"], button[aria-label*="Stop"], button:has(.stop-icon), button:has(mat-icon[fonticon="stop"])'
          )
        ).find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });

        const hasPendingRequest = document.querySelectorAll("pending-request").length > 0;

        const hasBusy = Boolean(
          hasPendingRequest ||
            latest?.querySelector('[aria-busy="true"]') ||
            latest?.querySelector(".processing-state-visible") ||
            latest?.querySelector(".thoughts-streaming")
        );

        const hasCompleteFooter = Boolean(
          latest?.querySelector(".response-footer.complete") ||
            latest?.querySelector("message-actions")
        );

        const mdEl =
          latest?.querySelector("message-content .markdown.markdown-main-panel") ||
          latest?.querySelector("message-content .markdown") ||
          latest?.querySelector("message-content");

        const rawText = ((mdEl as HTMLElement | null)?.innerText || mdEl?.textContent || "").trim();

        return {
          modelCount,
          hasNewModelResponse: modelCount > prevModelCount,
          isGenerating: Boolean(stopBtn) || hasBusy,
          hasCompleteFooter,
          rawText,
        };
      }, beforeState.modelCount);

      if (probe.hasNewModelResponse || probe.isGenerating) {
        responseStarted = true;
      }

      if (probe.hasNewModelResponse && probe.rawText !== lastText) {
        lastText = probe.rawText;
        lastChangeAt = Date.now();
      }

      if (responseStarted && probe.hasNewModelResponse && !probe.isGenerating && lastText.length > 0) {
        const stableForMs = Date.now() - lastChangeAt;
        if (probe.hasCompleteFooter && stableForMs >= 500) {
          timedOut = false;
          break;
        }
        if (stableForMs >= 1800) {
          timedOut = false;
          break;
        }
      }
    }

    // Small settle delay so URL (/app/<new_id>) and final DOM state flush cleanly
    await sleep(300);

    const extracted = await extractTurnsFromPage(page, options.includeThoughts ?? false);
    const lastTurn = extracted.turns[extracted.turns.length - 1];
    const currentUrl = page.url();

    return {
      conversationId: extractConversationIdFromUrl(currentUrl),
      url: currentUrl,
      mode: extracted.activeMode || activeMode,
      prompt,
      response: lastTurn?.model || lastText || "",
      thoughts: lastTurn?.thoughts,
      turnCount: extracted.turns.length,
      elapsedMs: Date.now() - startedAt,
      timedOut,
    };
  });
}
