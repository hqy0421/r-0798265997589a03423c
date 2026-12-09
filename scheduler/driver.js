import { Cadence, FrameBudget } from "./budget.js";
import { FrameQueue } from "./queue.js";

const maxSteps = 64;

export function browserClock(window) {
  return {
    request: callback => window.requestAnimationFrame(callback),
    cancel: token => window.cancelAnimationFrame(token),
    now: () => window.performance.now(),
    hidden: () => window.document.hidden,
    subscribe: callback => {
      window.document.addEventListener("visibilitychange", callback);
      return () => window.document.removeEventListener("visibilitychange", callback);
    }
  };
}

export class FrameDriver {
  constructor(clock, config) {
    this.clock = clock;
    this.budget = new FrameBudget(config);
    this.cadence = new Cadence();
    this.queue = new FrameQueue();
    this.frame = 0;
    this.pending = null;
    this.paused = false;
    this.disposed = false;
    this.blockedOwners = new Set();
    this.listeners = new Set();
    this.stopWatching = clock.subscribe(() => this.onVisibility());
  }

  listen(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of [...this.listeners]) listener(event);
  }

  submit(work) {
    if (this.disposed) throw new Error("The frame driver has closed");
    const id = this.queue.enqueue(work);
    this.wake();
    return id;
  }

  cancelOwner(owner) {
    return this.queue.cancelOwner(owner);
  }

  // Per-owner gate: tickets of a blocked owner stay in the queue (progress and
  // uncommitted work are preserved) but are never selected. The gate is a
  // scheduling freeze, not a cancellation, so resuming continues the same work.
  blockOwner(owner) {
    if (this.blockedOwners.has(owner)) return false;
    this.blockedOwners.add(owner);
    this.cadence.reset();
    // A frame already in flight would otherwise run once with the gated queue;
    // drop it and re-evaluate so a gated-only issue goes idle immediately.
    this.cancelFrame();
    this.wake();
    return true;
  }

  unblockOwner(owner) {
    if (!this.blockedOwners.delete(owner)) return false;
    this.cadence.reset();
    this.wake();
    return true;
  }

  setOwnerBlocked(owner, blocked) {
    return blocked ? this.blockOwner(owner) : this.unblockOwner(owner);
  }

  isOwnerBlocked(owner) {
    return this.blockedOwners.has(owner);
  }

  // Vocabulary aliases for owner-level pause.
  pauseOwner(owner) {
    return this.blockOwner(owner);
  }

  resumeOwner(owner) {
    return this.unblockOwner(owner);
  }

  setOwnerPaused(owner, paused) {
    return this.setOwnerBlocked(owner, paused);
  }

  isOwnerPaused(owner) {
    return this.isOwnerBlocked(owner);
  }

  hasWakeableWork() {
    for (const ticket of this.queue.tickets.values()) {
      if (!this.blockedOwners.has(ticket.owner)) return true;
    }
    return false;
  }

  pause(paused) {
    if (this.paused === paused) return;
    this.paused = paused;
    this.cadence.reset();
    if (paused) this.cancelFrame();
    else this.wake();
  }

  onVisibility() {
    this.cadence.reset();
    if (this.clock.hidden()) this.cancelFrame();
    else this.wake();
    this.emit({ type: "visibility", hidden: this.clock.hidden(), at: this.clock.now() });
  }

  wake() {
    if (this.pending !== null || this.paused || this.disposed || this.clock.hidden()) return;
    if (!this.queue.size) return;
    // Every remaining ticket belongs to a suspended owner: no frame can produce
    // progress, so stay idle instead of requesting empty frames forever.
    if (!this.hasWakeableWork()) return;
    this.pending = this.clock.request(stamp => this.tick(stamp));
  }

  cancelFrame() {
    if (this.pending === null) return;
    this.clock.cancel(this.pending);
    this.pending = null;
  }

  tick(stamp) {
    this.pending = null;
    if (this.disposed || this.paused || this.clock.hidden()) return;
    const frame = ++this.frame;
    const start = this.clock.now();
    const cadence = this.cadence.observe(stamp);
    const window = this.budget.open(cadence.period, start);
    const slices = [];
    let stop = "empty";
    try {
      while (this.queue.size && slices.length < maxSteps) {
        const ticket = this.queue.next(frame, candidate => !this.blockedOwners.has(candidate.owner));
        if (!ticket) {
          // An eligible ticket exists but the owner gate filtered it out.
          stop = this.queue.next(frame, () => true) ? "suspended" : "next-frame";
          break;
        }
        const at = this.clock.now();
        if (!this.budget.allows(window, at, ticket, slices.length)) {
          stop = "budget";
          break;
        }
        let done;
        let error = null;
        try {
          done = ticket.step({ frame, stamp, deadline: window.deadline, now: this.clock.now });
        } catch (cause) {
          done = true;
          error = cause;
        }
        const end = this.clock.now();
        const elapsed = end - at;
        this.budget.observe(ticket.kind, elapsed);
        if (done) this.queue.complete(ticket.id);
        else this.queue.defer(ticket, frame, elapsed);
        slices.push({
          id: ticket.id,
          owner: ticket.label ?? ticket.owner,
          revision: ticket.revision,
          kind: ticket.kind,
          lane: ticket.lane,
          start: at,
          end,
          done: Boolean(done),
          error: error ? String(error.message ?? error) : null
        });
        if (error && ticket.fail) ticket.fail(error);
        if (this.paused) {
          stop = "paused";
          break;
        }
      }
      if (this.queue.size && slices.length === maxSteps) stop = "step-limit";
    } finally {
      const end = this.clock.now();
      if (!this.queue.size) this.cadence.markIdle();
      this.emit({
        type: "frame",
        frame,
        stamp,
        start,
        end,
        ...cadence,
        limit: window.limit,
        deadline: window.deadline,
        slices,
        stop,
        pending: this.queue.size
      });
      // A mid-step submit may have armed a follow-up frame; if nothing runnable
      // remains (e.g. only suspended owners), cancel it so the driver goes idle.
      if (this.pending !== null && !this.hasWakeableWork()) this.cancelFrame();
      this.wake();
    }
  }

  dispose() {
    this.disposed = true;
    this.cancelFrame();
    this.stopWatching();
    this.listeners.clear();
    for (const { id } of this.queue.snapshot()) this.queue.complete(id);
  }
}
