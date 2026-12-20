// Dot round4 P2: a queued send settled SESSION_REPLACED must stay visible
// as a failed prompt card for a viewer of the old session (no silent
// disappearance, no automatic forwarding), with an explicit restore /
// retry / dismiss decision.
import { test, expect } from "@playwright/test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN = "e2e-token";
const BASE = `http://127.0.0.1:${process.env.E2E_PORT ?? "3472"}`;

test("SESSION_REPLACED failed card visible to viewer, restore fills composer (Dot round4)", async ({ page }) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const dbDir = join(root, ".e2e-home", "cli", "db");
  mkdirSync(dbDir, { recursive: true });
  const wsRoot = join(root, ".e2e-ws");
  const sid = "sess_replaced_card_00000000000000000000000";
  const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
  `);
  db.exec(`DELETE FROM session WHERE id = '${sid}'`);
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
    .run(sid, "Replaced card probe", wsRoot, 1, Date.now());
  db.close();

  const failedJobId = "123e4567-e89b-12d3-a456-426614174000";
  let dismissCalled = false;
  await page.route(`**/api/sessions/${sid}/queue`, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        sessionId: sid,
        activeJobId: null,
        queue: [],
        failedQueue: dismissCalled ? [] : [{
          jobId: failedJobId,
          sessionId: sid,
          replacementSessionId: "sess_replacement_probe",
          code: "SESSION_REPLACED",
          text: "queued prompt that must not vanish",
          model: null,
          mode: "plan",
          reasoningLevel: null,
          error: "Session no longer exists and was replaced by a new chat; this queued message was not forwarded to the new chat.",
          createdAt: Date.now(),
          failedAt: Date.now(),
        }],
      }),
    });
  });
  await page.route(`**/api/jobs/${failedJobId}/failed-queued`, async (route) => {
    dismissCalled = true;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });

  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(wsRoot) + "/s/" + sid);

  const card = page.locator(".failed-prompt-card", { hasText: "queued prompt that must not vanish" });
  await expect(card).toBeVisible({ timeout: 8000 });
  await expect(page.locator(".failed-queue")).toContainText("not sent");
  await expect(page.locator(".failed-queue")).toContainText("nothing was forwarded");
  await expect(card.getByRole("button", { name: /Retry failed queued message in the new chat/ })).toBeVisible();
  await page.screenshot({ path: "/tmp/zwui106-failed-card.png" });

  // explicit decision: restore puts the exact prompt back in the composer
  await card.getByRole("button", { name: /Restore failed queued message/ }).click();
  await expect(page.locator(".composer textarea")).toHaveValue(/queued prompt that must not vanish/);
  await expect(card).toHaveCount(0);
  expect(dismissCalled).toBe(true);
  void BASE;
});

// Dot round5 P2: retry button disabled in flight (double-click = one
// POST), attachments shown preserved, card retained after the accepted
// retry terminally fails.
test("failed card retry: disabled in flight, attachments preserved, retained on failure (Dot round5)", async ({ page }) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const dbDir = join(root, ".e2e-home", "cli", "db");
  mkdirSync(dbDir, { recursive: true });
  const wsRoot = join(root, ".e2e-ws");
  const sid = "sess_replaced_retry_0000000000000000000000";
  const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
  db.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);`);
  db.exec(`DELETE FROM session WHERE id = '${sid}'`);
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)").run(sid, "Retry probe", wsRoot, 1, Date.now());
  db.close();
  const failedJobId = "123e4567-e89b-12d3-a456-426614174001";
  const retryJobId = "123e4567-e89b-12d3-a456-426614174002";
  let retryPosts = 0; let retryFailed = false;
  const card = (extra: object = {}) => ({ jobId: failedJobId, sessionId: sid, replacementSessionId: "sess_replacement_probe", code: "SESSION_REPLACED", text: "retry me with file", model: null, mode: "plan", reasoningLevel: null, attachments: ["/uploads/probe.png"], error: "not forwarded", createdAt: Date.now(), failedAt: Date.now(), ...extra });
  await page.route(`**/api/sessions/${sid}/queue`, async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ sessionId: sid, activeJobId: null, queue: [], failedQueue: [retryFailed ? card({ retryStatus: "failed", retryError: "boom after accept" }) : card()] }) });
  });
  await page.route(`**/api/jobs/${failedJobId}/failed-queued/retry`, async (route) => {
    retryPosts++;
    await new Promise((r) => setTimeout(r, 1200));
    await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ jobId: retryJobId, sessionId: "sess_replacement_probe", status: "running", queued: false, replayed: false }) });
  });
  await page.route(`**/api/jobs/${retryJobId}`, async (route) => {
    retryFailed = true;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ jobId: retryJobId, status: "failed", sessionId: "sess_replacement_probe", cwd: wsRoot, mode: "plan", createdAt: Date.now(), startedAt: Date.now(), finishedAt: Date.now(), exitCode: 1, error: "boom after accept", timedOut: false }) });
  });
  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(wsRoot) + "/s/" + sid);
  const cardEl = page.locator(".failed-prompt-card", { hasText: "retry me with file" });
  await expect(cardEl).toBeVisible({ timeout: 8000 });
  await expect(cardEl).toContainText("1 attachment preserved");
  const btn = cardEl.getByRole("button", { name: /Retry failed queued message in the new chat/ });
  await btn.click();
  await expect(btn).toBeDisabled();
  await btn.click({ force: true }).catch(() => {});
  await expect(cardEl).toContainText("retry failed: boom after accept", { timeout: 10000 });
  await expect(cardEl).toBeVisible();
  expect(retryPosts).toBe(1);
  await page.screenshot({ path: "/tmp/zwui106-retry-retained.png" });
});

