// AI Studio chat flow (selectors verified headless against the live site).
export const DEFAULT_MODEL = "gemini-3.8-flash";
const MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function newChatUrl(model = DEFAULT_MODEL) {
  return `https://aistudio.google.com/prompts/new_chat?model=${encodeURIComponent(model)}`;
}

export const NEW_CHAT_URL = newChatUrl();

/**
 * Model slug from ./config.json ({"model": "gemini-..."}), read every run.
 * Falls back to DEFAULT_MODEL when the file or field is absent.
 */
export async function resolveModel(configPath = "./config.json") {
  const file = Bun.file(configPath);
  if (!(await file.exists())) return DEFAULT_MODEL;
  let cfg;
  try {
    cfg = await file.json();
  } catch {
    throw new Error(`Invalid JSON in ${configPath}. Expected e.g. {"model": "${DEFAULT_MODEL}"}.`);
  }
  const model = typeof cfg?.model === "string" ? cfg.model.trim() : "";
  if (!model) return DEFAULT_MODEL;
  if (!MODEL_RE.test(model)) {
    throw new Error(
      `Invalid "model" in ${configPath}: ${JSON.stringify(model)}. Use a model slug like ${DEFAULT_MODEL}.`,
    );
  }
  return model;
}

const PROMPT_BOX = 'textarea[aria-label="Enter a prompt"]';
const SYS_CARD = "[data-test-system-instructions-card]";
const SYS_BOX = 'textarea[aria-label="System instructions"]';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const retryable = (msg) => Object.assign(new Error(msg), { retryable: true });

export async function gotoNewChat(page, model = DEFAULT_MODEL) {
  const url = newChatUrl(model);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(PROMPT_BOX, { timeout: 30000 });
  return url;
}

export async function setSystemInstructions(page, text) {
  await page.click(SYS_CARD);
  await page.waitForSelector(SYS_BOX, { timeout: 15000 });
  await page.fill(SYS_BOX, text);
  // Site autosaves to localStorage ~1s after typing stops (key
  // aistudio_all_system_instructions, [{title, text}]). Poll for the text
  // instead of a fixed sleep; proceed after 10s regardless.
  const marker = text.split("\n")[0].slice(0, 40);
  const start = Date.now();
  for (;;) {
    const saved = await page.evaluate(
      (m) => (localStorage.getItem("aistudio_all_system_instructions") || "").includes(m),
      marker,
    );
    if (saved || Date.now() - start > 10000) break;
    await sleep(500);
  }
  await page.keyboard.press("Escape");
}

/**
 * Wait until the pasted file finishes loading into the prompt box.
 * Loading chip reads e.g. "probe.txt Loading..."; loaded chip reads
 * e.g. "probe.txt 12 tokens". Production files can take 5+ minutes.
 */
export async function waitForAttachmentReady(
  page,
  { intervalMs = 3000, timeoutMs = 10 * 60 * 1000 } = {},
) {
  await page.waitForSelector("ms-prompt-media", { timeout: 60000 });
  const start = Date.now();
  for (;;) {
    const s = await page.evaluate(() => {
      const m = document.querySelector("ms-prompt-media");
      const popups = [
        ...document.querySelectorAll(
          "[role=alert], mat-snack-bar-container, .mat-mdc-snack-bar-label, [aria-live=assertive]",
        ),
      ]
        .map((e) => (e.innerText || "").trim())
        .filter(Boolean);
      if (!m) return { present: false, popups };
      const text = m.innerText || "";
      return {
        present: true,
        ready: /\d+\s+tokens/i.test(text) && !/loading/i.test(text),
        failed: /fail|error|unsupported|too large/i.test(text),
        text: text.slice(0, 200),
        popups: popups.slice(0, 3),
      };
    });
    const popupFail = (s.popups || []).find((t) => /fail/i.test(t));
    if (popupFail) {
      throw retryable(`File load popup: ${popupFail.slice(0, 150)}`);
    }
    if (!s.present) {
      throw retryable("Attachment chip disappeared while the file was loading");
    }
    if (s.failed) throw retryable(`Attachment failed: ${s.text}`);
    if (s.ready) return s;
    if (Date.now() - start > timeoutMs) {
      throw retryable(
        `Timed out waiting for file to load (last chip: ${s.text})`,
      );
    }
    await sleep(intervalMs);
  }
}

export async function runPrompt(page, { timeoutMs = 60000 } = {}) {
  // Never click Run while it is disabled (e.g. file still loading).
  const start = Date.now();
  for (;;) {
    const enabled = await page.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find((b) =>
        /^run/i.test((b.getAttribute("aria-label") || b.innerText || "").trim()),
      );
      if (!btn) return "missing";
      return btn.disabled || btn.getAttribute("aria-disabled") === "true" ? "disabled" : "ok";
    });
    if (enabled === "ok") break;
    if (enabled === "missing") throw new Error("Run button not found");
    if (Date.now() - start > timeoutMs) {
      throw retryable("Run button stayed disabled (file may still be loading)");
    }
    await sleep(1000);
  }
  await sleep(1000);
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) =>
      /^run/i.test((b.getAttribute("aria-label") || b.innerText || "").trim()),
    );
    if (!btn) throw new Error("Run button not found");
    btn.click();
  });
}

/**
 * Attach a local file directly via the hidden <input type=file>
 * (driver-level setInputFiles — no native picker, no clipboard).
 * Verified in Camoucat/Firefox with 38 MB and 57 MB audio files.
 */
