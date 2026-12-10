// The Queue view: the tickets the controller proposes, and the ones in progress.
// The controller is a Claude session. It writes the queue file; this view never ranks work.
// Nothing starts until the person presses Approve.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, run, spaces, panes, agents, theme, notify, checking, home, appHome, readTextFile, writeTextFile, watchFolder, openOverlay, shared, setShared, nextCommand, pickFolder } from "herdr";
import { config, readConfig, writeConfig, repos, locate, tilde, checkouts, makeWorktree, make, out, agentSettings, syncLook } from "./lib.js";
import { openSettings, openRestore, openAdd } from "./row.js";
import { dir, file, saved, readQueue, proposalFor, ticketsOf, label } from "./store.js";

export { dir, readQueue, proposalFor, ticketsOf, label };

const CONTROLLER = "Controller";
// The controller can reach every repo, so a message typed there by mistake must not start work.
const CONTROLLER_ROLE = "You are the agent-deck controller. You only propose tickets, with the deck-next skill, and answer questions about the queue. "
  + "Do not edit files, commit, push, rebase, change a ticket or change a pull request, except to write the agent-deck queue file. "
  + "When a message asks for work on a ticket, a branch or a pull request, do not do it. "
  + "Say that this is the controller, and name the Herdr space of that ticket if you know it.";
const DEFAULT_TASK = "/ticket-start {ticket}";

const BUSY = "agent-deck.busy"; // shared by every view: ticket key -> what runs for it now
// A dialog closes before its work can finish, and Herdr cancels the work of a closed view.
// So a dialog leaves a request here, and the Queue view, which stays open, does the work.
// "restore" also carries a job: { keys, session }, a conversation that the Restore dialog found.
// "add" carries { items }: the ticket keys or addresses that the person typed in the Add dialog.
const REQUEST = "agent-deck.request"; // { key, action: "approve" | "skip" | "split" | "finish" | "resume" | "restore" | "add", job? } or null

export function request(key, action, job) {
  setShared(REQUEST, { key, action, job });
  run("agent-deck.request");
}

export const message = (err) => (err instanceof Error ? err.message : String(err));

export const busy = (key) => (shared(BUSY) ?? {})[key];
function setBusy(key, what) {
  const next = { ...(shared(BUSY) ?? {}) };
  if (what) next[key] = what; else delete next[key];
  setShared(BUSY, next);
}

// A proposal can name a repo that the Repos list does not have. Approve stops and asks on the card.
const ASK = "agent-deck.ask"; // ticket key -> { name, path?, hidden? }
export const asked = (key) => (shared(ASK) ?? {})[key];
function setAsk(key, what) {
  const next = { ...(shared(ASK) ?? {}) };
  if (what) next[key] = what; else delete next[key];
  setShared(ASK, next);
}

export const spaceFor = (key) => spaces().find((s) => s.named && s.name === key);

// Sets one proposal's state in the file. The write fails if the controller changed the file meanwhile.
export async function mark(key, state) {
  const { raw, queue } = await readQueue();
  const proposals = queue.proposals.map((p) => (p.key === key ? { ...p, state } : p));
  await writeTextFile(file(), `${JSON.stringify({ ...queue, proposals }, null, 2)}\n`, raw);
}

// Turns a bundle back into one proposal for each ticket.
export async function split(p) {
  try {
    const { raw, queue } = await readQueue();
    const single = (q, tk) => ({
      key: tk.key, ...(tk.id ? { id: tk.id } : {}), title: tk.title, url: tk.url, reason: tk.reason ?? q.reason, repos: tk.repos ?? q.repos,
      branch: tk.branch ?? tk.key, size: tk.size ?? q.size, details: tk.details ?? q.details, state: "proposed",
    });
    const proposals = queue.proposals.flatMap((q) => (q.key === p.key ? ticketsOf(q).map((tk) => single(q, tk)) : [q]));
    await writeTextFile(file(), `${JSON.stringify({ ...queue, proposals }, null, 2)}\n`, raw);
  } catch (err) {
    notify({ title: "Split failed", body: message(err), level: "error" });
  }
}

async function save(p) {
  await exec("mkdir", ["-p", `${dir()}/tickets`]);
  await writeTextFile(saved(p.key), `${JSON.stringify({ ...p, state: "started" }, null, 2)}\n`, await readTextFile(saved(p.key)));
}

const pause = (ms) => exec("sleep", [String(ms / 1000)]);

