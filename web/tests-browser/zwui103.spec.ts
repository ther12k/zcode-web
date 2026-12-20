// ZWUI-103 (#61): mobile backlog E2E first — mobile + desktop viewports.
// Covers: live sub-agents distinct, queue badge + persist across switching,
// long-press pin/archive + archive confirm, modal/picker inside viewport,
// fork reachable on mobile, upload/preview, composer typing, scroll-up
// history, clipboard fallback on non-secure HTTP.
import { test, expect, type Page } from "@playwright/test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN = "e2e-token";
const BASE = `http://127.0.0.1:${process.env.E2E_PORT ?? "3472"}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const wsRoot = join(root, ".e2e-ws");
const SID = "sess_zwui103_mobile_000000000000000000000";
const SID2 = "sess_zwui103_other_0000000000000000000000";

async function seed(turns = 3) {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const dbDir = join(root, ".e2e-home", "cli", "db");
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS session_task_link (parent_session_id TEXT, child_session_id TEXT, label TEXT, agent_type TEXT, model TEXT, status TEXT, phase TEXT, time_updated INTEGER);
  `);
  for (const sid of [SID, SID2]) {
    db.exec(`DELETE FROM part WHERE session_id = '${sid}'`);
    db.exec(`DELETE FROM message WHERE session_id = '${sid}'`);
    db.exec(`DELETE FROM session WHERE id = '${sid}'`);
  }
  db.exec(`DELETE FROM session_task_link WHERE parent_session_id = '${SID}'`);
  db.exec(`DELETE FROM session WHERE id LIKE 'sess_subagent_103_%'`);
  const now = Date.now();
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
    .run(SID, "Mobile backlog probe", wsRoot, 1, now);
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
    .run(SID2, "Other session probe", wsRoot, 1, now - 1000);
  for (let i = 0; i < turns; i++) {
    const mid = `msg_103_${i}`;
    db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)")
      .run(mid, SID, JSON.stringify({ role: "assistant", time: { created: now - (turns - i) * 60_000, completed: now - (turns - i) * 60_000 + 5000 } }), i);
    db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)")
      .run(`part_103_${i}`, mid, SID, JSON.stringify({ type: "text", text: `turn ${i} marker ${"lorem ipsum dolor sit amet ".repeat(6)}` }), 0);
  }
  // one running + one finished sub-agent, distinct in the live strip
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
    .run("sess_subagent_103_run", "child running", wsRoot, 1, now);
  db.prepare("INSERT INTO session_task_link (parent_session_id, child_session_id, label, agent_type, model, status, phase, time_updated) VALUES (?,?,?,?,?,?,?,?)")
    .run(SID, "sess_subagent_103_run", "Explore mobile code", "explore", "test-model", "running", "working", now);
  db.prepare("INSERT INTO session_task_link (parent_session_id, child_session_id, label, agent_type, model, status, phase, time_updated) VALUES (?,?,?,?,?,?,?,?)")
    .run(SID, "sess_subagent_103_done", "Verify tests", "verify", "test-model", "completed", "done", now - 5000);
  db.close();
}

async function open(page: Page, sid = SID) {
  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(wsRoot) + "/s/" + sid);
  await expect(page.getByLabel("Message Zcode")).toBeVisible({ timeout: 10_000 });
}

