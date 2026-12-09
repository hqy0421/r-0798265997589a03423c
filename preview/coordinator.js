import { LayoutPlan } from "./plan.js";

export class PreviewCoordinator {
  constructor(desk, driver, meter, options = {}) {
    this.desk = desk;
    this.driver = driver;
    this.meter = meter;
    this.chunk = options.chunk ?? 2;
    this.states = new Map();
    this.suspended = new Set();
    this.listeners = new Set();
    this.unsubscribe = desk.subscribe(event => {
      if (event.type === "edit") this.schedule(event.next, this.pickLane(event.id, event.change));
    });
  }

  start() {
    for (const story of this.desk.stories.values()) {
      this.schedule(story, this.pickLane(story.id, "initial"));
    }
  }

  pickLane(id, change) {
    if (id !== this.desk.selected) return "background";
    return change === "paragraph" || change === "title" ? "input" : "proof";
  }

  listen(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get(id = this.desk.selected) {
    return this.states.get(id) ?? null;
  }

  isSuspended(id = this.desk.selected) {
    return this.suspended.has(id);
  }

  // Freeze one story only. Its queued layout/commit tickets stay in the driver
  // with their in-flight plan and progress intact; every other owner keeps
  // scheduling. The driver gate also makes an only-suspended queue go idle.
  suspend(id = this.desk.selected) {
    if (this.suspended.has(id)) return false;
    this.suspended.add(id);
    this.driver.setOwnerBlocked(id, true);
    const state = this.states.get(id);
    if (state) {
      state.suspended = true;
      state.paused = true;
      this.emit("suspend", state);
    }
    return true;
  }

  resume(id = this.desk.selected) {
    if (!this.suspended.delete(id)) return false;
    this.driver.setOwnerBlocked(id, false);
    const state = this.states.get(id);
    if (state) {
      state.suspended = false;
      state.paused = false;
      this.emit("resume", state);
    }
    return true;
  }

  setSuspended(id, suspended) {
    return suspended ? this.suspend(id) : this.resume(id);
  }

  // Aliases for callers that use the story-level pause vocabulary.
  pauseStory(id = this.desk.selected) {
    return this.suspend(id);
  }

  resumeStory(id = this.desk.selected) {
    return this.resume(id);
  }

  setStoryPaused(id, paused) {
    return this.setSuspended(id, paused);
  }

  isStoryPaused(id = this.desk.selected) {
    return this.isSuspended(id);
  }

  emit(type, state, extra = {}) {
    const event = { type, id: state.id, revision: state.target, ...extra };
    for (const listener of [...this.listeners]) listener(event, state);
  }

  isCurrent(state) {
    return this.get(state.id) === state && this.desk.get(state.id).revision === state.target;
  }

  schedule(story, lane) {
    const old = this.get(story.id);
    this.driver.cancelOwner(story.id);
    const plan = new LayoutPlan(story, this.meter, this.chunk);
    const held = this.suspended.has(story.id);
    const state = {
      id: story.id,
      target: story.revision,
      edition: old?.edition ?? null,
      phase: "queued",
      error: null,
      suspended: held,
      paused: held,
      progress: plan.progress
    };
    this.states.set(story.id, state);
    const fail = error => {
      if (!this.isCurrent(state)) return;
      state.phase = "failed";
      state.error = String(error.message ?? error);
      this.emit("failed", state);
    };
    this.driver.submit({
      owner: story.id,
      revision: story.revision,
      lane,
      kind: "layout",
      fail,
      step: window => {
        if (!this.isCurrent(state)) return true;
        state.phase = "layout";
        const done = plan.run(window);
        state.progress = plan.progress;
        if (done) {
          state.phase = "ready";
          this.scheduleCommit(state, plan, lane, fail);
        }
        this.emit("progress", state, { frame: window.frame });
        return done;
      }
    });
    this.emit("queued", state);
  }

  scheduleCommit(state, plan, lane, fail) {
    this.driver.submit({
      owner: state.id,
      revision: state.target,
      lane,
      kind: "commit",
      fail,
      step: window => {
        if (!this.isCurrent(state)) return true;
        const edition = plan.finish();
        state.edition = edition;
        state.phase = "complete";
        this.emit("complete", state, { frame: window.frame });
        return true;
      }
    });
  }

  retry(id) {
    const story = this.desk.get(id);
    if (this.get(id)?.phase !== "failed") return false;
    this.schedule(story, this.pickLane(id, "retry"));
    return true;
  }

  close() {
    this.unsubscribe();
    for (const id of this.states.keys()) this.driver.cancelOwner(id);
    this.states.clear();
    this.suspended.clear();
    this.listeners.clear();
  }
}
