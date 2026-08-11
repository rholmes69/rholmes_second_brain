#!/usr/bin/env bash
# Fired daily by cron. Runs the deterministic briefing generator directly --
# no LLM involved (see generate-daily-briefing.mjs for why: the Ollama
# fallback model proved unreliable at synthesizing a multi-file report,
# repeatedly fabricating generic placeholder content instead of reading real
# files, even while claiming success). This also means the briefing no
# longer depends on jarvis-web being up at all.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG=/home/rholmes/jarvis-briefing.log
NOTE="/home/rholmes/second-brain-vault/Second_Brain/Daily Briefing.md"
TODAY_HEADING="# $(date +%Y-%m-%d)"

{
  echo "=== $(date -Is) ==="
  node "$DIR/scripts/generate-daily-briefing.mjs"
  if [ -f "$NOTE" ] && grep -qF "$TODAY_HEADING" "$NOTE"; then
    echo "VERIFIED: today's section ($TODAY_HEADING) confirmed present in the vault."
  else
    echo "FAILURE: today's section not found after running the generator -- check the error output above."
  fi
  echo
} >> "$LOG" 2>&1
