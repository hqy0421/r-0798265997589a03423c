import { button, element } from "./dom.js";

function proofStatus(story, state) {
  if (!state) return "Waiting";
  if (state.suspended) {
    if (state.error) return "Suspended · layout failed";
    if (state.phase === "ready") return "Suspended · laid out, commit held";
    if (state.phase === "layout") {
      return "Suspended · " + state.progress.blocks + "/" + state.progress.total + " laid out";
    }
    if (state.edition?.revision === story.revision) {
      const count = state.edition.pages.length;
      return count + (count === 1 ? " page" : " pages") + " ready · held";
    }
    return state.edition ? "Suspended · revision pending" : "Suspended · queued";
  }
  if (state.error) return "Layout failed";
  if (state.edition?.revision === story.revision) {
    const count = state.edition.pages.length;
    return count + (count === 1 ? " page" : " pages") + " ready";
  }
  if (state.phase === "ready") return "Waiting to mount";
  if (state.phase === "layout") return state.progress.blocks + "/" + state.progress.total + " laid out";
  return state.edition ? "Revision pending" : "Queued for layout";
}

export class IssuePanel {
  constructor(root, desk, coordinator, shelf, onChange = null) {
    this.root = root;
    this.desk = desk;
    this.coordinator = coordinator;
    this.shelf = shelf;
    this.onChange = onChange;
    this.document = root.ownerDocument;
    this.rows = new Map();
    this.build();
    this.stopDesk = desk.subscribe(event => {
      if (event.type === "select") this.refreshAll();
      else this.refresh(event.id);
    });
    this.stopPreview = coordinator.listen(event => this.refresh(event.id));
    this.refreshAll();
  }

  build() {
    const doc = this.document;
    const list = element(doc, "ul", { className: "issue-list" });
    for (const story of this.desk.stories.values()) {
      const title = element(doc, "strong");
      const version = element(doc, "span", { className: "small" });
      const phase = element(doc, "span", { className: "small muted" });
      const card = button(doc, "", () => this.desk.select(story.id), {
        className: "story-card",
        attributes: { "data-story": story.id, "aria-pressed": "false" }
      });
      card.append(title, version, phase);
      const toggle = button(doc, "Suspend", () => this.toggleSuspend(story.id), {
        className: "story-suspend",
        attributes: {
          id: "suspend-story-" + story.id,
          "data-story": story.id,
          "aria-pressed": "false",
          title: "Freeze this story's layout; other stories keep producing proofs"
        }
      });
      list.append(element(doc, "li", { className: "issue-row" }, [card, toggle]));
      this.rows.set(story.id, { title, version, phase, control: card, toggle });
    }
    this.root.replaceChildren(element(doc, "h2", { text: "In this issue" }), list);
  }

  toggleSuspend(id) {
    const suspended = !this.coordinator.isSuspended(id);
    this.coordinator.setSuspended(id, suspended);
    if (typeof this.onChange === "function") this.onChange(id, suspended);
  }

  refresh(id) {
    const story = this.desk.get(id);
    const row = this.rows.get(id);
    const state = this.coordinator.get(id);
    const suspended = this.coordinator.isSuspended(id);
    const signed = this.shelf.items.some(item => item.id === id && item.revision === story.revision);
    row.title.textContent = story.title;
    row.version.textContent = "Revision " + story.revision;
    row.phase.textContent = signed ? "Signed" : proofStatus(story, state);
    row.control.setAttribute("aria-pressed", String(this.desk.selected === id));
    row.control.classList.toggle("is-suspended", suspended);
    row.toggle.textContent = suspended ? "Resume" : "Suspend";
    row.toggle.setAttribute("aria-pressed", String(suspended));
    row.toggle.classList.toggle("is-held", suspended);
    row.toggle.setAttribute(
      "aria-label",
      (suspended ? "Resume layout for " : "Suspend layout for ") + story.title
    );
  }

  refreshAll() {
    for (const id of this.rows.keys()) this.refresh(id);
  }

  close() {
    this.stopDesk();
    this.stopPreview();
  }
}