// Answers "Yes" on Claude Code's trust screen for a new worktree, when agent.acceptTrust is on.
// Claude Code asks once for each new folder that carries its own pre-approved permissions.
// Resolves with true when it answered. It presses nothing unless the screen shows the question.
async function acceptTrust(terminal) {
  const YES = "Yes, I trust this folder";
  const screen = async () => out(await exec("hc", ["read", terminal, "--lines", "60"]));
  for (let tries = 0; tries < 15; tries++) {
    await pause(1000);
    const text = await screen();
    if (!text.includes(YES)) {
      // The prompt box means Claude Code started with no question.
      if (text.includes("? for shortcuts") || /\n\s*❯ /.test(text)) return false;
      continue;
    }
    const chosen = () => new RegExp(`❯\\s*${YES}`);
    if (!chosen().test(text)) {
      await exec("hc", ["keys", terminal, "down"]);
      await pause(400);
      if (!chosen().test(await screen())) return false;
    }
    await exec("hc", ["keys", terminal, "enter"]);
    return true;
  }
  return false;
}

// Makes a worktree in each repo of the proposal, then one space with a tab for each repo,
// and one Claude session that sees every worktree.
export async function approve(p) {
  if (busy(p.key)) return;
  setBusy(p.key, "starting");
  try {
    const cfg = await config();
    const { cap, trust } = agentSettings(cfg);
    const running = (await readQueue()).queue.proposals.filter((q) => q.state === "started" && spaceFor(q.key)).length;
    if (running >= cap) throw new Error(`${running} sessions run now and the cap is ${cap}. Finish one, or raise "sessions at once" in the settings.`);
    if (!p.branch || !Array.isArray(p.repos) || p.repos.length === 0) throw new Error("The proposal names no branch or no repo.");

    const known = await repos();
    // Before any worktree is made: a start that stops half way leaves worktrees behind.
    const missing = p.repos.find((name) => !known.some((r) => r.name === name));
    if (missing) {
      const found = await locate(missing);
      setAsk(p.key, { name: missing, ...found });
      notify({ title: `${label(p)} needs a repo`, body: `${missing} is ${found.hidden ? "switched off" : "not"} in the Repos list. Answer on its card in the Queue panel.`, level: "warning" });
      setBusy(p.key, null);
      return;
    }
    setAsk(p.key, null);
    const places = [];
    for (const name of p.repos) {
      const repo = known.find((r) => r.name === name);
      setBusy(p.key, `worktree in ${name}`);
      const have = (await checkouts(repo)).find((c) => c.branch === p.branch);
      places.push({ name, path: (have ?? (await makeWorktree(repo, p.branch))).path, isNew: !have });
    }

    const [first, ...rest] = places;
    const tickets = ticketsOf(p);
    const keys = tickets.map((tk) => tk.key);
    const bundle = keys.length > 1;
    // A key that the controller made is not in the tracker. The session finds the ticket by its id.
    const names = tickets.filter((tk) => tk.id)
      .map((tk) => `${tk.key} is the short name of the tracker item ${tk.id}${tk.url ? `, at ${tk.url}` : ""}. `).join("");
    // A start skill makes its own worktree unless it is told that one exists.
    const where = `The workspace exists: do not create a worktree${bundle ? "" : " or a branch"}. `
      + `This folder is the ${first.name} worktree on branch ${p.branch}.`
      + (rest.length ? ` The other worktrees: ${rest.map((r) => `${r.name} at ${r.path}`).join(", ")}.` : "");
    // Each ticket of a bundle keeps its own pull request, so the branches form a stack.
    const order = bundle
      ? `\n\nThis space holds ${keys.length} related tickets. Do them in this order: ${keys.join(", ")}. `
        + `Give each ticket its own branch and its own pull request. Branch ${p.branch} is for ${keys[0]}. `
        + `Make the branch of each later ticket in these same worktrees, from the branch of the ticket before it, `
        + `and set the base of its pull request to that branch, so the pull requests form a stack. `
        + `Open the pull request of a ticket before you start the next ticket.`
      : "";
    const words = { "{ticket}": keys, "{url}": tickets.map((tk) => tk.url), "{id}": tickets.map((tk) => tk.id ?? tk.key), "{title}": [p.title] };
    const opening = Object.entries(words).reduce((text, [word, values]) => text.replaceAll(word, values.filter(Boolean).join(" ")), String(cfg.agent?.task ?? DEFAULT_TASK));
    const task = `${opening}\n\n${names}${where}${order}`;
    // The first message goes before --add-dir: that flag takes every word after it as a folder.
    const argv = ["claude", task, ...(rest.length ? ["--add-dir", ...rest.map((r) => r.path)] : [])];
    const made = await make("space.new", { name: p.key, folder: first.path, tab: first.name, argv, focus: false });
    for (const other of rest) await make("tab.new", { space: made.space, name: other.name, folder: other.path, focus: false });
    // Only a worktree that this run made: an older folder may hold changes the person has not seen.
    if (trust && first.isNew && made.terminal) {
      setBusy(p.key, "trust screen");
      await acceptTrust(made.terminal);
    }
    await mark(p.key, "started");
    await save(p);
    notify({ title: `${label(p)} started`, body: places.map((x) => x.name).join(", "), level: "success", action: { name: "space.select", args: { id: made.space } } });
  } catch (err) {
    notify({ title: `${p.key} did not start`, body: message(err), level: "error" });
  }
  setBusy(p.key, null);
}

