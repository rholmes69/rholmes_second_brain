"""
Persistent local Whisper transcription server for the JARVIS voice agent.

Loads the model once at startup (the expensive part), then reads one
audio file path per line from stdin and writes one JSON transcript per
line to stdout. Spawned and owned by the Electron main process (stt.ts)
for the lifetime of the app, mirroring how obsidian-mcp-server is spawned
as a persistent stdio subprocess rather than restarted per request.
"""

import json
import os
import sys

from faster_whisper import WhisperModel

MODEL = os.environ.get("WHISPER_MODEL", "large-v3")
DEVICE = os.environ.get("WHISPER_DEVICE", "auto")
COMPUTE = os.environ.get("WHISPER_COMPUTE", "auto")
LANGUAGE = os.environ.get("WHISPER_LANGUAGE") or None

model = WhisperModel(MODEL, device=DEVICE, compute_type=COMPUTE)
print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue

    try:
        request = json.loads(line)
        audio_path = request["audio_path"]
        segments, _info = model.transcribe(audio_path, language=LANGUAGE)
        transcript = "".join(segment.text for segment in segments).strip()
        print(json.dumps({"transcript": transcript}), flush=True)
    except Exception as error:  # noqa: BLE001 -- report back over stdio, don't crash the server
        print(json.dumps({"error": str(error)}), flush=True)
