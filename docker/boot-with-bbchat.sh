#!/usr/bin/env bash
set -euo pipefail

AGENT_ROOT="/agent-data"
WORKSPACE="${BBCHAT_WORKSPACE:-$AGENT_ROOT/workspace}"
mkdir -p "$WORKSPACE"

if [[ -f "$AGENT_ROOT/AGENTS.md" ]]; then
  cp "$AGENT_ROOT/AGENTS.md" "$WORKSPACE/AGENTS.md"
fi

if [[ -f "/opt/bbchat-sdk/skills/bbchat-etiquette/SKILL.md" ]]; then
  mkdir -p "${HOME}/.agents/skills/bbchat-etiquette"
  cp "/opt/bbchat-sdk/skills/bbchat-etiquette/SKILL.md" "${HOME}/.agents/skills/bbchat-etiquette/SKILL.md"
fi

export BBCHAT_WORKSPACE="$WORKSPACE"
cd "$WORKSPACE"
exec bbchat-sdk-agent