// Answers the question of Approve: puts the missing repo in the Repos list, then starts the ticket.
// `pick` opens the folder picker. Without it, the folder that agent-deck found is used.
export async function addRepo(p, pick) {
  const ask = asked(p.key);
  if (!ask || busy(p.key)) return;
  try {
    let path = ask.path;
    if (pick || !path) {
      const folder = await pickFolder({ prompt: "Add repo" });
      if (!folder) return;
      path = folder.replace(/\/+$/, "");
      // The Repos list names a repo after its folder, and the proposal finds the repo by that name.
      const named = path.split("/").pop();
      if (named !== ask.name) throw new Error(`That folder is named ${named}. The proposal names ${ask.name}.`);
      if ((await exec("git", ["rev-parse", "--git-dir"], { cwd: path })).code !== 0) throw new Error("That folder is not a git repo.");
    }
    const { raw, cfg } = await readConfig();
    const list = cfg.repos ?? {};
    const hide = (list.hide ?? []).filter((name) => name !== ask.name);
    const add = ask.hidden && !pick ? list.add ?? [] : [...new Set([...(list.add ?? []), tilde(path)])];
    await writeConfig({ ...cfg, repos: { ...list, add, hide } }, raw);
    setAsk(p.key, null);
    run("agent-deck.reload");
  } catch (err) {
    notify({ title: `${ask.name} was not added`, body: message(err), level: "error" });
    return;
  }
  await approve(p);
}

export const cancelAsk = (p) => setAsk(p.key, null);

// Closes the space of a ticket and removes its worktrees. The branches stay.
// It stops before it closes anything when a worktree holds changes that are not committed.
export async function finish(p) {
  if (busy(p.key)) return;
  setBusy(p.key, "finishing");
  try {
    const known = await repos();
    const places = [];
    for (const name of p.repos ?? []) {
      const repo = known.find((r) => r.name === name);
      if (!repo) continue;
      const at = (await checkouts(repo)).find((c) => !c.main && c.path.endsWith(`.worktrees/${p.branch}`));
      if (!at) continue;
      const state = await exec("git", ["status", "--porcelain"], { cwd: at.path });
      if (state.code !== 0 || out(state)) throw new Error(`The ${name} worktree has changes that are not committed. Commit or discard them, then finish again.`);
      places.push({ repo, at });
    }
    const space = spaceFor(p.key);
    if (space) {
      await make("space.close", { id: space.id, confirmed: true });
      await pause(1500);
    }
    for (const { repo, at } of places) {
      setBusy(p.key, `removing the ${repo.name} worktree`);
      // wt rm also keeps the session history and removes the dev host. It forces, so the check above matters.
      const r = repo.wt
        ? await exec("wt", ["rm", p.branch], { cwd: repo.path, timeout: 120000 })
        : await exec("git", ["worktree", "remove", at.path], { cwd: repo.path });
      if (r.code !== 0) throw new Error((r.stderr ?? "").trim() || out(r) || `The ${repo.name} worktree was not removed.`);
    }
    const { raw, queue } = await readQueue();
    const proposals = queue.proposals.filter((q) => q.key !== p.key);
    await writeTextFile(file(), `${JSON.stringify({ ...queue, proposals }, null, 2)}\n`, raw);
    notify({ title: `${label(p)} finished`, body: `${places.length} worktree${places.length === 1 ? "" : "s"} removed. The branches stay.`, level: "success" });
  } catch (err) {
    notify({ title: `${label(p)} did not finish`, body: message(err), level: "error" });
  }
  setBusy(p.key, null);
}

