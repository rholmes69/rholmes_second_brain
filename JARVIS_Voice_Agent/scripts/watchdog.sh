#!/usr/bin/env bash
# Every 5 min: confirm the web UI is up via a side-effect-free liveness check
# (GET /api/events -- pure SSE plumbing, never touches the shared JARVIS
# conversation agent). Deliberately does NOT use /api/converse-text: that
# route runs a real turn through JARVIS's single-flight shared history
# (agent-loop.ts), and a ping landing mid-conversation corrupts it for the
# real user (tool_use/tool_result blocks interleave -> Anthropic API 400s on
# every turn after that until the process restarts). Learned that the hard way.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AUTH_USER=$(grep '^WEB_AUTH_USER=' "$DIR/.env" | cut -d= -f2)
AUTH_PASS=$(grep '^WEB_AUTH_PASS=' "$DIR/.env" | cut -d= -f2)
LOG=/home/rholmes/jarvis-watchdog.log
CODE=$(curl -s -o /dev/null -m 3 -w '%{http_code}' -u "${AUTH_USER}:${AUTH_PASS}" http://127.0.0.1:8080/api/events)
if [ "$CODE" != "200" ]; then
  echo "$(date -Is) unresponsive (http_code=$CODE), restarting jarvis-web" >> "$LOG"
  sudo systemctl restart jarvis-web
fi