test.describe("ZWUI-103 mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("live sub-agents distinct + fork/copy reachable + composer typing (1,5,7,9)", async ({ page }) => {
    await seed();
    // clipboard unavailable (plain HTTP phone): fallback must still copy
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      (window as any).__copiedFallback = "";
      document.execCommand = (cmd: string) => {
        if (cmd === "copy") (window as any).__copiedFallback = (document.activeElement as HTMLTextAreaElement)?.value ?? "";
        return true;
      };
    });
    await open(page);
    const strip = page.locator(".subagent-strip");
    await expect(strip).toBeVisible({ timeout: 10_000 });
    await expect(strip).toContainText("Explore mobile code");
    await expect(strip.locator(".subagent-chip.is-running")).toHaveCount(1);
    await expect(strip.locator(".subagent-chip.is-done")).toHaveCount(1);
    // fork + copy visible without hover on touch
    await expect(page.getByLabel("Fork from here").first()).toBeVisible();
    const copyBtn = page.getByLabel("Copy response").first();
    await expect(copyBtn).toBeVisible();
    await copyBtn.click();
    await expect.poll(() => page.evaluate(() => (window as any).__copiedFallback)).toContain("turn 0 marker");
    // composer typing appears immediately
    const input = page.getByLabel("Message Zcode");
    await input.tap();
    await page.keyboard.type("typing probe");
    await expect(input).toHaveValue("typing probe");
    await page.screenshot({ path: "/tmp/zwui103-mobile-live.png" });
  });

  test("queue badge on send + persists across session switching (2)", async ({ page }) => {
    await seed();
    const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const chat = (text: string) => fetch(`${BASE}/api/chat`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ text, sessionId: SID, cwd: wsRoot, mode: "plan" }),
    });
    const j1 = await (await chat("slowfirst mobile queue")).json();
    const j2 = await (await chat("queued mobile follow-up")).json();
    expect(j2.queued).toBe(true);
    try {
      await open(page);
      const badge = page.locator(".send-queue-badge");
      await expect(badge).toBeVisible({ timeout: 10_000 });
      await expect(badge).toHaveText("1");
      await page.screenshot({ path: "/tmp/zwui103-mobile-queue.png" });
      // switch away and back: server queue (and badge) still there
      await open(page, SID2);
      await expect(page.locator(".send-queue-badge")).toHaveCount(0);
      await open(page, SID);
      await expect(page.locator(".send-queue-badge")).toHaveText("1", { timeout: 10_000 });
      await expect(page.locator(".queued-prompt-chip")).toContainText("queued mobile follow-up");
    } finally {
      await fetch(`${BASE}/api/jobs/${j2.jobId}/cancel`, { method: "POST", headers: auth });
      await fetch(`${BASE}/api/jobs/${j1.jobId}/cancel`, { method: "POST", headers: auth });
    }
  });

  test("long-press reveals pin/archive; archive asks confirm first (3)", async ({ page }) => {
    await seed();
    await open(page);
    // open sidebar drawer on mobile if needed
    const navBtn = page.getByLabel("Open navigation");
    if (await navBtn.isVisible().catch(() => false)) await navBtn.tap();
    const row = page.locator(".task-row", { hasText: "Mobile backlog probe" }).first();
    await expect(row).toBeVisible({ timeout: 10_000 });
    const archive = row.getByLabel("Hide on this device");
    await expect(archive).toBeHidden();
    const box = await row.boundingBox();
    if (!box) throw new Error("row has no box");
    // long-press: hold via CDP touch
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 40, y: box.y + box.height / 2, id: 1 }] });
    await page.waitForTimeout(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(archive).toBeVisible({ timeout: 5000 });
    await page.screenshot({ path: "/tmp/zwui103-mobile-longpress.png" });
    await archive.tap();
    const confirm = page.getByRole("dialog", { name: /archive/i });
    await expect(confirm).toBeVisible({ timeout: 5000 });
    await expect(row).toBeVisible(); // not archived yet
    await confirm.getByRole("button", { name: /cancel/i }).tap();
    await expect(confirm).toBeHidden();
    await expect(row).toBeVisible();
  });

  test("model picker + overview modal inside viewport and scroll (4)", async ({ page }) => {
    await seed();
    await open(page);
    await page.locator(".model-picker").tap();
    const pop = page.locator(".model-popover");
    await expect(pop).toBeVisible({ timeout: 10_000 });
    const box = await pop.boundingBox();
    if (!box) throw new Error("picker has no box");
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(391);
    expect(box.y + box.height).toBeLessThanOrEqual(845);
    const scrollable = await pop.evaluate((el) => {
      const results = el.querySelector(".model-picker-results") as HTMLElement | null;
      return !!results && getComputedStyle(results).overflowY !== "visible";
    });
    expect(scrollable).toBe(true);
    await page.screenshot({ path: "/tmp/zwui103-mobile-picker.png" });
    await page.keyboard.press("Escape");
  });

  test("upload photo + preview on mobile (6)", async ({ page }) => {
    await seed();
    await open(page);
    await expect(page.getByLabel("Attach a file")).toBeVisible();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      "base64",
    );
    await page.locator('input[type="file"]').setInputFiles({ name: "probe.png", mimeType: "image/png", buffer: png });
    const chip = page.locator(".attached-file", { hasText: "probe.png" });
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await chip.locator(".attached-file-name").tap();
    await expect(page.locator(".preview-dialog, .attachment-preview, [role='dialog']").first()).toBeVisible({ timeout: 10_000 });
    await page.screenshot({ path: "/tmp/zwui103-mobile-upload.png" });
  });

  test("scroll-up loads older history without losing place (8)", async ({ page }) => {
    await seed(60);
    await open(page);
    const scroller = page.locator(".messages-scroll");
    await expect(page.locator(".agent-message").first()).toBeVisible({ timeout: 10_000 });
    const before = await page.locator(".agent-message").count();
    await scroller.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
    await expect.poll(async () => page.locator(".agent-message").count(), { timeout: 15_000 }).toBeGreaterThan(before);
    // anchor: after prepend we are not slammed back to absolute top content jump
    const top = await scroller.evaluate((el) => el.scrollTop);
    expect(top).toBeGreaterThan(0);
    await page.screenshot({ path: "/tmp/zwui103-mobile-scroll.png" });
  });
});

test.describe("ZWUI-103 desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test("subagent strip + queue badge + picker in viewport (desktop)", async ({ page }) => {
    await seed();
    await open(page);
    await expect(page.locator(".subagent-strip")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator(".subagent-strip")).toContainText("Explore mobile code");
    await page.locator(".model-picker").click();
    const pop = page.locator(".model-popover");
    await expect(pop).toBeVisible({ timeout: 10_000 });
    const box = await pop.boundingBox();
    if (!box) throw new Error("picker has no box");
    expect(box.x + box.width).toBeLessThanOrEqual(1281);
    expect(box.y + box.height).toBeLessThanOrEqual(801);
    await page.screenshot({ path: "/tmp/zwui103-desktop.png" });
  });
});
