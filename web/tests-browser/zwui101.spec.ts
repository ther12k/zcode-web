// ZWUI-101: queued sends are visible in web (server-side FIFO chips),
// survive refresh, and show the explicit model/mode that will run.
import { test, expect } from "@playwright/test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN = "e2e-token";
const BASE = `http://127.0.0.1:${process.env.E2E_PORT ?? "3472"}`;

test("queued send chip visible + survives refresh (ZWUI-101)", async ({ page }) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const dbDir = join(root, ".e2e-home", "cli", "db");
  mkdirSync(dbDir, { recursive: true });
  const wsRoot = join(root, ".e2e-ws");
  const sid = "sess_queued_chip_000000000000000000000000";
  const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
  `);
  db.exec(`DELETE FROM session WHERE id = '${sid}'`);
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
    .run(sid, "Queued chip probe", wsRoot, 1, Date.now());
  db.close();

  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const chat = (text: string, model: string) => fetch(`${BASE}/api/chat`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ text, sessionId: sid, cwd: wsRoot, mode: "plan", model }),
  });
  const r1 = await chat("slowfirst active turn", "zai/glm-5.3");
  expect(r1.status).toBe(202);
  const j1 = await r1.json();
  expect(j1.queued).toBe(false);
  const r2 = await chat("queued follow-up visible please", "zai/glm-5.3-flash");
  expect(r2.status).toBe(202);
  const j2 = await r2.json();
  expect(j2.queued).toBe(true);
  expect(j2.position).toBe(1);

  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(wsRoot) + "/s/" + sid);
  const chip = page.locator(".queued-prompt-chip", { hasText: "queued follow-up visible" });
  await expect(chip).toBeVisible({ timeout: 8000 });
  await expect(chip).toContainText("#1");
  await expect(chip).toContainText("plan");
  await expect(chip).toContainText("zai/glm-5.3-flash");
  await page.screenshot({ path: "/tmp/zwui101-queued-chip.png" });

  // refresh: chip comes from server state, not tab memory
  await page.reload();
  const chipAfter = page.locator(".queued-prompt-chip", { hasText: "queued follow-up visible" });
  await expect(chipAfter).toBeVisible({ timeout: 8000 });
  await expect(chipAfter).toContainText("#1");
  await expect(chipAfter).toContainText("plan");
  await expect(chipAfter).toContainText("zai/glm-5.3-flash");

  // cleanup: cancel queued + active so the shared server settles
  await fetch(`${BASE}/api/jobs/${j2.jobId}/cancel`, { method: "POST", headers: auth });
  await fetch(`${BASE}/api/jobs/${j1.jobId}/cancel`, { method: "POST", headers: auth });
});
