#!/bin/zsh
# Starts Ollama (tuned for several models on 16 GB) and the Construct server.
cd "$(dirname "$0")"
PY=.venv/bin/python
mkdir -p data

# Ollama settings from config.json
eval "$($PY -c 'import json;[print(f"export {k}={v}") for k,v in json.load(open("config.json"))["ollama_env"].items()]')"

if ! curl -sf http://127.0.0.1:11434/api/version >/dev/null; then
  if pgrep -xq "Ollama"; then
    echo "!! The Ollama menu-bar app is running but not answering; quit it and rerun." >&2
  fi
  echo "==> Starting Ollama"
  nohup ollama serve > data/ollama.log 2>&1 &
  for i in {1..30}; do curl -sf http://127.0.0.1:11434/api/version >/dev/null && break; sleep 0.5; done
fi
curl -sf http://127.0.0.1:11434/api/version >/dev/null || { echo "Ollama failed to start; see data/ollama.log" >&2; exit 1; }
[ "$1" = "--ollama-only" ] && exit 0

PORT=$($PY -c 'import json;print(json.load(open("config.json"))["port"])')
HOST=$($PY -c 'import json;print(json.load(open("config.json"))["host"])')
echo "==> Construct on http://$HOST:$PORT  (OpenAI API: http://$HOST:$PORT/v1)"
exec $PY -m uvicorn construct.server:app --host "$HOST" --port "$PORT"
