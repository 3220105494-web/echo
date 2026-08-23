import json
import os
import re
from datetime import datetime
from pathlib import Path

import numpy as np
import soundfile as sf


ROOT = Path(__file__).resolve().parents[1]
ROLE_DIR = ROOT / ".claude" / "skills" / "echo" / "echoes" / "guabao"
TRANSCRIPT_CACHE = ROLE_DIR / "knowledge" / "voice" / "corpus-transcripts-v1.json"
SOURCE_DIR = Path(os.environ.get("GUABAO_VOICE_SOURCE", ROOT / "private" / "guabao" / "voices"))
OUTPUT_DIR = ROLE_DIR / "data" / "voice_model" / "backchannels" / "candidates-v1"


def extract_clip(audio, sample_rate, start_s, end_s):
    pad_before = 0.09
    pad_after = 0.12
    start = max(0, int((start_s - pad_before) * sample_rate))
    end = min(len(audio), int((end_s + pad_after) * sample_rate))
    clip = np.asarray(audio[start:end], dtype=np.float32)
    if clip.size < int(sample_rate * 0.12):
        return None
    clip -= float(np.mean(clip))
    peak = float(np.max(np.abs(clip)))
    if peak > 1e-5:
        clip *= min(1.0, 0.24 / peak)
    fade = min(int(sample_rate * 0.025), max(1, clip.size // 8))
    clip[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)
    clip[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
    return clip


def main():
    import whisper

    payload = json.loads(TRANSCRIPT_CACHE.read_text(encoding="utf-8-sig"))
    source_files = [
        item["file"]
        for item in payload.get("items") or []
        if item.get("accepted") and re.search(r"嗯|恩", str(item.get("text") or ""))
    ]
    if not source_files:
        raise SystemExit("No source clips containing 嗯/恩 were found")

    model_name = os.environ.get("ECHO_ASR_MODEL", "base")
    model = whisper.load_model(model_name)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    records = []
    preview_parts = []
    preview_rate = None
    for source_name in source_files:
        source_path = SOURCE_DIR / source_name
        result = model.transcribe(
            str(source_path),
            language="zh",
            task="transcribe",
            fp16=False,
            condition_on_previous_text=False,
            temperature=0.0,
            word_timestamps=True,
            initial_prompt="普通话日常聊天，只转写真正说出的中文语气词，保留嗯、嗯嗯。",
        )
        audio, sample_rate = sf.read(source_path, always_2d=False)
        if np.ndim(audio) > 1:
            audio = np.mean(audio, axis=1)
        audio = np.asarray(audio, dtype=np.float32)
        preview_rate = int(sample_rate)
        for segment in result.get("segments") or []:
            for word in segment.get("words") or []:
                token = re.sub(r"[\s，。！？,.!?]+", "", str(word.get("word") or ""))
                if not re.fullmatch(r"嗯+|恩+", token):
                    continue
                start_s = float(word.get("start") or 0.0)
                end_s = float(word.get("end") or start_s)
                if end_s - start_s < 0.06 or end_s - start_s > 1.2:
                    continue
                clip = extract_clip(audio, int(sample_rate), start_s, end_s)
                if clip is None:
                    continue
                index = len(records) + 1
                output_name = f"backchannel_{index:02d}_{token}.wav"
                output_path = OUTPUT_DIR / output_name
                sf.write(output_path, clip, int(sample_rate), subtype="PCM_16")
                records.append({
                    "file": output_name,
                    "token": token,
                    "source_file": source_name,
                    "source_start_s": round(start_s, 3),
                    "source_end_s": round(end_s, 3),
                    "duration_s": round(len(clip) / sample_rate, 3),
                    "approval": "pending_manual_listening",
                })
                preview_parts.extend([clip, np.zeros(int(sample_rate * 0.65), dtype=np.float32)])

    if preview_parts and preview_rate:
        sf.write(OUTPUT_DIR / "backchannels-preview.wav", np.concatenate(preview_parts), preview_rate, subtype="PCM_16")
    manifest = {
        "version": 1,
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source_policy": "word-timestamp extraction from Guabao's original voice corpus",
        "runtime_enabled": False,
        "approval_rule": "copy only manually accepted clips into backchannels/approved",
        "candidates": records,
    }
    (OUTPUT_DIR / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "ok": True,
        "source_files": len(source_files),
        "candidates": len(records),
        "output": str(OUTPUT_DIR),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
