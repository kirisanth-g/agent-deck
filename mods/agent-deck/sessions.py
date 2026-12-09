#!/usr/bin/env python3
"""Finds saved Claude Code conversations by ticket key, and makes one ready to resume.

  sessions.py find KEY [KEY ...]   the conversations that ran on a branch or in a folder named KEY
  sessions.py ready ID FOLDER      put the whole conversation where `claude --resume ID` in FOLDER reads it

Both print one JSON object. A failure prints { "error": "..." } and exits with 1.

A conversation can be in two or more files. Claude Code picks the file's folder from the folder the
session started in. When that folder is a worktree and the worktree is removed while the session runs,
the later entries go to a new folder under the same id. `ready` joins the parts again.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time

HOME = os.path.expanduser("~")
CLAUDE = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")
PROJECTS = os.path.join(CLAUDE, "projects")
BACKUPS = os.path.join(CLAUDE, "backups", "agent-deck")

FIELD = {name: re.compile(rb'"' + name.encode() + rb'":"([^"\\]*)"') for name in ("cwd", "gitBranch", "timestamp", "aiTitle", "uuid", "parentUuid")}
ID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")


def fail(text):
    print(json.dumps({"error": text}))
    sys.exit(1)


def files():
    """Every conversation file, once. A project folder can be a link to another one."""
    seen = set()
    try:
        names = sorted(os.listdir(PROJECTS))
    except OSError:
        return
    for name in names:
        folder = os.path.join(PROJECTS, name)
        if os.path.islink(folder) or not os.path.isdir(folder):
            continue
        for entry in os.listdir(folder):
            path = os.path.join(folder, entry)
            if entry.endswith(".jsonl") and ID.match(entry[:-6]) and os.path.isfile(path) and os.path.realpath(path) not in seen:
                seen.add(os.path.realpath(path))
                yield path


def first(name, line):
    hit = FIELD[name].search(line)
    return hit.group(1).decode("utf-8", "replace") if hit else None


def git(folder, *args):
    try:
        r = subprocess.run(["git", "-C", folder, *args], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.strip() if r.returncode == 0 else None


def place(folders):
    """Where to resume: the newest folder of the session that is still a checkout, or else its repo."""
    for folder in folders:
        if folder.startswith(CLAUDE) or not os.path.isdir(folder):
            continue
        top = git(folder, "rev-parse", "--show-toplevel")
        if top:
            return top
    for folder in folders:
        hit = re.match(r"(.+)\.worktrees/[^/]+", folder)
        if hit and os.path.isdir(hit.group(1)):
            return hit.group(1)
    return None


def find(keys):
    wanted = {key: re.compile(r"(?<![A-Za-z0-9])" + re.escape(key) + r"(?!\d)", re.I) for key in keys}
    lowered = [key.lower().encode() for key in keys]
    parts = {}  # id -> [{ first, last, title, folders, counts }]
    for path in files():
        with open(path, "rb") as f:
            data = f.read()
        part = {"first": None, "last": None, "title": None, "folders": [], "counts": {key: 0 for key in keys}}
        # Only a file that names a key needs the check of each line. Every file needs its dates.
        check = any(key in data.lower() for key in lowered)
        for line in data.splitlines():
            stamp = first("timestamp", line)
            if stamp:
                part["first"] = part["first"] or stamp
                part["last"] = stamp
            title = first("aiTitle", line)
            if title:
                part["title"] = title
            folder = first("cwd", line)
            if folder and (not part["folders"] or part["folders"][-1] != folder):
                part["folders"].append(folder)
            if check:
                names = " ".join(filter(None, (folder, first("gitBranch", line))))
                for key, pattern in wanted.items():
                    if names and pattern.search(names):
                        part["counts"][key] += 1
        parts.setdefault(os.path.basename(path)[:-6], []).append(part)

    sessions = []
    for sid, group in parts.items():
        # A part that an earlier join put in a longer file is not counted again.
        span = lambda p: (p["first"] or "", p["last"] or "")
        group = [p for p in group if not any(span(q)[0] <= span(p)[0] and span(p)[1] <= span(q)[1] and span(q) != span(p) for q in group)]
        counts = {key: sum(p["counts"][key] for p in group) for key in keys}
        if not any(counts.values()):
            continue
        group.sort(key=lambda p: p["first"] or "")
        folders = [f for p in reversed(group) for f in reversed(p["folders"])]
        folder = place(list(dict.fromkeys(folders)))
        tree = re.match(r"(.+)\.worktrees/([^/]+)$", folder or "")
        last = max((p["last"] or "") for p in group)
        day = time.strptime(last[:10], "%Y-%m-%d") if last else None
        sessions.append({
            "id": sid,
            "title": next((p["title"] for p in reversed(group) if p["title"]), ""),
            "last": last,
            "day": f"{time.strftime('%b', day)} {day.tm_mday}" if day else "",
            "keys": {key: n for key, n in counts.items() if n},
            "parts": len(group),
            "folder": folder,
            "worktree": bool(tree),
            "repo": os.path.basename(tree.group(1) if tree else folder or ""),
            "branch": tree.group(2) if tree else (git(folder, "branch", "--show-current") if folder else None),
        })
    sessions.sort(key=lambda s: s["last"], reverse=True)
    print(json.dumps({"sessions": sessions}))


def running(sid):
    """True when a Claude Code process was started with this id. Its file must not change under it."""
    try:
        listing = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    for line in listing.splitlines():
        pid, _, command = line.strip().partition(" ")
        words = command.split()
        if words and os.path.basename(words[0]) == "claude" and sid in words and pid != str(os.getpid()):
            return True
    return False


def ready(sid, folder):
    if not ID.match(sid):
        fail("The conversation id is not valid.")
    if not os.path.isdir(folder):
        fail(f"The folder {folder} does not exist.")
    # Claude Code names the project folder after the folder it runs in.
    target_dir = os.path.realpath(os.path.join(PROJECTS, re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(folder))))
    target = os.path.join(target_dir, f"{sid}.jsonl")

    parts = []
    for path in files():
        if os.path.basename(path) != f"{sid}.jsonl":
            continue
        with open(path, "rb") as f:
            lines = f.read().splitlines()
        ids = [first("uuid", line) for line in lines]
        parts.append({
            "path": path, "lines": lines, "ids": {i for i in ids if i},
            "first": next((s for s in (first("timestamp", line) for line in lines) if s), ""),
            "parent": next((first("parentUuid", line) for line, i in zip(lines, ids) if i), None),
        })
    if not parts:
        fail("No saved conversation has this id.")
    parts.sort(key=lambda p: (p["first"], -len(p["lines"])))

    used, have = [], set()
    for part in parts:
        if part["ids"] and part["ids"] <= have:
            continue  # a part that an earlier join put in a longer file
        if part["ids"] & have:
            fail("Two files of this conversation hold some of the same entries. They were not joined.")
        if used and part["parent"] and part["parent"] not in have:
            fail("A later file of this conversation does not continue the earlier one. They were not joined.")
        used.append(part)
        have |= part["ids"]

    if len(used) == 1 and os.path.realpath(used[0]["path"]) == os.path.realpath(target):
        print(json.dumps({"ok": True, "joined": 0}))
        return
    if running(sid):
        fail("A Claude Code session has this conversation open now.")

    backup = os.path.join(BACKUPS, sid, time.strftime("%Y%m%d-%H%M%S"))
    os.makedirs(backup, exist_ok=True)
    for part in used:
        shutil.copy2(part["path"], os.path.join(backup, os.path.basename(os.path.dirname(part["path"])) + ".jsonl"))
    os.makedirs(target_dir, exist_ok=True)
    with open(target + ".tmp", "wb") as f:
        for part in used:
            for line in part["lines"]:
                f.write(line + b"\n")
    os.replace(target + ".tmp", target)
    print(json.dumps({"ok": True, "joined": len(used), "backup": backup}))


def main():
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "find":
        find(list(dict.fromkeys(a.upper() for a in args[1:])))
    elif len(args) == 3 and args[0] == "ready":
        ready(args[1], os.path.expanduser(args[2]))
    else:
        fail("Usage: sessions.py find KEY [KEY ...] | sessions.py ready ID FOLDER")


if __name__ == "__main__":
    main()
