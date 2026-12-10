// The Add view: the person names tickets that the controller did not propose, as a dialog.
// The controller reads each ticket and writes its proposal. Nothing starts without Approve.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, props, closeOverlay, checking } from "herdr";
import { config, TRACKERS, trackerOf } from "./lib.js";
import { readQueue, ticketsOf } from "./store.js";
import { request, button, message } from "./queue.js";

const KEY = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]*-\d+(?![A-Za-z0-9])/;

// What the person typed, as the words for the controller: { items, bad }.
// A tracker with keys takes a key or an address that holds one. Asana takes the address of a task.
export function ticketWords(text, kind) {
  const items = [];
  const bad = [];
  for (const word of text.split(/[\s,]+/).filter(Boolean)) {
    const address = /^https?:\/\//i.test(word);
    const item = kind === "asana"
      ? (address && /\d{6,}/.test(word) ? word : null)
      : (address ? word : word.toUpperCase()).match(KEY)?.[0] ?? null;
    if (item === null) bad.push(word); else if (!items.includes(item)) items.push(item);
  }
  return { items, bad };
}

export class Add {
  init(cx) {
    this.kind = "jira";
    this.error = "";
    this.input = InputState.new({ value: "", placeholder: "" });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.input.focus();
    cx.spawn(async (cx) => {
      try { this.kind = trackerOf(await config()).kind; } catch (err) { this.error = message(err); }
      cx.notify();
    });
  }

  submit(cx) {
    cx.spawn(async (cx) => {
      try {
        const { items, bad } = ticketWords(this.input.value(), this.kind);
        if (bad.length) throw new Error(this.kind === "asana" ? `Not the address of an Asana task: ${bad.join(", ")}` : `No ticket key in: ${bad.join(", ")}`);
        if (items.length === 0) throw new Error("Type one ticket or more.");
        // A ticket that is proposed or in progress has its entry. A skipped one can come back.
        const live = (await readQueue()).queue.proposals.filter((p) => p.state !== "skipped").flatMap(ticketsOf);
        const have = items.filter((item) => live.some((tk) => (this.kind === "asana" ? Boolean(tk.id) && item.includes(String(tk.id)) : tk.key === item)));
        if (have.length) throw new Error(`In the queue already: ${have.join(", ")}`);
        request(null, "add", { items });
        closeOverlay(props()?.overlay);
      } catch (err) {
        this.error = message(err);
        cx.notify();
      }
    });
  }

  render(_cx) {
    const t = theme();
    const dim = (text) => div().text_color(t.dim).text_size(12).child(text);
    const what = this.kind === "asana"
      ? "Paste the address of each Asana task."
      : `Type each ${TRACKERS[this.kind].name} ticket key, for example ABC-123, or paste its address.`;
    return v_flex().id("agent-deck-add").track_focus(this.handle).size_full().bg(t.popover).p(18).gap(10).text_size(13)
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Add a ticket"))
        .child(button(t, "add-close", "Close", false, () => closeOverlay(props()?.overlay))))
      .child(dim(`${what} The controller reads each ticket and puts its proposal in the queue. Nothing starts until you approve it.`))
      .child(h_flex().gap(8).items_center()
        .child(Input.new(this.input).flex_1().h(30).px(8).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground))
        .child(button(t, "add-go", "Add", true, (cx) => this.submit(cx))))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)));
  }
}
