#!/bin/zsh
# Starts Ollama and Construct automatically when you log in to this Mac, and restarts
# them if they stop. Uses two launchd services in ~/Library/LaunchAgents.
#   ./autostart.sh          turn it on (also re-run after changing ollama_env or host/port)
#   ./autostart.sh off      turn it off (Construct stops until you run ./start.sh)
#   ./autostart.sh status   show whether both are running
set -e
cd "$(dirname "$0")"
DIR=$(pwd -P)    # the real folder, not the shortcut in Documents (macOS blocks services there)
PY=$DIR/.venv/bin/python
AGENTS=~/Library/LaunchAgents
UID_=$(id -u)
OLLAMA_LABEL=local.construct.ollama
SERVER_LABEL=local.construct.server

stop_all() {
  for l in $SERVER_LABEL $OLLAMA_LABEL; do
    launchctl bootout gui/$UID_/$l 2>/dev/null || true
    rm -f $AGENTS/$l.plist
  done
}

case "${1:-on}" in
  off)
    stop_all
    echo "Autostart is off. Start Construct by hand with ./start.sh"
    exit 0 ;;
  status)
    for l in $OLLAMA_LABEL $SERVER_LABEL; do
      launchctl print gui/$UID_/$l 2>/dev/null | grep -E "^\s*(state|pid|last exit code)" | sed "s/^/$l: /" || echo "$l: not installed"
    done
    exit 0 ;;
  on) ;;
  *) echo "usage: $0 [on|off|status]"; exit 1 ;;
esac

OLLAMA=$(command -v ollama || echo /opt/homebrew/bin/ollama)
[ -x "$OLLAMA" ] || { echo "Ollama not found; install it first (brew install ollama)" >&2; exit 1; }
LOGS=~/Library/Logs/Construct      # launchd can't write logs inside ~/Documents
mkdir -p data $AGENTS $LOGS

# Hand over from any older services or copies started by hand.
stop_all
pkill -f "uvicorn construct.server:app" 2>/dev/null || true
pkill -x ollama 2>/dev/null || true
sleep 1

# Build both services from config.json (Ollama tuning, host and port).
$PY - "$DIR" "$OLLAMA" "$AGENTS" "$LOGS" <<'PYEOF'
import json, plistlib, sys
d, ollama, agents, logs = sys.argv[1:]
cfg = json.load(open(f"{d}/config.json"))
env = {k: str(v) for k, v in cfg.get("ollama_env", {}).items()}
env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
common = {"RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 10, "ProcessType": "Interactive"}
plistlib.dump({**common, "Label": "local.construct.ollama", "ProgramArguments": [ollama, "serve"],
               "EnvironmentVariables": env,
               "StandardOutPath": f"{logs}/ollama.log", "StandardErrorPath": f"{logs}/ollama.log"},
              open(f"{agents}/local.construct.ollama.plist", "wb"))
plistlib.dump({**common, "Label": "local.construct.server", "WorkingDirectory": d,
               "ProgramArguments": [f"{d}/.venv/bin/python", "-m", "uvicorn", "construct.server:app",
                                    "--host", cfg["host"], "--port", str(cfg["port"])],
               "EnvironmentVariables": {"PATH": env["PATH"]},
               "StandardOutPath": f"{logs}/server.log", "StandardErrorPath": f"{logs}/server.log"},
              open(f"{agents}/local.construct.server.plist", "wb"))
PYEOF

launchctl bootstrap gui/$UID_ $AGENTS/$OLLAMA_LABEL.plist
launchctl bootstrap gui/$UID_ $AGENTS/$SERVER_LABEL.plist
PORT=$($PY -c 'import json;print(json.load(open("config.json"))["port"])')
for i in {1..40}; do curl -sf -o /dev/null http://127.0.0.1:$PORT/api/status && break; sleep 0.5; done
if curl -sf -o /dev/null http://127.0.0.1:$PORT/api/status; then
  echo "Autostart is on: Ollama and Construct start when you log in and restart if they stop."
else
  echo "Construct didn't come up; see $LOGS/server.log" >&2; exit 1
fi