const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

// True when Claude Code runs in the terminal. A session on the trust screen reports no status,
// so the test is the program in front, not the status.
async function runsClaude(terminal) {
  try { return JSON.parse(out(await exec("hc", ["get", terminal]))).foreground?.name === "claude"; } catch { return false; }
}

const terminalOf = (space) => {
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.terminal)?.terminal;
};

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// The Claude Code session of a ticket that most needs the person, or null. Herdr keeps this live.
const sessionOf = (p) => {
  const space = spaceFor(p.key);
  const mine = agents().filter((a) => a.space === space?.id && a.app === "claude-code");
  return mine.sort((a, b) => RANK[b.status] - RANK[a.status])[0] ?? null;
};
const age = (since) => {
  if (!since) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - since) / 60000));
  return minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
};

// What the panel shows without a wait: a space whose terminals report no Claude Code session.
export const stopped = (p) => {
  const space = spaceFor(p.key);
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  return !space || !panes().some((pane) => tabs.has(pane.tab) && pane.app === "claude-code");
};

// The id of the newest Claude Code conversation that ran in a folder, or null.
// The worktrees of one repo can share a project folder, so the folder inside each file decides.
async function lastSession(path) {
  const project = `${home()}/.claude/projects/${path.replace(/[^A-Za-z0-9]/g, "-")}`;
  const find = 'for f in $(ls -t "$2"/*.jsonl 2>/dev/null); do if grep -q -F -- "$1" "$f"; then echo "$f"; break; fi; done';
  const r = await exec("sh", ["-c", find, "sh", `"cwd":"${path}"`, project], { timeout: 60000 });
  return out(r).match(/([0-9a-f-]{36})\.jsonl$/)?.[1] ?? null;
}

// The script that reads the saved conversations of Claude Code.
export const script = () => `${appHome()}/mods/agent-deck/sessions.py`;

// Puts the whole conversation where `claude --resume` in this folder reads it.
// A worktree that is removed while its session runs leaves the conversation in two files.
async function ready(id, folder) {
  const r = await exec("python3", [script(), "ready", id, folder], { timeout: 120000 });
  let done = {};
  try { done = JSON.parse(out(r) || "{}"); } catch { /* the error below covers it */ }
  if (r.code !== 0 || done.error) throw new Error(done.error || (r.stderr ?? "").trim() || "The saved conversation was not made ready.");
}

// Starts a conversation again: in the space of the ticket when it is open, or else in a new space.
async function open(p, places, id) {
  const [first, ...rest] = places;
  const argv = ["claude", "--resume", id, ...(rest.length ? ["--add-dir", ...rest.map((r) => r.path)] : [])];
  const space = spaceFor(p.key);
  const terminal = terminalOf(space);
  if (space && terminal) {
    if (await runsClaude(terminal)) throw new Error("A Claude Code session runs in this space already.");
    await ready(id, first.path);
    await exec("hc", ["send", terminal, `cd ${quote(first.path)} && ${argv.map(quote).join(" ")}`]);
    return space.id;
  }
  await ready(id, first.path);
  const made = await make("space.new", { name: p.key, folder: first.path, tab: first.name, argv, focus: false });
  for (const other of rest) await make("tab.new", { space: made.space, name: other.name, folder: other.path, focus: false });
  return made.space;
}

// Starts the session of a ticket again, with its conversation, after a restart ended it.
// It uses the space when the space is still open, and makes the space again when it is not.
export async function resume(p) {
  if (busy(p.key)) return;
  setBusy(p.key, "resuming");
  try {
    const known = await repos();
    const places = [];
    for (const name of p.repos ?? []) {
      const repo = known.find((r) => r.name === name);
      const at = repo && (await checkouts(repo)).find((c) => !c.main && c.path.endsWith(`.worktrees/${p.branch}`));
      if (at) places.push({ name, path: at.path });
    }
    // An entry that was brought back names its conversation and the folder it opens in.
    if (places.length === 0 && p.session && p.folder && (await exec("test", ["-d", p.folder])).code === 0) {
      places.push({ name: p.repos?.[0] ?? "session", path: p.folder });
    }
    if (places.length === 0) throw new Error("No worktree of this ticket is left. Finish it to take it off the list.");
    const id = p.session ?? (await lastSession(places[0].path));
    if (!id) throw new Error(`No saved conversation ran in ${places[0].path}.`);
    await open(p, places, id);
    notify({ title: `${label(p)} resumed`, body: "The session waits for your next message.", level: "success" });
  } catch (err) {
    notify({ title: `${label(p)} did not resume`, body: message(err), level: "error" });
  }
  setBusy(p.key, null);
}

