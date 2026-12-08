#!/bin/sh
# Link the agent-deck mod into the Herdr app, add its panels to a personal layout,
# and link the controller skill into Claude Code.
# Run it again after a change to the mod: it skips each finished step and restarts the panel.
set -eu

app_home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
repo="$(cd "$(dirname "$0")" && pwd)"
layout="deck"

[ -d "$app_home/mods" ] || { echo "Herdr app home not found at $app_home. Open Herdr once first." >&2; exit 1; }

# herdr-app prints its errors on stdout, so a failed command shows its output here.
herdr_do() {
  if ! out="$(herdr-app "do" "$@" 2>&1)"; then
    echo "herdr-app do $* failed:" >&2
    echo "$out" >&2
    exit 1
  fi
}

if [ ! -e "$app_home/mods/agent-deck" ]; then
  ln -s "$repo/mods/agent-deck" "$app_home/mods/agent-deck"
  echo "Linked the mod."
fi

# Herdr does not let a shipped layout change structure, so the panel goes in a personal copy.
if [ ! -f "$app_home/layouts/$layout.json" ]; then
  herdr_do layout.clone "{\"name\":\"main\",\"as\":\"$layout\"}"
  echo "Cloned the main layout as $layout."
fi

python3 - "$app_home/layouts/$layout.json" <<'EOF'
import json, sys

path = sys.argv[1]
with open(path) as f:
    doc = json.load(f)

def find(node, node_id):
    if node.get("id") == node_id:
        return node
    for child in node.get("children", []):
        hit = find(child, node_id)
        if hit:
            return hit
    return None

lists = find(doc, "sidebar-lists")
if lists is None:
    sys.exit("The layout has no sidebar-lists column. Add the agent-deck blocks by hand.")
added = []
for node_id, view in (("agent-deck-queue", "queue"), ("agent-deck", "repos")):
    if find(doc, node_id):
        continue
    block = {"id": node_id, "type": "block", "content": {"mod": "agent-deck", "props": {"view": view}}, "size": {"weight": 2}}
    lists["children"].insert(1, block)
    added.append(view)
# The settings row goes just above Herdr's own Settings row.
side = find(doc, "sidebar")
if side is not None and not find(doc, "agent-deck-link"):
    at = next((i for i, c in enumerate(side["children"]) if c.get("id") == "sidebar-footer"), len(side["children"]))
    side["children"].insert(at, {"id": "agent-deck-link", "type": "block", "content": {"mod": "agent-deck", "props": {"view": "link"}}, "size": {"px": 34}})
    added.append("link")
# Herdr's Settings window shows a layout's options under Look. It has switches and choices only,
# so the two agent-deck settings of those kinds go there. They start from the config file.
import os
try:
    with open(os.path.expanduser("~/.config/agent-deck/config.json")) as f:
        agent = json.load(f).get("agent", {})
except (OSError, ValueError):
    agent = {}
options = doc.setdefault("options", {})
if "agent_deck_sessions" not in options:
    options["agent_deck_sessions"] = {
        "kind": "choice", "label": "agent-deck: sessions at once",
        "description": "The most ticket sessions that run at one time.",
        "default": str(min(6, max(1, int(agent.get("maxParallel", 3))))),
        "choices": [{"value": str(n), "label": str(n)} for n in range(1, 7)],
    }
    added.append("sessions option")
if "agent_deck_trust" not in options:
    options["agent_deck_trust"] = {
        "kind": "switch", "label": "agent-deck: answer the trust screen",
        "description": "Answer Yes on Claude Code's trust screen for a worktree that agent-deck just made.",
        "default": agent.get("acceptTrust") is True,
    }
    added.append("trust option")
if added:
    with open(path, "w") as f:
        json.dump(doc, f, indent=2, ensure_ascii=False)
    print("Added to the layout: " + ", ".join(added) + ".")
EOF

mkdir -p "$app_home/data/agent-deck"

skills="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
if [ -d "$skills" ] && [ ! -e "$skills/deck-next" ]; then
  ln -s "$repo/skills/deck-next" "$skills/deck-next"
  echo "Linked the deck-next skill."
fi

# Herdr does not see an edit made through the link. A layout switch starts the mod again.
herdr_do layout.switch "{\"name\":\"main\"}"
herdr_do layout.switch "{\"name\":\"$layout\"}"
echo "Done. Herdr shows the $layout layout. Switch back with: herdr-app do layout.switch '{\"name\":\"main\"}'"
