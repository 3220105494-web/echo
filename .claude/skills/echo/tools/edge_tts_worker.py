#!/usr/bin/env python3
"""Persistent edge-tts worker for low-latency short voice replies.

Protocol:
  stdin:  one JSON object per line
          {"id":"...", "text":"...", "voice":"...", "rate":"+2%", "pitch":"+10Hz", "outputPath":"..."}
  stdout: one JSON object per line
          {"type":"ready"}
          {"id":"...", "ok":true, "outputPath":"..."}
          {"id":"...", "ok":false, "error":"..."}
"""

import asyncio
import json
import sys
import traceback

import edge_tts


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


async def synthesize(req):
    text = str(req.get("text") or "").strip()
    voice = str(req.get("voice") or "zh-CN-XiaoxiaoNeural")
    rate = str(req.get("rate") or "+0%")
    pitch = str(req.get("pitch") or "+0Hz")
    output_path = str(req.get("outputPath") or "").strip()
    if not text:
        raise ValueError("empty tts text")
    if not output_path:
        raise ValueError("missing outputPath")
    try:
        communicate = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
        await communicate.save(output_path)
    except Exception:
        communicate = edge_tts.Communicate(text, voice)
        await communicate.save(output_path)
    return output_path


async def main():
    emit({"type": "ready"})
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            req_id = req.get("id")
            output_path = await synthesize(req)
            emit({"id": req_id, "ok": True, "outputPath": output_path})
        except Exception as exc:
            emit({
                "id": req.get("id") if isinstance(locals().get("req"), dict) else None,
                "ok": False,
                "error": str(exc),
                "trace": traceback.format_exc(limit=3),
            })


if __name__ == "__main__":
    asyncio.run(main())
