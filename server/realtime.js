// ZWUI-104 (#62): single realtime channel for session/job/queue events.
//
// Every event gets a monotonic `seq`. A bounded ring buffer lets a
// reconnecting client resume from its cursor (Last-Event-ID /
// ?lastEventId=) and receive exactly the events it missed — no
// duplicates, no silent gaps: if the cursor fell out of the ring, the
// replay says `gap: true` and the client resyncs from the REST state
// instead of trusting a partial stream.

export class RealtimeBus {
  constructor(maxBuffer = Number(process.env.ZCODE_REALTIME_BUFFER || 1000)) {
    this.seq = 0;
    this.buffer = [];
    this.maxBuffer = Math.max(16, maxBuffer);
    this.subscribers = new Set();
  }

  publish(type, data = {}) {
    const event = { seq: ++this.seq, type, at: Date.now(), ...data };
    this.buffer.push(event);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.splice(0, this.buffer.length - this.maxBuffer);
    }
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // a dead SSE subscriber must not break publishers
      }
    }
    return event;
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  get subscriberCount() {
    return this.subscribers.size;
  }

  /** Events after `cursor`. gap=true when the cursor is older than the
   *  oldest retained event (the client missed events it can no longer
   *  replay and must resync). cursor=0 replays everything retained. */
  replay(cursor) {
    const after = Number(cursor) || 0;
    if (!this.buffer.length) return { events: [], gap: false, latest: this.seq };
    const oldest = this.buffer[0].seq;
    const gap = after > 0 && after < oldest - 1;
    return {
      events: this.buffer.filter((e) => e.seq > after),
      gap,
      latest: this.seq,
    };
  }
}