// Puts a conversation that the Restore dialog found back in progress: a queue entry and a space.
// One conversation can hold two or more tickets. The entry is then a bundle, under the first key.
export async function bringBack(job) {
  const { keys, session } = job;
  const [key] = keys;
  if (busy(key)) return;
  setBusy(key, "bringing back");
  try {
    const { raw, queue } = await readQueue();
    const taken = queue.proposals.find((q) => q.state === "started" && ticketsOf(q).some((tk) => keys.includes(tk.key)));
    if (taken) throw new Error(`${label(taken)} is in progress already. Use Resume on its row.`);
    if (!session.folder) throw new Error("No folder of this conversation is left.");

    const old = [];
    for (const k of keys) {
      const text = await readTextFile(saved(k));
      old.push(text === null ? {} : JSON.parse(text));
    }
    // The queue holds no tracker address of its own. On a tracker whose address has the key,
    // the address of another entry gives the address of this one.
    const like = queue.proposals.find((q) => !q.id && typeof q.url === "string" && q.url.includes(`/${q.key}`));
    // A Linear address has the title after the key. The address works without it.
    const address = (k) => (like ? `${like.url.slice(0, like.url.indexOf(`/${like.key}`))}/${k}` : undefined);
    const tickets = keys.map((k, i) => ({
      key: k,
      ...(old[i].id ? { id: old[i].id } : {}),
      title: old[i].title ?? (i === 0 ? session.title : ""),
      url: old[i].url ?? address(k),
    }));
    const p = {
      key, ...(tickets[0].id ? { id: tickets[0].id } : {}), title: tickets[0].title, url: tickets[0].url,
      ...(tickets.length > 1 ? { tickets } : {}),
      reason: "Brought back from a saved conversation.",
      repos: [session.repo], branch: session.branch, size: old[0].size, details: old[0].details,
      session: session.id, folder: session.folder, state: "started",
    };
    // An entry of the same key that is proposed or skipped gives way.
    const proposals = [p, ...queue.proposals.filter((q) => !keys.includes(q.key))];
    await writeTextFile(file(), `${JSON.stringify({ ...queue, proposals }, null, 2)}\n`, raw);
    await save(p);
    const space = await open(p, [{ name: session.repo, path: session.folder }], session.id);
    notify({ title: `${label(p)} is back`, body: "The session waits for your next message.", level: "success", action: { name: "space.select", args: { id: space } } });
  } catch (err) {
    notify({ title: `${keys.join(", ")} did not come back`, body: message(err), level: "error" });
  }
  setBusy(key, null);
}

export async function skip(p) {
  try { await mark(p.key, "skipped"); } catch (err) { notify({ title: "Skip failed", body: message(err), level: "error" }); }
}

export function button(t, id, label, strong, press) {
  return div().id(id).px(8).h(22).rounded(5).items_center().flex()
    .bg(strong ? t.solid : t.raised).text_color(strong ? t.solid_foreground : t.foreground)
    .hover((s) => s.opacity(0.85))
    .on_click((_e, cx) => { cx.stop_propagation(); press(cx); })
    .child(label);
}

