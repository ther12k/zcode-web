// ZWUI-104 (#62): realtime enhancement + queue visible everywhere.
// One SSE channel (/api/realtime) carries session/job/queue events with a
// monotonic seq; reconnect resumes from the cursor with no duplicates.
// Queue chips + panel + sidebar badge update live (no poll wait), a
// desktop-written turn appears without reload, optimistic send reconciles.
import { test, expect, type Page } from "@playwright/test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN = "e2e-token";
const BASE = `http://127.0.0.1:${process.env.E2E_PORT ?? "3472"}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const wsRoot = join(root, ".e2e-ws");
const SID = "sess_zwui104_realtime_0000000000000000000";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function seed() {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const dbDir = join(root, ".e2e-home", "cli", "db");
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
  db.exec("PRAGMA busy_timeout = 8000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS session_target (id TEXT PRIMARY KEY, session_id TEXT, objective TEXT, status TEXT, tokens_used INTEGER, time_used_seconds INTEGER, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE IF NOT EXISTS model_usage (session_id TEXT, provider_id TEXT, model_id TEXT, variant TEXT, mode TEXT, started_at INTEGER);
    CREATE TABLE IF NOT EXISTS session_task_link (parent_session_id TEXT, child_session_id TEXT, label TEXT, agent_type TEXT, model TEXT, status TEXT, phase TEXT, time_updated INTEGER);
  `);
  db.exec(`DELETE FROM part WHERE session_id = '${SID}'`);
  db.exec(`DELETE FROM message WHERE session_id = '${SID}'`);
  db.exec(`DELETE FROM session WHERE id = '${SID}'`);
  const now = Date.now();
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
    .run(SID, "Realtime probe", wsRoot, 1, now);
  db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)")
    .run("msg_104_0", SID, JSON.stringify({ role: "assistant", time: { created: now - 60_000, completed: now - 55_000 } }), 0);
  db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)")
    .run("part_104_0", "msg_104_0", SID, JSON.stringify({ type: "text", text: "seed turn marker" }), 0);
  db.close();
}

async function open(page: Page) {
  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(wsRoot) + "/s/" + SID);
  await expect(page.getByLabel("Message Zcode")).toBeVisible({ timeout: 10_000 });
}

const chat = (text: string) => fetch(`${BASE}/api/chat`, {
  method: "POST", headers: auth,
  body: JSON.stringify({ text, sessionId: SID, cwd: wsRoot, mode: "plan" }),
});

