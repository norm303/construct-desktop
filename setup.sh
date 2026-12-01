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
# The read-aloud voice (Kokoro, about 350 MB), kept in data/voice.
mkdir -p data/voice
for f in kokoro-v1.0.onnx:kokoro.onnx voices-v1.0.bin:voices.bin; do
  [ -f "data/voice/${f#*:}" ] || curl -fL -o "data/voice/${f#*:}" \
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/${f%%:*}"
done

./start.sh --ollama-only

echo "==> Pulling models (about 78 GB the first time)"
for m in $(.venv/bin/python -c 'import json;c=json.load(open("config.json"));print(" ".join([v["name"] for v in c["models"].values()]+[c["embed_model"]]))'); do
  echo "--- $m"
  ollama pull "$m"
done
echo "==> Done. Run ./start.sh and open http://127.0.0.1:8800"