export async function attachFile(page, filePath) {
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles(filePath, { timeout: 180000 });
}

/**
 * Done = Stop button gone + Run button back + last-turn text stable.
 * Polls only the last turn's text (not whole-body innerText/layout) so
 * minutes-long generations stay cheap on low-end hardware.
 * (Stop matches /stop/i anywhere: its label is "progress_activity Stop".)
 */
export async function waitForDone(
  page,
  { intervalMs = 2000, stableRounds = 2, timeoutMs = 30 * 60 * 1000 } = {},
) {
  const start = Date.now();
  let lastLen = -1;
  let stable = 0;
  for (;;) {
    await sleep(intervalMs);
    const s = await page.evaluate(() => {
      const labels = [...document.querySelectorAll("button")].map((b) =>
        (b.getAttribute("aria-label") || b.innerText || "").trim(),
      );
      const turns = document.querySelectorAll("ms-chat-turn");
      const last = turns[turns.length - 1];
      return {
        stop: labels.some((l) => /stop/i.test(l)),
        run: labels.some((l) => /^run/i.test(l)),
        len: last ? last.innerText.length : document.body.innerText.length,
      };
    });
    if (s.run && !s.stop && s.len === lastLen) {
      if (++stable >= stableRounds) return s;
    } else {
      stable = 0;
    }
    lastLen = s.len;
    if (Date.now() - start > timeoutMs) {
      throw retryable("Timed out waiting for generation to complete");
    }
  }
}

export async function copyLatestResponseMarkdown(page) {
  const nTurns = await page.evaluate(
    () => document.querySelectorAll("ms-chat-turn").length,
  );
  if (!nTurns) {
    throw retryable(
      "No response turns found — generation may not have run " +
        "(was Run pressed with the file fully loaded?)",
    );
  }
  // Capture the site's own clipboard write instead of reading the clipboard
  // back (Firefox has no Playwright clipboard-read permission and readText
  // needs fresh user activation). Hooks writeText, ClipboardItem writes,
  // the copy event, and execCommand('copy') selection text (Angular CDK).
  await page.evaluate(() => {
    window.__copiedMarkdown = null;
    try {
      const clip = navigator.clipboard;
      if (clip && !clip.__capWrapped) {
        if (typeof clip.writeText === "function") {
          const orig = clip.writeText.bind(clip);
          clip.writeText = async (t) => {
            window.__copiedMarkdown = String(t);
            try {
              return await orig(t);
            } catch {
              return undefined;
            }
          };
        }
        if (typeof clip.write === "function") {
          const origW = clip.write.bind(clip);
          clip.write = async (items) => {
            try {
              const it = items[0];
              if (it?.types?.includes("text/plain")) {
                window.__copiedMarkdown = await (await it.getType("text/plain")).text();
              }
            } catch {}
            return origW(items).catch(() => {});
          };
        }
        clip.__capWrapped = true;
      }
    } catch {}
    document.addEventListener(
      "copy",
      (e) => {
        const t =
          e.clipboardData?.getData("text/plain") || e.clipboardData?.getData("text");
        if (t) window.__copiedMarkdown = t;
      },
      { once: true },
    );
    if (!document.__capExecWrapped) {
      const origExec = document.execCommand.bind(document);
      document.execCommand = (cmd, ...rest) => {
        if (String(cmd).toLowerCase() === "copy") {
          const ae = document.activeElement;
          const ta =
            ae && "selectionStart" in ae
              ? ae.value.slice(ae.selectionStart, ae.selectionEnd)
              : "";
          window.__copiedMarkdown = ta || window.getSelection()?.toString() || null;
        }
        return origExec(cmd, ...rest);
      };
      document.__capExecWrapped = true;
    }
  });
  const clickOptions = () =>
    page.evaluate(() => {
      const turns = [...document.querySelectorAll("ms-chat-turn")];
      const last = turns[turns.length - 1];
      const btn = [...last.querySelectorAll("button")].find((b) =>
        /open options/i.test(b.getAttribute("aria-label") || b.innerText || ""),
      );
      if (!btn) return false;
      btn.click();
      return true;
    });
  // The button is in the DOM (opacity-hidden until hover); a JS click usually
  // suffices. Fall back to a real hover if the menu does not appear.
  if (!(await clickOptions())) throw new Error("Open options button not found");
  try {
    await page.waitForSelector("text=Copy as markdown", { timeout: 4000 });
  } catch {
    const pos = await page.evaluate(() => {
      const turns = [...document.querySelectorAll("ms-chat-turn")];
      const r = turns[turns.length - 1].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + 40 };
    });
    await page.mouse.move(pos.x, pos.y);
    await sleep(800);
    await clickOptions();
    await page.waitForSelector("text=Copy as markdown", { timeout: 15000 });
  }
  await page.click("text=Copy as markdown");
  // Immediately after the real click: captured write, else readText while
  // transient user activation is still fresh.
  const start = Date.now();
  for (;;) {
    const captured = await page.evaluate(() => window.__copiedMarkdown);
    if (captured) return captured;
    try {
      return await page.evaluate(() => navigator.clipboard.readText());
    } catch {}
    if (Date.now() - start > 10000) break;
    await sleep(400);
  }
  throw new Error("Could not capture/copy the response markdown (clipboard hooks and readText both failed)");
}
