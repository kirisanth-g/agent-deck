// The Restore view: finds the saved conversations of tickets that are not in the queue, as a dialog.
// The person types the ticket keys. Each conversation found has a button that brings it back.
// Props: { keys? }.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, theme, props, closeOverlay, home, checking, watchFolder } from "herdr";
import { out } from "./lib.js";
import { dir, readQueue, ticketsOf } from "./store.js";
import { request, busy, button, message, script } from "./queue.js";

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const tilde = (path) => (path.startsWith(home()) ? `~${path.slice(home().length)}` : path);

export class Restore {
  init(cx) {
    this.keys = [];        // the keys of the last search
    this.sessions = null;  // null: no search yet
    this.started = [];     // the keys that are in progress in the queue
    this.searching = false;
    this.error = "";
    this.input = InputState.new({ value: "", placeholder: "ABC-123 ABC-124" });
    this.input.on("submit", (_e, cx) => this.find(cx));
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.input.focus();
    // Props: { keys } starts with a search for those keys.
    if (props()?.keys) {
      this.input.set_value(String(props().keys));
      this.find(cx);
    }
    cx.spawn(async (cx) => {
      for (;;) {
        await this.readStarted();
        cx.notify();
        await watchFolder(dir());
      }
    });
  }

  async readStarted() {
    try {
      this.started = (await readQueue()).queue.proposals.filter((p) => p.state === "started").flatMap((p) => ticketsOf(p).map((tk) => tk.key));
    } catch { /* the Queue panel shows a queue file that is not valid */ }
  }

  find(cx) {
    const keys = [...new Set(this.input.value().toUpperCase().split(/[\s,]+/).filter(Boolean))];
    const bad = keys.filter((key) => !KEY.test(key));
    this.error = keys.length === 0 ? "Type one ticket key or more." : bad.length ? `Not a ticket key: ${bad.join(", ")}` : "";
    if (this.error || this.searching) { cx.notify(); return; }
    this.searching = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [script(), "find", ...keys], { timeout: 120000 });
        const found = JSON.parse(out(r) || "{}");
        if (r.code !== 0 || found.error) throw new Error(found.error || (r.stderr ?? "").trim() || "The search failed.");
        this.keys = keys;
        this.sessions = found.sessions ?? [];
      } catch (err) {
        this.error = message(err);
      }
      this.searching = false;
      cx.notify();
    });
  }

  render(_cx) {
    const t = theme();
    const dim = (text) => div().text_color(t.dim).text_size(12).child(text);

    const session = (s) => {
      const keys = this.keys.filter((key) => s.keys[key]);
      const going = keys.filter((key) => this.started.includes(key));
      const doing = busy(keys[0]);
      return v_flex().id(`restore-${s.id}`).gap(3).p(10).rounded(7).bg(t.surface)
        .child(h_flex().gap(8).items_center()
          .child(div().font_semibold().text_color(t.accent).child(keys.join(" + ")))
          .child(div().flex_1().truncate().text_color(t.foreground).child(s.title || "No title"))
          .child(doing ? div().text_color(t.working).child(`${doing} …`)
            : going.length ? div().text_color(t.dim).child("in progress")
            : !s.folder ? div().text_color(t.dim).child("no folder left")
            : button(t, `back-${s.id}`, "Bring back", true, () => request(keys[0], "restore", { keys, session: s }))))
        .child(dim([`Last used ${s.day}`, s.folder ? tilde(s.folder) : null, s.parts > 1 ? `${s.parts} files, joined when it comes back` : null].filter(Boolean).join(" · ")))
        .when(Boolean(s.folder) && !s.worktree, (el) => el.child(dim("Its worktree is gone. The session opens in the main checkout.")));
    };

    const found = this.sessions ?? [];
    const none = this.keys.filter((key) => !found.some((s) => s.keys[key]));

    return v_flex().id("agent-deck-restore").track_focus(this.handle).size_full().bg(t.popover).p(18).gap(10).text_size(13)
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Bring back a session"))
        .child(button(t, "restore-close", "Close", false, () => closeOverlay(props()?.overlay))))
      .child(dim("Finds the saved Claude Code conversations that ran on a branch or in a folder named after a ticket."))
      .child(h_flex().gap(8).items_center()
        .child(Input.new(this.input).flex_1().h(30).px(8).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground))
        .child(button(t, "restore-find", this.searching ? "Searching …" : "Find", true, (cx) => this.find(cx))))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(v_flex().id("agent-deck-restore-body").flex_1().gap(8).overflow_y_scrollbar()
        .children(found.map(session))
        .when(this.sessions !== null && none.length > 0, (el) => el.child(dim(`No saved conversation for ${none.join(", ")}.`))));
  }
}
