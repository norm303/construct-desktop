#!/bin/zsh
# One-time setup: installs Ollama, the Python environment, and the models in config.json.
set -e
cd "$(dirname "$0")"

if ! command -v ollama >/dev/null; then
  echo "==> Installing Ollama (Homebrew)"
  brew install ollama
fi

echo "==> Python environment"
[ -d .venv ] || python3 -m venv .venv
.venv/bin/pip install -q --upgrade pip
.venv/bin/pip install -q -r requirements.txt

./start.sh --ollama-only

echo "==> Pulling models (about 51 GB the first time)"
for m in $(.venv/bin/python -c 'import json;c=json.load(open("config.json"));print(" ".join([v["name"] for v in c["models"].values()]+[c["embed_model"]]))'); do
  echo "--- $m"
  ollama pull "$m"
done
echo "==> Done. Run ./start.sh and open http://127.0.0.1:8800"
