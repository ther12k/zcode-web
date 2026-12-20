// ZWUI-104 (#62): realtime channel client — dedupe by seq, resume cursor
// on reconnect, ticket-expired rotation, resync surfacing, status honest.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { RealtimeClient } from "../realtime";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static reset() { FakeEventSource.instances = []; }
  url: string;
  closed = false;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  open() { this.onopen?.(); }
  close() { this.closed = true; }
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
  fail() { this.onerror?.(); }
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("RealtimeClient (ZWUI-104)", () => {
  it("connects with a ticket, goes live, dedupes replayed seq", async () => {
    let tickets = 0;
    const client = new RealtimeClient(async () => `TKT${++tickets}`);
    const seen: number[] = [];
    client.subscribe((e) => seen.push(e.seq));
    client.start();
    await flush();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toBe("/api/realtime?ticket=TKT1");
    FakeEventSource.instances[0].open();
    expect(client.getSnapshot().status).toBe("live");
    const es = FakeEventSource.instances[0];
    es.emit({ kind: "hello", latest: 0 });
    es.emit({ seq: 1, type: "job.queued", at: 1 });
    es.emit({ seq: 2, type: "queue.changed", at: 2 });
    es.emit({ seq: 2, type: "queue.changed", at: 2 }); // proxy replay dup
    es.emit({ seq: 1, type: "job.queued", at: 1 }); // stale dup
    es.emit({ kind: "ping", at: 3 });
    expect(seen).toEqual([1, 2]);
    expect(client.getSnapshot().lastEventAt).not.toBeNull();
    client.stop();
    expect(client.getSnapshot().status).toBe("offline");
  });

  it("reconnects with backoff and resumes from the last seq", async () => {
    let tickets = 0;
    const client = new RealtimeClient(async () => `TKT${++tickets}`);
    const seen: string[] = [];
    client.subscribe((e) => seen.push(`${e.seq}:${e.type}`));
    client.start();
    await flush();
    const es = FakeEventSource.instances[0];
    es.open();
    es.emit({ seq: 5, type: "job.started", at: 1 });
    es.fail();
    expect(client.getSnapshot().status).toBe("offline");
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toBe("/api/realtime?lastEventId=5&ticket=TKT2");
    const es2 = FakeEventSource.instances[1];
    es2.open();
    es2.emit({ seq: 5, type: "job.started", at: 1 }); // replay overlap
    es2.emit({ seq: 6, type: "job.done", at: 2 });
    expect(seen).toEqual(["5:job.started", "6:job.done"]);
    client.stop();
  });

  it("ticket-expired rotates immediately with the same cursor; resync surfaces", async () => {
    let tickets = 0;
    const client = new RealtimeClient(async () => `TKT${++tickets}`);
    const types: string[] = [];
    client.subscribe((e) => types.push(e.type));
    client.start();
    await flush();
    const es = FakeEventSource.instances[0];
    es.open();
    es.emit({ seq: 3, type: "job.event", at: 1 });
    es.emit({ kind: "ticket-expired" });
    await flush();
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toContain("lastEventId=3");
    const es2 = FakeEventSource.instances[1];
    es2.open();
    es2.emit({ kind: "resync", latest: 99 });
    expect(types).toEqual(["job.event", "resync"]);
    client.stop();
  });

  it("ticket exchange failure reads offline and retries", async () => {
    let calls = 0;
    const client = new RealtimeClient(async () => {
      if (++calls === 1) throw new Error("401");
      return "TKT-ok";
    });
    client.start();
    await flush();
    expect(client.getSnapshot().status).toBe("offline");
    expect(FakeEventSource.instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeEventSource.instances).toHaveLength(1);
    client.stop();
  });
});
