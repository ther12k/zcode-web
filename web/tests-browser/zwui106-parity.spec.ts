// ZWUI-106 (#64): desktop parity — todo progress chip + inline list,
// changed-files chip, active-agents chip, sidebar Today/Yesterday grouping,
// Automations/Plugin entries labelled unavailable. Data seeded in the real
// session store (todo + session_task_link); git status routed with real
// shape incl. numstat stats.
import { test, expect, type Page } from "@playwright/test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";

const TOKEN = "e2e-token";
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const wsRoot = join(root, ".e2e-ws");
const SID = "sess_zwui106_parity_000000000000000000000";
const SID_OLD = "sess_zwui106_parity_old_00000000000000000";

async function seed() {
  mkdirSync(wsRoot, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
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
    CREATE TABLE IF NOT EXISTS todo (session_id TEXT, content TEXT, status TEXT, priority TEXT, position INTEGER);
    CREATE TABLE IF NOT EXISTS session_task_link (parent_session_id TEXT, child_session_id TEXT, label TEXT, agent_type TEXT, model TEXT, status TEXT, phase TEXT, time_updated INTEGER);
  `);
  const now = Date.now();
  for (const [sid, title, updated] of [[SID, "Parity probe today", now], [SID_OLD, "Parity probe yesterday", now - 90_000_000]] as const) {
    db.exec(`DELETE FROM part WHERE session_id = '${sid}'`);
    db.exec(`DELETE FROM message WHERE session_id = '${sid}'`);
    db.exec(`DELETE FROM session WHERE id = '${sid}'`);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run(sid, title, wsRoot, 1, updated);
    db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)")
      .run(`msg_106_${sid}`, sid, JSON.stringify({ role: "assistant", time: { created: now - 60_000, completed: now - 55_000 } }), 0);
    db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)")
      .run(`part_106_${sid}`, `msg_106_${sid}`, sid, JSON.stringify({ type: "text", text: "seed turn" }), 0);
  }
  db.exec(`DELETE FROM todo WHERE session_id = '${SID}'`);
  const todos: [string, string][] = [
    ["Inspect desktop gaps", "completed"],
    ["Implement parity chips", "in_progress"],
    ["Screenshot comparison", "pending"],
    ["Dot review", "pending"],
  ];
  todos.forEach(([content, status], i) =>
    db.prepare("INSERT INTO todo (session_id, content, status, priority, position) VALUES (?,?,?,?,?)")
      .run(SID, content, status, "high", i));
  db.exec(`DELETE FROM session_task_link WHERE parent_session_id = '${SID}'`);
  db.prepare("INSERT INTO session_task_link (parent_session_id, child_session_id, label, agent_type, model, status, phase, time_updated) VALUES (?,?,?,?,?,?,?,?)")
    .run(SID, "sess_zwui106_child", "Explore parity", "explore", "test-model", "running", null, now);
  db.close();
}

async function open(page: Page) {
  await page.route("**/api/git/status*", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        cwd: wsRoot, branch: "feat/zwui-106-desktop-parity", remote: null,
        entries: [{ status: " M", path: "web/src/components/ChatPanel.tsx" }],
        stats: { insertions: 176, deletions: 0 },
      }),
    });
  });
  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(wsRoot) + "/s/" + SID);
  await expect(page.getByLabel("Message Zcode")).toBeVisible({ timeout: 10_000 });
}

test.describe("ZWUI-106 desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test("parity chips, inline todos, sidebar grouping, unavailable entries", async ({ page }) => {
    await seed();
    await open(page);
    const strip = page.locator(".parity-strip");
    await expect(strip).toContainText("In progress 1/4", { timeout: 10_000 });
    await expect(strip).toContainText("1 file changed +176");
    await expect(strip).toContainText("1 active agent");
    await strip.getByRole("button", { name: /In progress 1\/4/ }).click();
    await expect(page.locator(".parity-todos")).toContainText("Implement parity chips");
    await expect(page.locator(".session-day-heading", { hasText: "Today" })).toBeVisible();
    await expect(page.locator(".session-day-heading", { hasText: "Yesterday" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Automations/ })).toBeDisabled();
    await expect(page.getByRole("button", { name: /Plugin Marketplace/ })).toBeDisabled();
    await page.screenshot({ path: "/tmp/zwui106-desktop.png" });
  });
});

test.describe("ZWUI-106 mobile", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("parity strip visible on mobile", async ({ page }) => {
    await seed();
    await open(page);
    await expect(page.locator(".parity-strip")).toContainText("In progress 1/4", { timeout: 10_000 });
    await expect(page.locator(".parity-strip")).toContainText("1 file changed +176");
    await page.screenshot({ path: "/tmp/zwui106-mobile.png" });
  });
});