test.describe("ZWUI-104 desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("connection dot live, queue chip+panel+badge appear live, edit+cancel", async ({ page }) => {
    await seed();
    await open(page);
    const dot = page.locator(".realtime-dot.is-live");
    await expect(dot).toBeVisible({ timeout: 10_000 });
    await expect(dot).toHaveAttribute("title", /live/i);

    const j1 = await (await chat("slowfirst realtime active")).json();
    const j2 = await (await chat("realtime queued follow-up")).json();
    expect(j2.queued).toBe(true);
    try {
      // realtime push, not the 4s poll: chip + panel + sidebar badge fast
      const chip = page.locator(".queued-prompt-chip", { hasText: "realtime queued follow-up" });
      await expect(chip).toBeVisible({ timeout: 2_500 });
      await expect(page.locator(".queue-panel")).toBeVisible();
      await expect(page.locator(".task-queue-badge").first()).toHaveText("1", { timeout: 2_500 });
      await expect(page.locator(".send-queue-badge")).toHaveText("1");
      await page.screenshot({ path: "/tmp/zwui104-desktop-queue.png" });

      // edit the queued send in the panel; chip text follows live
      await page.getByLabel(/Edit queued send/).first().click();
      const editor = page.locator(".queue-edit-input");
      await expect(editor).toBeVisible();
      await editor.fill("realtime queued EDITED");
      await page.getByLabel("Save queued edit").click();
      await expect(page.locator(".queued-prompt-chip", { hasText: "realtime queued EDITED" }))
        .toBeVisible({ timeout: 2_500 });

      // cancel from the panel; chip + badge clear live
      await page.getByLabel(/Cancel queued send/).first().click();
      await expect(page.locator(".queued-prompt-chip")).toHaveCount(0, { timeout: 2_500 });
      await expect(page.locator(".task-queue-badge")).toHaveCount(0, { timeout: 2_500 });
    } finally {
      await fetch(`${BASE}/api/jobs/${j2.jobId}/cancel`, { method: "POST", headers: auth });
      await fetch(`${BASE}/api/jobs/${j1.jobId}/cancel`, { method: "POST", headers: auth });
    }
  });

  test("realtime SSE resume: replay from cursor, monotonic seq, no duplicates", async () => {
    const readEvents = async (cursor: number, ms: number) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms);
      const seqs: number[] = [];
      try {
        const r = await fetch(`${BASE}/api/realtime?lastEventId=${cursor}`, {
          headers: { authorization: `Bearer ${TOKEN}` }, signal: ctrl.signal,
        });
        expect(r.status).toBe(200);
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, nl); buf = buf.slice(nl + 2);
            const line = frame.split("\n").find((l) => l.startsWith("data:"));
            if (!line) continue;
            const ev = JSON.parse(line.slice(5));
            if (typeof ev.seq === "number") seqs.push(ev.seq);
          }
        }
      } catch { /* abort = window closed */ } finally { clearTimeout(timer); }
      return seqs;
    };
    // generate events, then resume from an early cursor twice
    const j1 = await (await chat("slowfirst resume probe")).json();
    const j2 = await (await chat("resume queued probe")).json();
    try {
      const first = await readEvents(0, 1200);
      expect(first.length).toBeGreaterThan(0);
      const sorted = [...first].sort((a, b) => a - b);
      expect(first).toEqual(sorted); // monotonic
      expect(new Set(first).size).toBe(first.length); // no dup
      const mid = first[Math.floor(first.length / 2)];
      const resumed = await readEvents(mid, 1200);
      expect(resumed.every((s) => s > mid)).toBe(true); // resume excludes seen
      expect(new Set(resumed).size).toBe(resumed.length);
    } finally {
      await fetch(`${BASE}/api/jobs/${j2.jobId}/cancel`, { method: "POST", headers: auth });
      await fetch(`${BASE}/api/jobs/${j1.jobId}/cancel`, { method: "POST", headers: auth });
    }
  });
});

test.describe("ZWUI-104 mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("desktop-written turn appears live + optimistic send reconciles", async ({ page }) => {
    await seed();
    await open(page);
    await expect(page.locator(".realtime-dot.is-live")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("seed turn marker")).toBeVisible();

    // a turn written by another writer (desktop) into the shared store
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(root, ".e2e-home", "cli", "db", "db.sqlite"), { timeout: 10000 });
    db.exec("PRAGMA busy_timeout = 8000");
    const now = Date.now();
    db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)")
      .run("msg_104_desktop", SID, JSON.stringify({ role: "assistant", time: { created: now, completed: now + 1000 } }), 1);
    db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)")
      .run("part_104_desktop", "msg_104_desktop", SID, JSON.stringify({ type: "text", text: "desktop live turn marker" }), 0);
    db.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(now + 1000, SID);
    db.close();
    // store watcher -> session.updated -> transcript merge, no reload,
    // well under the 10s idle poll
    await expect(page.getByText("desktop live turn marker")).toBeVisible({ timeout: 6_000 });
    await page.screenshot({ path: "/tmp/zwui104-mobile-live.png" });

    // optimistic send: message + sending state instantly, then reconciles
    await page.route("**/api/chat", async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    const input = page.getByLabel("Message Zcode");
    await input.tap();
    await page.keyboard.type("optimistic hello");
    await page.keyboard.press("Enter");
    const optimistic = page.locator(".optimistic-send");
    await expect(optimistic).toBeVisible({ timeout: 2_000 });
    await expect(optimistic).toContainText("optimistic hello");
    await expect(optimistic).toContainText(/sending/i);
    await page.screenshot({ path: "/tmp/zwui104-mobile-optimistic.png" });
    // reconciled: sending label retires once the server accepts the job
    await expect(page.locator(".optimistic-send")).toHaveCount(0, { timeout: 10_000 });
    await page.unroute("**/api/chat");
  });
});