// Dot round6 P2: ATTACHMENT_MISSING pre-accept rejection surfaces on the
// card, composer draft kept, card retained for another decision.
test("failed card retry rejection surfaces error, draft kept (Dot round6)", async ({ page }) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const dbDir = join(root, ".e2e-home", "cli", "db");
  mkdirSync(dbDir, { recursive: true });
  const wsRoot = join(root, ".e2e-ws");
  const sid = "sess_replaced_reject_000000000000000000000";
  const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
  db.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);`);
  db.exec(`DELETE FROM session WHERE id = '${sid}'`);
  db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)").run(sid, "Reject probe", wsRoot, 1, Date.now());
  db.close();
  const failedJobId = "123e4567-e89b-12d3-a456-426614174003";
  await page.route(`**/api/sessions/${sid}/queue`, async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ sessionId: sid, activeJobId: null, queue: [], failedQueue: [{ jobId: failedJobId, sessionId: sid, replacementSessionId: "sess_replacement_probe", code: "SESSION_REPLACED", text: "retry with gone file", model: null, mode: "plan", reasoningLevel: null, attachments: ["/uploads/gone.png"], error: "not forwarded", createdAt: Date.now(), failedAt: Date.now() }] }) });
  });
  await page.route(`**/api/jobs/${failedJobId}/failed-queued/retry`, async (route) => {
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "attachment no longer available — reattach the file(s) and resend", code: "ATTACHMENT_MISSING" }) });
  });
  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(wsRoot) + "/s/" + sid);
  const cardEl = page.locator(".failed-prompt-card", { hasText: "retry with gone file" });
  await expect(cardEl).toBeVisible({ timeout: 8000 });
  await page.locator(".composer textarea").fill("my draft stays");
  await cardEl.getByRole("button", { name: /Retry failed queued message in the new chat/ }).click();
  await expect(cardEl).toContainText("reattach the file(s)", { timeout: 8000 });
  await expect(page.locator(".composer textarea")).toHaveValue("my draft stays");
  await expect(cardEl).toBeVisible();
  await page.screenshot({ path: "/tmp/zwui106-retry-rejected.png" });
});
