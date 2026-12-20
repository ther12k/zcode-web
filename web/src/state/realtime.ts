// ZWUI-104 (#62): client for the single realtime channel (/api/realtime).
//
// One EventSource for the whole app: job/queue/session events with a
// monotonic seq. Reconnects with backoff and resumes from the last seq
// seen, so missed events replay exactly once — duplicates (seq <= last)
// are dropped here even if a proxy replays a frame. A server `resync`
// marker (cursor fell out of the ring buffer) is surfaced as a synthetic
// event so listeners refetch REST state instead of trusting a partial
// stream. Status + last-event time feed the connection dot.

import type { FailedQueuedSend, QueuedSend } from "../api/client";

export type RealtimeEvent = {
  seq: number;
  type: string;
  at: number;
  sessionId?: string | null;
  sessionIds?: string[];
  jobId?: string;
  status?: string;
  queue?: QueuedSend[];
  failedQueue?: FailedQueuedSend[];
  lineType?: string | null;
  tokens?: number | null;
  [key: string]: unknown;
};

export type RealtimeStatus = "connecting" | "live" | "offline";
export type RealtimeSnapshot = { status: RealtimeStatus; lastEventAt: number | null };

type Listener = (event: RealtimeEvent) => void;

export class RealtimeClient {
  private es: EventSource | null = null;
  private closed = true;
  private lastSeq = 0;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<Listener>();
  private statusListeners = new Set<() => void>();
  private snapshot: RealtimeSnapshot = { status: "offline", lastEventAt: null };
  private fetchTicket: () => Promise<string>;

  constructor(fetchTicket: () => Promise<string>) {
    this.fetchTicket = fetchTicket;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  subscribeStatus(fn: () => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  getSnapshot(): RealtimeSnapshot {
    return this.snapshot;
  }

  private setStatus(status: RealtimeStatus) {
    if (this.snapshot.status === status && status !== "live") return;
    this.snapshot = { status, lastEventAt: this.snapshot.lastEventAt };
    for (const fn of this.statusListeners) fn();
  }

  private touch() {
    this.snapshot = { status: "live", lastEventAt: Date.now() };
    for (const fn of this.statusListeners) fn();
  }

  start() {
    if (!this.closed) return;
    this.closed = false;
    void this.connect();
  }

  stop() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.es?.close();
    this.es = null;
    this.setStatus("offline");
  }

  private scheduleReconnect() {
    if (this.closed || this.timer) return;
    const delay = Math.min(500 * 2 ** this.attempt, 15_000);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.closed) void this.connect();
    }, delay);
  }

  private async connect() {
    if (this.closed) return;
    this.setStatus(this.attempt === 0 ? "connecting" : "offline");
    let url = "/api/realtime";
    if (this.lastSeq > 0) url += `?lastEventId=${this.lastSeq}`;
    try {
      const ticket = await this.fetchTicket();
      url += `${url.includes("?") ? "&" : "?"}ticket=${encodeURIComponent(ticket)}`;
    } catch {
      // ticket exchange failed (offline/auth) — backoff and retry; the
      // dot honestly reads offline meanwhile
      this.setStatus("offline");
      this.scheduleReconnect();
      return;
    }
    if (this.closed) return;
    const es = new EventSource(url);
    this.es = es;
    es.onopen = () => {
      this.attempt = 0;
      this.touch();
    };
    es.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.kind === "ticket-expired") {
        es.close();
        if (this.es === es) this.es = null;
        void this.connect(); // fresh ticket, same cursor
        return;
      }
      this.touch();
      if (msg.kind === "ping" || msg.kind === "hello") return;
      if (msg.kind === "resync") {
        const event: RealtimeEvent = { seq: this.lastSeq, type: "resync", at: Date.now() };
        for (const fn of this.listeners) fn(event);
        return;
      }
      const event = msg as RealtimeEvent;
      if (typeof event.seq !== "number" || event.seq <= this.lastSeq) return; // dedupe
      this.lastSeq = event.seq;
      for (const fn of this.listeners) fn(event);
    };
    es.onerror = () => {
      es.close();
      if (this.es === es) this.es = null;
      if (this.closed) return;
      this.setStatus("offline");
      this.scheduleReconnect();
    };
  }
}

// App-wide singleton. The ticket exchange mirrors the per-job SSE: the
// long-lived bearer token never rides in the EventSource URL.
export const realtime = new RealtimeClient(async () => {
  const token = (() => {
    try { return localStorage.getItem("zcode-web-token") || ""; } catch { return ""; }
  })();
  const r = await fetch("/api/realtime-ticket", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: "{}",
  });
  if (!r.ok) throw new Error(`realtime ticket ${r.status}`);
  const j = await r.json();
  return String(j.ticket || "");
});

export const subscribeRealtimeStatus = (fn: () => void) => realtime.subscribeStatus(fn);
export const getRealtimeSnapshot = () => realtime.getSnapshot();
