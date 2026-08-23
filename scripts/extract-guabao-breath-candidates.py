import json
import math
import os
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf


ROOT = Path(__file__).resolve().parents[1]
SOURCE_DIR = Path(os.environ.get("GUABAO_VOICE_SOURCE", ROOT / "private" / "guabao" / "voices"))
ROLE_DIR = ROOT / ".claude" / "skills" / "echo" / "echoes" / "guabao"
FINGERPRINT = ROLE_DIR / "knowledge" / "style" / "voice-prosody-fingerprint.json"
OUTPUT_DIR = ROLE_DIR / "data" / "voice_model" / "breaths" / "candidates-v2"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def load_mono(path, target_rate=24000):
    audio, sample_rate = sf.read(path, dtype="float32", always_2d=False)
    audio = np.asarray(audio, dtype=np.float32)
    if audio.ndim > 1:
        audio = np.mean(audio, axis=1)
    if int(sample_rate) != int(target_rate):
        audio = librosa.resample(audio, orig_sr=int(sample_rate), target_sr=target_rate)
        sample_rate = target_rate
    return np.asarray(audio, dtype=np.float32), int(sample_rate)


def audit_gain(audio, target_peak=0.125):
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak <= 1e-7:
        return audio, 0.0
    gain = min(16.0, target_peak / peak)
    return audio * gain, 20.0 * math.log10(max(gain, 1e-8))


def main():
    data = json.loads(FINGERPRINT.read_text(encoding="utf-8-sig"))
    require(data.get("version") == 2, "prosody fingerprint v2 is required")
    trusted = data.get("trusted_synthesis_targets") or {}
    distributions = trusted.get("distributions") or {}
    snr_min = float((distributions.get("snr_proxy_db") or {}).get("p50", 20.0))
    reverb_max = float((distributions.get("reverb_tail_ratio_db") or {}).get("p50", 0.0))

    candidates = []
    for item in data.get("per_file") or []:
        if float(item.get("snr_proxy_db", 0.0)) < snr_min:
            continue
        if float(item.get("reverb_tail_ratio_db", 0.0)) > reverb_max:
            continue
        for breath in item.get("breath_candidates") or []:
            duration = float(breath.get("duration_s", 0.0))
            relative = float(breath.get("relative_level_db", -99.0))
            centroid = float(breath.get("spectral_centroid_hz", 0.0))
            if 0.11 <= duration <= 0.36 and -30.0 <= relative <= -11.0 and 850.0 <= centroid <= 3500.0:
                candidates.append({
                    "source": item["file"],
                    "leading_silence_s": float(item.get("leading_silence_s", 0.0)),
                    "source_snr_proxy_db": float(item.get("snr_proxy_db", 0.0)),
                    "source_reverb_tail_ratio_db": float(item.get("reverb_tail_ratio_db", 0.0)),
                    **breath,
                })

    candidates.sort(key=lambda item: (
        -float(item.get("score", 0.0)),
        -float(item.get("source_snr_proxy_db", 0.0)),
        float(item.get("source_reverb_tail_ratio_db", 0.0)),
    ))
    selected = []
    used_sources = set()
    for item in candidates:
        if item["source"] in used_sources:
            continue
        selected.append(item)
        used_sources.add(item["source"])
        if len(selected) >= 16:
            break

    require(selected, "no safe breath candidates found")
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest = []
    preview_parts = []
    preview_rate = 24000
    for index, item in enumerate(selected, 1):
        source_path = SOURCE_DIR / item["source"]
        audio, sample_rate = load_mono(source_path, preview_rate)
        raw_start = max(0.0, item["leading_silence_s"] + float(item["start_s"]) - 0.025)
        raw_end = min(len(audio) / sample_rate, item["leading_silence_s"] + float(item["end_s"]) + 0.025)
        clip = audio[int(raw_start * sample_rate):int(raw_end * sample_rate)].copy()
        fade = min(int(sample_rate * 0.02), max(1, clip.size // 6))
        if fade > 1:
            clip[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)
            clip[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
        audit_clip, preview_gain_db = audit_gain(clip)
        output_name = f"breath-{index:02d}.wav"
        sf.write(OUTPUT_DIR / output_name, audit_clip, sample_rate)
        preview_parts.extend([audit_clip, np.zeros(int(sample_rate * 0.55), dtype=np.float32)])
        manifest.append({
            "file": output_name,
            "source": item["source"],
            "source_start_s": round(raw_start, 4),
            "source_end_s": round(raw_end, 4),
            "detector_score": item["score"],
            "duration_s": item["duration_s"],
            "relative_level_db": item["relative_level_db"],
            "source_snr_proxy_db": item["source_snr_proxy_db"],
            "source_reverb_tail_ratio_db": item["source_reverb_tail_ratio_db"],
            "audit_preview_gain_db": round(preview_gain_db, 3),
            "status": "candidate_requires_listening_review",
        })

    if preview_parts:
        sf.write(OUTPUT_DIR / "breath-candidates-preview.wav", np.concatenate(preview_parts), preview_rate)
    (OUTPUT_DIR / "manifest.json").write_text(json.dumps({
        "version": 2,
        "policy": "Candidates are gain-raised for listening. The runtime may only load files copied into breaths/approved.",
        "count": len(manifest),
        "items": manifest,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "ok": True,
        "candidateCount": len(manifest),
        "outputDirectory": str(OUTPUT_DIR),
        "preview": str(OUTPUT_DIR / "breath-candidates-preview.wav"),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