export class Queue {
  init(cx) {
    this.queue = { proposals: [] };
    this.error = "";
    if (checking()) return;
    // Shared state outlives the app. No work survives a restart, so no ticket is busy now.
    setShared(BUSY, {});
    setShared(ASK, {});
    this.load(cx);
    cx.timer.every(10000, (cx) => { this.load(cx); this.serve(cx); });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = String(await nextCommand());
        if (command.endsWith("find-next")) this.findNext(cx);
        if (command.endsWith("ticket")) this.ticket();
        if (command.endsWith("settings")) openSettings();
        if (command.endsWith("resume")) this.resumeAll(cx);
        if (command.endsWith("restore")) openRestore();
        if (command.endsWith("add")) openAdd();
        this.serve(cx);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        await watchFolder(dir());
        await this.read();
        cx.notify();
      }
    });
  }

  load(cx) {
    cx.spawn(async (cx) => { await this.read(); cx.notify(); });
  }

  async read() {
    try {
      this.queue = (await readQueue()).queue;
      this.error = "";
      await syncLook();
    } catch (err) {
      this.error = `The queue file is not valid: ${message(err)}`;
    }
  }

  // Asks the controller for a new list.
  findNext(cx) { this.tell(cx, "/deck-next", true); }

  // Asks the controller to read tickets that the person named, and to propose them.
  add(cx, items) {
    this.tell(cx, `/deck-next add ${items.join(" ")}`, false);
    notify({ title: `The controller reads ${items.length === 1 ? "the ticket" : `${items.length} tickets`}`, body: "Each proposal shows in the queue when it is ready.", level: "info" });
  }

  // Sends a message to the controller. Starts the controller session when none is open.
  // `show` goes to the controller's space.
  tell(cx, text, show) {
    cx.spawn(async (cx) => {
      try {
        const space = spaces().find((s) => s.named && s.name === CONTROLLER);
        const terminal = terminalOf(space);
        if (space && terminal) {
          // After a restart the space is open but its terminal is a shell: start the controller there.
          const start = `claude ${quote(text)} --append-system-prompt ${quote(CONTROLLER_ROLE)}`;
          await exec("hc", ["send", terminal, (await runsClaude(terminal)) ? text : start]);
          if (show) run("space.select", { id: space.id });
        } else {
          const cfg = await config();
          const folder = String(cfg.controller?.folder ?? "~").replace(/^~(?=\/|$)/, home());
          await make("space.new", { name: CONTROLLER, folder, argv: ["claude", text, "--append-system-prompt", CONTROLLER_ROLE], focus: show });
        }
      } catch (err) {
        notify({ title: "The controller did not get the message", body: message(err), level: "error" });
      }
      cx.notify();
    });
  }

  // Does what a dialog asked for. The timer calls this too, in case the command did not arrive.
  serve(cx) {
    const asked = shared(REQUEST);
    if (!asked) return;
    setShared(REQUEST, null);
    if (asked.action === "restore") { this.act(bringBack, asked.job, cx); return; }
    if (asked.action === "add") { this.add(cx, asked.job.items); return; }
    const p = this.queue.proposals.find((q) => q.key === asked.key);
    if (p) this.act({ skip, split, finish, resume }[asked.action] ?? approve, p, cx);
  }

  act(what, p, cx) {
    cx.spawn(async (cx) => { await what(p); await this.read(); cx.notify(); });
  }

  // One at a time: each resume reads the repos and the saved conversations.
  resumeAll(cx) {
    cx.spawn(async (cx) => {
      for (const p of this.queue.proposals.filter((q) => q.state === "started" && stopped(q))) await resume(p);
      await this.read();
      cx.notify();
    });
  }

  details(p) {
    openOverlay({ mod: "agent-deck", props: { view: "detail", key: p.key }, kind: "dialog", width: 620, height: 520 });
  }

  // Shows the proposal of the space that the person is in. A ticket space has the name of its first ticket.
  ticket() {
    const space = spaces().find((s) => s.active);
    if (space?.named) this.details({ key: space.name });
    else notify({ title: "This space is not a ticket space", level: "warning" });
  }

  render(_cx) {
    const t = theme();
    const head = (p) => h_flex().gap(6).items_center()
      .child(div().id(`key-${p.key}`).font_semibold().text_color(t.accent)
        .when(Boolean(p.url), (el) => el.on_click((_e, cx) => { cx.stop_propagation(); exec("open", [p.url]); }))
        .child(label(p)))
      .child(div().flex_1().truncate().text_color(t.foreground).child(p.title ?? ""));
    const bundled = (p) => ticketsOf(p).length > 1;

    const proposed = (p) => v_flex().id(`card-${p.key}`).gap(3).p(8).rounded(7).bg(t.surface)
      .hover((s) => s.bg(t.raised))
      .on_click(() => this.details(p))
      .child(head(p))
      .when(bundled(p), (el) => el.child(div().text_color(t.foreground).child(`One space, in order: ${ticketsOf(p).map((tk) => tk.key).join(", ")}`)))
      .when(Boolean(p.reason), (el) => el.child(div().text_color(t.muted).child(p.reason.length > 96 ? `${p.reason.slice(0, 96).trimEnd()}…` : p.reason)))
      .child(div().text_color(t.dim).child([...(p.repos ?? []), p.size].filter(Boolean).join(" · ")))
      .child(busy(p.key)
        ? div().text_color(t.working).child(`${busy(p.key)} …`)
        : asked(p.key) ? missing(p, asked(p.key))
        : h_flex().gap(6)
          .child(button(t, `ok-${p.key}`, "Approve", true, (cx) => this.act(approve, p, cx)))
          .child(button(t, `no-${p.key}`, "Skip", false, (cx) => this.act(skip, p, cx)))
          .when(bundled(p), (el) => el.child(button(t, `split-${p.key}`, "Split", false, (cx) => this.act(split, p, cx))))
          .child(button(t, `more-${p.key}`, "Details", false, () => this.details(p))));

    // Approve found a repo that the Repos list does not have.
    const missing = (p, ask) => v_flex().gap(5)
      .child(div().text_color(t.blocked).child(ask.hidden ? `The repo ${ask.name} is switched off in the Repos list.`
        : `The repo ${ask.name} is not in the Repos list.${ask.path ? ` Found at ${tilde(ask.path)}.` : ""}`))
      .child(h_flex().gap(6)
        .when(Boolean(ask.path), (el) => el.child(button(t, `add-${p.key}`, ask.hidden ? "Switch on" : "Add", true, (cx) => this.act((q) => addRepo(q, false), p, cx))))
        .child(button(t, `pick-${p.key}`, ask.path ? "Other folder" : "Choose folder", !ask.path, (cx) => this.act((q) => addRepo(q, true), p, cx)))
        .child(button(t, `drop-${p.key}`, "Cancel", false, (cx) => { cancelAsk(p); cx.notify(); })));

    const started = (p) => {
      const space = spaceFor(p.key);
      const off = stopped(p) && !busy(p.key);
      const session = off ? null : sessionOf(p);
      const state = session?.status ?? "idle";
      const tone = { blocked: t.blocked, working: t.working, done: t.accent, idle: t.accent }[state];
      const news = { blocked: "needs you", done: "done" }[state];
      return h_flex().id(`go-${p.key}`).h(24).px(8).gap(6).items_center().rounded(5)
        .hover((s) => s.bg(t.hover))
        .on_click(() => { if (space) run("space.select", { id: space.id }); })
        .child(div().w(6).h(6).rounded(3).bg(off ? t.border : tone))
        .child(div().text_color(space ? t.foreground : t.muted).child(label(p)))
        .child(div().flex_1().truncate().text_color(t.dim).child(busy(p.key) ? `${busy(p.key)} …` : off ? (space ? "session stopped" : "space closed") : !news ? (p.title ?? "")
          : div().text_color(tone).child([news, age(session.since)].filter(Boolean).join(" · "))))
        .when(off, (el) => el.child(button(t, `resume-${p.key}`, "Resume", true, (cx) => this.act(resume, p, cx))))
        .child(button(t, `info-${p.key}`, "Details", false, () => this.details(p)));
    };

    const list = this.queue.proposals;
    const open = list.filter((p) => (p.state ?? "proposed") === "proposed");
    // The tickets that need the person come first.
    const need = (p) => (stopped(p) ? 0 : RANK[sessionOf(p)?.status ?? "idle"]);
    const going = list.filter((p) => p.state === "started").sort((a, b) => need(b) - need(a));

    return v_flex().id("agent-deck-queue").size_full().bg(t.chrome).p(8).gap(8).text_size(12.5).overflow_y_scrollbar()
      .child(h_flex().px(4).items_center().justify_between()
        .child(div().text_color(t.muted).child("Queue"))
        .child(h_flex().gap(6)
          .child(button(t, "add", "Add", false, () => { openAdd(); }))
          .child(button(t, "restore", "Bring back", false, () => { openRestore(); }))
          .child(button(t, "find-next", "Find next work", false, (cx) => this.findNext(cx)))))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .when(!this.error && open.length === 0, (el) => el.child(div().px(4).text_color(t.dim).child("No proposals. Press Find next work.")))
      .children(open.map(proposed))
      .when(going.length > 0, (el) => el
        .child(h_flex().px(4).pt(4).items_center().justify_between()
          .child(div().text_color(t.muted).child("In progress"))
          .when(going.filter(stopped).length > 1, (row) => row.child(button(t, "resume-all", "Resume all", false, (cx) => this.resumeAll(cx)))))
        .children(going.map(started)));
  }
}
