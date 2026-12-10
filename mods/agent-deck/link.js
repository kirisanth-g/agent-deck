// The link handler: a Ctrl/Cmd-click on a ticket address in a terminal shows the agent-deck proposal.
// A ticket that agent-deck does not know passes on, and opens in the browser as before.

import { openOverlay } from "herdr";
import { readQueue, proposalFor, savedById, ticketsOf, ticketIn } from "./store.js";

export async function handleLink({ link }) {
  if (link.kind !== "url") return "pass";
  const { key, ids } = ticketIn(link.url);
  if (!key && ids.length === 0) return "pass";
  try {
    // A later ticket of a bundle has no entry of its own: its bundle has the proposal.
    const mine = (tk) => (key ? tk.key === key : Boolean(tk.id) && ids.includes(String(tk.id)));
    const owner = (await readQueue()).queue.proposals.find((p) => ticketsOf(p).some(mine));
    const p = owner ?? (key ? await proposalFor(key) : await savedById(ids));
    if (!p) return "pass";
    openOverlay({ mod: "agent-deck", props: { view: "detail", key: p.key }, kind: "dialog", width: 620, height: 520 });
    return "handled";
  } catch {
    return "pass";
  }
}
