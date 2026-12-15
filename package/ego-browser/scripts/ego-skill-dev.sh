#!/usr/bin/env bash
# Load the ego-browser SDK and Skill from a local ego-lite checkout into the
# installed ego lite (macOS), to try changes in a real browser and agent.
#
#   ego-skill-dev install [checkout]   build and install (default: current checkout)
#   ego-skill-dev status               what ego lite and the agents load now
#   ego-skill-dev restore              go back to what the app ships
#
# install builds package/ego-browser and copies dist/out/ (SDK + usage guide)
# into ego lite's debug SDK directory, which every new `ego-browser nodejs` /
# `ego-browser skill` call loads instead of the bundled SDK, and points the
# agents' entry Skill (~/.claude, ~/.agents, ~/.codex skills/ego-browser) at
# this build's copy of skills/ego-browser/. Start a new agent conversation
# afterwards: a running one keeps the Skill it already read.
set -euo pipefail

DEBUG_DIR="$HOME/Library/Application Support/Citro Labs/debug"
EGO_SHARE="$HOME/.local/share/ego"
APP_ENTRY="$EGO_SHARE/ego-skills"
DEV_ENTRY="$HOME/.local/share/ego-skill-dev/ego-browser"
AGENT_LINKS=("$HOME/.claude/skills/ego-browser" "$HOME/.agents/skills/ego-browser" "$HOME/.codex/skills/ego-browser")
MARKER=".ego-skill-dev"
# The CLI of the ego lite version that is running; PATH's ego-browser may
# drive ego.app instead.
CLI="$EGO_SHARE/active_version_dir/Helpers/ego-browser"

die() { echo "ego-skill-dev: $*" >&2; exit 1; }

usage() { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

guide_head() {
  [ -x "$CLI" ] || { echo "  (ego lite CLI not found at $CLI)"; return; }
  "$CLI" skill 2>&1 | head -2 | sed 's/^/  /' || true
}

install() {
  local repo=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -h|--help) usage ;;
      -*) die "unknown option $1" ;;
      *) repo="$1" ;;
    esac
    shift
  done
  repo=$(git -C "${repo:-$PWD}" rev-parse --show-toplevel 2>/dev/null) \
    || die "not inside an ego-lite checkout: ${repo:-$PWD}"
  local pkg="$repo/package/ego-browser"
  [ -f "$pkg/package.json" ] || die "$repo has no package/ego-browser"

  echo "Building $pkg"
  local log
  log=$(mktemp)
  if ! (cd "$pkg" && { [ -d node_modules ] || npm install --silent; } && npm run --silent build) >"$log" 2>&1; then
    cat "$log" >&2
    rm -f "$log"
    die "build failed"
  fi
  rm -f "$log"
  [ -f "$pkg/dist/out/index.js" ] || die "build produced no dist/out/index.js"

  # Keep a debug SDK this script did not install, once, instead of
  # overwriting it.
  if [ -e "$DEBUG_DIR" ] && [ ! -f "$DEBUG_DIR/$MARKER" ]; then
    local backup="$DEBUG_DIR.bak-$(date +%Y%m%d-%H%M%S)"
    mv "$DEBUG_DIR" "$backup"
    echo "Moved the existing debug SDK to $backup"
  fi
  mkdir -p "$DEBUG_DIR"
  # A copy, not a symlink: ego lite reads the guide from the directory that
  # holds index.js, and the build replaces dist/ while it runs.
  rsync -a --delete --exclude "$MARKER" "$pkg/dist/out/" "$DEBUG_DIR/"
  local branch commit
  branch=$(git -C "$repo" branch --show-current)
  commit=$(git -C "$repo" rev-parse --short HEAD)
  local dirty=""
  [ -z "$(git -C "$repo" status --porcelain -- package/ego-browser skills/ego-browser)" ] || dirty=" +uncommitted changes"
  printf 'repo=%s\nbranch=%s\ncommit=%s%s\ninstalled=%s\n' \
    "$repo" "$branch" "$commit" "$dirty" "$(date '+%Y-%m-%d %H:%M:%S')" > "$DEBUG_DIR/$MARKER"
  echo "Installed SDK and usage guide from $branch@$commit$dirty"

  # The app's entry Skill lives inside the signed app bundle, so the agents'
  # links are pointed at a copy instead of writing into the bundle.
  mkdir -p "$DEV_ENTRY"
  rsync -a --delete "$pkg/dist/out/agent-skills/ego-browser/" "$DEV_ENTRY/"
  for link in "${AGENT_LINKS[@]}"; do
    if [ -e "$link" ] && [ ! -L "$link" ]; then
      echo "  skip $link: a real directory, not a link"
      continue
    fi
    mkdir -p "$(dirname "$link")"
    ln -sfn "$DEV_ENTRY" "$link"
  done
  echo "Pointed the agents' entry Skill at $DEV_ENTRY"

  echo "ego-browser skill now prints:"
  guide_head
  echo "Start a new agent conversation to use it."
}

status() {
  echo "Debug SDK: $DEBUG_DIR"
  if [ -f "$DEBUG_DIR/$MARKER" ]; then
    sed 's/^/  /' "$DEBUG_DIR/$MARKER"
  elif [ -e "$DEBUG_DIR/index.js" ]; then
    echo "  present, not installed by this script"
  else
    echo "  none: ego lite uses its bundled SDK"
  fi
  echo "Entry Skill links:"
  for link in "${AGENT_LINKS[@]}"; do
    if [ -L "$link" ]; then echo "  $link -> $(readlink "$link")"
    elif [ -e "$link" ]; then echo "  $link (directory)"
    else echo "  $link (missing)"; fi
  done
  echo "ego-browser skill prints:"
  guide_head
}

restore() {
  if [ -f "$DEBUG_DIR/$MARKER" ]; then
    rm -rf "$DEBUG_DIR"
    echo "Removed the debug SDK; ego lite uses its bundled SDK again"
  elif [ -e "$DEBUG_DIR" ]; then
    echo "Left $DEBUG_DIR alone: this script did not install it"
  fi
  for link in "${AGENT_LINKS[@]}"; do
    if [ -L "$link" ] && [ "$(readlink "$link")" = "$DEV_ENTRY" ]; then
      ln -sfn "$APP_ENTRY" "$link"
      echo "Pointed $link back at $APP_ENTRY"
    fi
  done
  echo "ego-browser skill now prints:"
  guide_head
}

case "${1:-}" in
  install) shift; install "$@" ;;
  status) status ;;
  restore) restore ;;
  -h|--help|help) usage ;;
  *) usage 1 >&2 ;;
esac
