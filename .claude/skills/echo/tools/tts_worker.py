import json
import hashlib
import math
import os
import sys
import traceback
from contextlib import redirect_stdout

import numpy as np
import librosa
from scipy.signal import resample_poly


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VOICE_PROMPT_CACHE = {}
PROSODY_FINGERPRINT_CACHE = {}


def write_event(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_meta(slug):
    meta_path = os.path.join(BASE_DIR, "..", "echoes", slug, "data", "voice_model", "meta.json")
    if os.path.exists(meta_path):
        with open(meta_path, "r", encoding="utf-8-sig") as f:
            return json.load(f)
    return {}


def load_prosody_fingerprint(slug):
    path = os.path.abspath(os.path.join(
        BASE_DIR, "..", "echoes", slug, "knowledge", "style", "voice-prosody-fingerprint.json"
    ))
    if not os.path.exists(path):
        return {}
    mtime = os.path.getmtime(path)
    cached = PROSODY_FINGERPRINT_CACHE.get(slug)
    if cached and cached.get("mtime") == mtime:
        return cached.get("value") or {}
    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            value = json.load(handle)
        PROSODY_FINGERPRINT_CACHE[slug] = {"mtime": mtime, "value": value}
        return value
    except Exception:
        return {}


def fingerprint_stat(fingerprint, key, percentile="p50", fallback=0.0):
    trusted = ((fingerprint.get("trusted_synthesis_targets") or {}).get("distributions") or {})
    global_distributions = fingerprint.get("distributions") or {}
    distribution = trusted.get(key) or global_distributions.get(key) or {}
    try:
        value = float(distribution.get(percentile, fallback))
        return value if math.isfinite(value) else float(fallback)
    except Exception:
        return float(fallback)


def deterministic_variation(key, low=0.97, high=1.03):
    digest = hashlib.sha1(str(key or "guabao").encode("utf-8")).digest()
    unit = int.from_bytes(digest[:2], "big") / 65535.0
    return float(low + (high - low) * unit)


def _text_units(text):
    value = str(text or "")
    cjk = sum(1 for char in value if "\u4e00" <= char <= "\u9fff")
    ascii_words = len([word for word in value.split() if word.isascii()])
    return cjk + ascii_words


def _text_length_bucket(text):
    units = _text_units(text)
    if units <= 8:
        return "reaction"
    if units <= 24:
        return "short"
    if units <= 55:
        return "medium"
    return "long"


def _is_short_reaction(text):
    """短反应更适合保留情绪参考；长句优先保证声学干净。"""
    value = str(text or "").strip()
    if not value:
        return False
    if len(value) <= 6:
        return True
    return bool(__import__("re").fullmatch(r"(?:嘿嘿|哈哈|呵呵|嗯嗯|哦哦|哼+|啊+|呜+|唉|诶|欸)[！!。.!！~～]*", value))


def split_breath_groups(text, min_units=8, max_units=20):
    """Split long speech on semantic boundaries without changing its words."""
    value = str(text or "")
    if _text_units(value) < 26:
        return [value]
    boundaries = set("，。！？；、,.!?;")
    groups, current, units = [], [], 0
    for char in value:
        current.append(char)
        if char not in boundaries and not char.isspace():
            units += 1
        if (char in boundaries and units >= min_units) or units >= max_units:
            groups.append("".join(current))
            current, units = [], 0
    if current:
        tail = "".join(current)
        if groups and _text_units(tail) <= 2:
            groups[-1] += tail
        else:
            groups.append(tail)
    return groups or [value]


def breath_bridge(slug, sample_rate, index, mood, prosody=None):
    """Load a reviewed real breath when available; otherwise keep a subtle pause."""
    import soundfile as sf
    breath_dir = os.path.join(BASE_DIR, "..", "echoes", slug, "data", "voice_model", "breaths", "approved")
    if os.path.isdir(breath_dir):
        candidates = sorted(
            os.path.join(breath_dir, name)
            for name in os.listdir(breath_dir)
            if name.lower().endswith(".wav")
        )
        if candidates:
            audio, source_rate = sf.read(candidates[index % len(candidates)], dtype="float32", always_2d=False)
            audio = np.asarray(audio, dtype=np.float32)
            if audio.ndim > 1:
                audio = np.mean(audio, axis=1)
            if int(source_rate) != int(sample_rate):
                audio = resample_poly(audio, sample_rate, source_rate).astype(np.float32)
            peak = float(np.max(np.abs(audio))) if audio.size else 0.0
            if peak > 1e-5:
                target_peak = float((prosody or {}).get("breath_peak", 0.035))
                audio = audio * min(1.0, target_peak / peak)
                return audio
    fallback_duration = {
        "tired": 0.24, "sad": 0.24, "worried": 0.22,
        "happy": 0.14, "excited": 0.12, "angry": 0.13,
    }.get(mood, 0.18)
    duration = float((prosody or {}).get("breath_duration_s", fallback_duration))
    duration = float(np.clip(duration, 0.10, 0.32))
    return np.zeros(max(1, int(sample_rate * duration)), dtype=np.float32)


PROSODY_PROFILE = {
    # arousal 控制速度和起伏，valence 控制明暗，warmth 影响柔和程度。
    "calm": (0.05, 0.00, 0.00),
    "relaxed": (-0.10, 0.25, 0.25),
    "happy": (0.45, 0.55, 0.35),
    "excited": (0.90, 0.65, 0.20),
    "playful": (0.42, 0.45, 0.55),
    "coquettish": (0.25, 0.55, 0.75),
    "shy": (-0.05, 0.25, 0.80),
    "tender": (-0.05, 0.32, 0.88),
    "moved": (0.12, 0.34, 0.72),
    "sad": (-0.45, -0.55, 0.45),
    "worried": (0.20, -0.25, 0.35),
    "tired": (-0.35, -0.08, 0.38),
    "annoyed": (0.32, -0.28, 0.18),
    "angry": (0.80, -0.45, 0.05),
    "embarrassed": (0.05, 0.12, 0.72),
    "surprised": (0.72, 0.30, 0.22),
    "relieved": (-0.05, 0.30, 0.62),
    "confused": (0.25, -0.05, 0.25),
    "gentle": (0.00, 0.25, 0.65),
}


def derive_prosody(mood, intensity=0.5, warmth=0.6, slug="guabao", variant_key=None, text=None):
    """把离散心情平滑映射到可解释的韵律控制量。"""
    arousal, valence, intimacy = PROSODY_PROFILE.get(str(mood), PROSODY_PROFILE["gentle"])
    level = float(np.clip(float(intensity), 0.1, 1.0))
    close = float(np.clip(float(warmth), 0.1, 1.0))
    fingerprint = load_prosody_fingerprint(slug)
    runtime_targets = fingerprint.get("runtime_targets") or {}
    neutral_rate = float(runtime_targets.get("neutral_syllables_per_second") or fingerprint_stat(
        fingerprint, "estimated_syllables_per_second", "p50", 3.77
    ))
    rate_low, rate_high = runtime_targets.get("natural_rate_band") or [
        fingerprint_stat(fingerprint, "estimated_syllables_per_second", "p25", 3.40),
        fingerprint_stat(fingerprint, "estimated_syllables_per_second", "p75", 4.05),
    ]
    mood_rate = neutral_rate * (1.0 + 0.085 * arousal * level - 0.02 * (1.0 - close))
    mood_aliases = {
        "calm": "neutral", "neutral": "neutral", "relaxed": "neutral",
        "excited": "surprised", "playful": "happy", "shy": "coquettish",
        "tender": "gentle", "moved": "gentle", "tired": "sad",
        "annoyed": "angry", "embarrassed": "coquettish", "relieved": "gentle",
        "confused": "worried",
    }
    measured_mood_key = mood_aliases.get(str(mood), str(mood))
    semantic_emotion = ((runtime_targets.get("emotion_profiles") or {}).get(measured_mood_key) or {})
    semantic_evidence_files = int(semantic_emotion.get("files") or 0)
    semantic_evidence_source = "trusted_semantic_emotion" if semantic_evidence_files >= 3 else None
    if semantic_evidence_files < 3:
        broad_profile = (((fingerprint.get("semantic_voice_profile") or {}).get("emotion_profiles") or {}).get(measured_mood_key) or {})
        broad_files = int(broad_profile.get("files") or 0)
        broad_distributions = broad_profile.get("distributions") or {}
        if broad_files >= 3:
            semantic_emotion = {
                "files": broad_files,
                "rate": ((broad_distributions.get("transcribed_units_per_second") or {}).get("p50")),
                "pause_s": ((broad_distributions.get("pause_median_s") or {}).get("p50")),
                "pitch_range_semitones": ((broad_distributions.get("f0_range_semitones") or {}).get("p50")),
                "ending_pitch_delta_semitones": ((broad_distributions.get("ending_pitch_delta_semitones") or {}).get("p50")),
                "dynamic_range_db": ((broad_distributions.get("rms_dynamic_range_db") or {}).get("p50")),
                "breath_duration_s": ((broad_distributions.get("breath_duration_median_s") or {}).get("p50")),
                "breaths_per_minute": ((broad_distributions.get("breath_event_rate_per_min") or {}).get("p50")),
            }
            semantic_evidence_files = broad_files
            semantic_evidence_source = "semantic_emotion"
    emotion_profile = ((fingerprint.get("emotion_reference_profiles") or {}).get(str(mood)) or {})
    emotion_targets = emotion_profile.get("targets") or {}
    measured_mood_rate = semantic_emotion.get("rate") if semantic_evidence_files >= 3 else None
    if measured_mood_rate:
        mood_rate = 0.68 * float(measured_mood_rate) + 0.32 * mood_rate
    length_bucket = _text_length_bucket(text)
    length_profile = ((runtime_targets.get("text_length_profiles") or {}).get(length_bucket) or {})
    length_evidence_files = int(length_profile.get("files") or 0)
    if length_evidence_files >= 4 and length_profile.get("rate"):
        mood_rate = 0.72 * mood_rate + 0.28 * float(length_profile["rate"])
    variation = deterministic_variation(f"{variant_key}|{mood}|rate", 0.975, 1.025)
    target_rate = float(np.clip(mood_rate * variation, max(2.9, float(rate_low) * 0.88), min(5.5, float(rate_high) * 1.08)))

    # 保守范围，避免 DSP 后处理破坏克隆音色。
    speed = float(np.clip(target_rate / max(neutral_rate, 0.1), 0.94, 1.07))
    pitch_semitones = float(np.clip((0.75 * arousal + 0.25 * valence) * level, -0.65, 0.85))
    corpus_pitch_range = float(runtime_targets.get("pitch_range_semitones") or fingerprint_stat(
        fingerprint, "f0_range_semitones", "p50", 13.7
    ))
    measured_pitch_range = semantic_emotion.get("pitch_range_semitones") if semantic_evidence_files >= 3 else None
    if not measured_pitch_range:
        measured_pitch_range = ((emotion_targets.get("f0_range_semitones") or {}).get("p50"))
    target_pitch_range = float(measured_pitch_range or corpus_pitch_range)
    target_pitch_range *= deterministic_variation(f"{variant_key}|{mood}|pitch", 0.97, 1.03)
    pitch_range = float(np.clip(target_pitch_range / max(corpus_pitch_range, 0.1), 0.90, 1.18))
    energy_db = float(np.clip(0.9 * arousal * level + 0.35 * valence * level - 0.25 * (1.0 - close), -1.2, 1.4))
    corpus_pause = float(runtime_targets.get("pause_median_s") or fingerprint_stat(fingerprint, "pause_median_s", "p50", 0.21))
    measured_pause = semantic_emotion.get("pause_s") if semantic_evidence_files >= 3 else None
    if not measured_pause:
        measured_pause = ((emotion_targets.get("pause_median_s") or {}).get("p50"))
    if length_evidence_files >= 4 and length_profile.get("pause_s"):
        measured_pause = 0.72 * float(measured_pause or corpus_pause) + 0.28 * float(length_profile["pause_s"])
    target_pause = float(measured_pause or corpus_pause)
    target_pause *= 1.0 + 0.14 * max(-arousal, 0.0) * level + 0.06 * close
    target_pause *= deterministic_variation(f"{variant_key}|{mood}|pause", 0.92, 1.08)
    pause_scale = float(np.clip(target_pause / max(corpus_pause, 0.08), 0.88, 1.28))
    measured_breath_duration = semantic_emotion.get("breath_duration_s") if semantic_evidence_files >= 3 else None
    breath_duration = float(measured_breath_duration or runtime_targets.get("breath_duration_s") or fingerprint_stat(
        fingerprint, "breath_duration_median_s", "p50", 0.18
    ) or 0.18)
    breath_duration *= pause_scale
    breath_relative_db = float(runtime_targets.get("breath_relative_level_db") or -18.0)
    breath_peak = float(np.clip(0.027 * math.pow(10.0, (breath_relative_db + 18.0) / 20.0), 0.014, 0.036))
    breaths_per_minute = float(
        semantic_emotion.get("breaths_per_minute")
        or length_profile.get("breaths_per_minute")
        or 12.0
    )
    breath_group_units = float(length_profile.get("units_per_breath_group") or (
        target_rate * 60.0 / max(breaths_per_minute, 1.0)
    ))
    target_ending_delta = float(semantic_emotion.get("ending_pitch_delta_semitones") or -2.0)
    target_dynamic_range = float(
        semantic_emotion.get("dynamic_range_db")
        or runtime_targets.get("dynamic_range_db")
        or 28.0
    )
    return {
        "mood": str(mood),
        "intensity": round(level, 3),
        "warmth": round(close, 3),
        "arousal": round(float(arousal), 3),
        "valence": round(float(valence), 3),
        "intimacy": round(float(intimacy), 3),
        "speed_factor": round(speed, 4),
        "target_syllables_per_second": round(target_rate, 4),
        "natural_rate_band": [round(float(rate_low), 4), round(float(rate_high), 4)],
        "rate_source": semantic_evidence_source or "corpus_with_emotion_prior",
        "emotion_evidence_files": semantic_evidence_files,
        "text_length_bucket": length_bucket,
        "text_length_evidence_files": length_evidence_files,
        "pitch_semitones": round(pitch_semitones, 3),
        "pitch_range": round(pitch_range, 3),
        "target_pitch_range_semitones": round(target_pitch_range, 3),
        "target_ending_pitch_delta_semitones": round(target_ending_delta, 3),
        "energy_db": round(energy_db, 3),
        "target_dynamic_range_db": round(target_dynamic_range, 3),
        "pause_scale": round(pause_scale, 3),
        "target_pause_s": round(target_pause, 3),
        "breath_duration_s": round(float(np.clip(breath_duration, 0.10, 0.32)), 3),
        "breath_peak": round(breath_peak, 4),
        "breaths_per_minute": round(breaths_per_minute, 3),
        "breath_group_units": int(np.clip(round(breath_group_units), 12, 26)),
        "fingerprint_version": fingerprint.get("version"),
        "fingerprint_source": "trusted_synthesis_targets" if fingerprint.get("trusted_synthesis_targets") else "fallback",
    }


def select_reference(slug, meta, mood, text=None):
    voice_dir = os.path.join(BASE_DIR, "..", "echoes", slug, "data", "voice_model")
    samples_dir = os.path.join(voice_dir, "samples")
    emotion_refs = meta.get("emotion_references") or {}
    mood_fallbacks = {
        "gentle": ["gentle", "calm"],
        "calm": ["calm", "gentle"],
        "relaxed": ["relaxed", "calm", "gentle"],
        "happy": ["happy", "excited", "gentle"],
        "excited": ["excited", "happy", "gentle"],
        "playful": ["playful", "happy", "coquettish", "gentle"],
        "coquettish": ["coquettish", "shy", "gentle"],
        "shy": ["shy", "coquettish", "gentle"],
        "tender": ["tender", "gentle", "calm"],
        "moved": ["moved", "tender", "gentle"],
        "worried": ["worried", "sad", "gentle"],
        "sad": ["sad", "worried", "gentle"],
        "tired": ["tired", "relaxed", "calm", "gentle"],
        "annoyed": ["annoyed", "angry", "calm", "gentle"],
        "angry": ["angry", "gentle"],
        "embarrassed": ["shy", "coquettish", "gentle"],
        "surprised": ["excited", "happy", "gentle"],
        "relieved": ["relieved", "relaxed", "gentle"],
    }
    # 瓜包的长句先使用干净、中性的参考，避免把情绪素材里的房间尾音
    # 和夸张韵律带入新句。短反应仍按情绪路由，保留“嘿嘿”这类自然声线。
    long_form = slug == "guabao" and _text_units(text) >= 8 and not _is_short_reaction(text)
    if long_form:
        neutral = (meta.get("long_form_reference") or meta.get("default_reference") or "sample_5.wav")
        candidate = os.path.join(samples_dir, neutral)
        if os.path.exists(candidate):
            score = next((s for s in (meta.get("scores") or []) if s.get("file") == neutral), {})
            return candidate, score.get("ref_text") or meta.get("ref_text") or None

    for key in mood_fallbacks.get(mood, [mood, "gentle"]):
        item = emotion_refs.get(key)
        if not item:
            continue
        filename = item.get("file") if isinstance(item, dict) else str(item)
        candidate = os.path.join(samples_dir, filename)
        if os.path.exists(candidate):
            ref_text = item.get("ref_text", "") if isinstance(item, dict) else ""
            return candidate, ref_text
    default_name = meta.get("default_reference")
    if default_name:
        candidate = os.path.join(samples_dir, default_name)
        if os.path.exists(candidate):
            score = next((s for s in (meta.get("scores") or []) if s.get("file") == default_name), {})
            return candidate, score.get("ref_text") or meta.get("ref_text") or None
    scores = meta.get("scores") or []
    if scores and os.path.exists(samples_dir):
        ranked = sorted(
            scores,
            key=lambda s: (s.get("grade") == "good", s.get("snr_db", 0), s.get("duration", 0)),
            reverse=True,
        )
        for item in ranked:
            candidate = os.path.join(samples_dir, item.get("file", ""))
            if os.path.exists(candidate):
                return candidate, item.get("ref_text") or None
    fallback = os.path.join(voice_dir, "reference.wav")
    return (fallback, meta.get("ref_text") or None) if os.path.exists(fallback) else (None, None)


def max_tokens_for_text(text):
    env_value = os.environ.get("ECHO_TTS_MAX_NEW_TOKENS")
    if env_value:
        try:
            return max(48, int(env_value))
        except ValueError:
            pass
    clean_len = len(str(text or "").strip())
    return min(360, max(72, clean_len * 8))


def cap_long_silences(audio, sample_rate, mood, slug=None):
    """保留真实短停顿与呼吸，只压缩明显过长的静音。"""
    waveform = np.asarray(audio, dtype=np.float32).reshape(-1)
    if waveform.size < sample_rate // 2:
        return waveform
    frame = max(256, int(sample_rate * 0.025))
    hop = max(128, int(sample_rate * 0.010))
    if waveform.size < frame:
        return waveform
    frames = np.lib.stride_tricks.sliding_window_view(waveform, frame)[::hop]
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-12)
    threshold = max(-50.0, float(np.percentile(db, 80)) - 28.0)
    active_frames = np.flatnonzero(db > threshold)
    if active_frames.size == 0:
        return waveform
    active_samples = active_frames * hop
    groups = []
    start = previous = int(active_samples[0])
    for current in active_samples[1:]:
        current = int(current)
        if current - previous > hop * 2:
            groups.append((start, min(waveform.size, previous + frame)))
            start = current
        previous = current
    groups.append((start, min(waveform.size, previous + frame)))
    pad = int(sample_rate * 0.08)
    groups = [(max(0, a - pad), min(waveform.size, b + pad)) for a, b in groups]
    merged = []
    for a, b in groups:
        if merged and a <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], b))
        else:
            merged.append((a, b))
    cap_seconds = {
        "angry": 0.18, "happy": 0.24, "excited": 0.22,
        "playful": 0.22, "coquettish": 0.28, "shy": 0.34, "tender": 0.38, "moved": 0.38,
        "worried": 0.42, "sad": 0.46, "calm": 0.32,
        "relaxed": 0.36, "tired": 0.46, "annoyed": 0.20,
        "embarrassed": 0.30, "surprised": 0.18, "relieved": 0.34, "gentle": 0.32,
    }
    if slug == "guabao":
        cap_seconds.update({
            "angry": 0.16, "happy": 0.18, "excited": 0.17,
            "playful": 0.18, "coquettish": 0.22, "shy": 0.25, "tender": 0.28, "moved": 0.27,
            "worried": 0.26, "sad": 0.30, "calm": 0.22,
            "relaxed": 0.24, "tired": 0.30, "annoyed": 0.16,
            "embarrassed": 0.24, "surprised": 0.16, "relieved": 0.24, "gentle": 0.22,
        })
    cap = int(sample_rate * cap_seconds.get(mood, 0.32))
    pieces = []
    for index, (a, b) in enumerate(merged):
        pieces.append(waveform[a:b])
        if index + 1 < len(merged):
            next_a = merged[index + 1][0]
            gap = waveform[b:next_a]
            pieces.append(gap[:min(gap.size, cap)])
    return np.concatenate(pieces) if pieces else waveform


def shape_guabao_prosody(audio, sample_rate, text, mood, prosody=None):
    """Match the 200-clip Guabao corpus: conversational rate, short pauses, loose endings."""
    waveform = np.asarray(audio, dtype=np.float32).reshape(-1)
    if waveform.size < sample_rate // 3:
        return waveform

    frame = max(256, int(sample_rate * 0.02))
    hop = max(128, int(sample_rate * 0.01))
    frames = np.lib.stride_tricks.sliding_window_view(waveform, frame)[::hop]
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-12)
    threshold = max(-52.0, float(np.percentile(db, 85)) - 32.0)
    active = np.flatnonzero(db > threshold)
    if active.size < 3:
        return waveform
    start = max(0, int(active[0] * hop) - int(sample_rate * 0.045))
    end = min(waveform.size, int(active[-1] * hop + frame) + int(sample_rate * 0.065))
    waveform = waveform[start:end]

    units = sum(1 for char in str(text or "") if "\u4e00" <= char <= "\u9fff")
    units += len([word for word in str(text or "").split() if word.isascii()])
    if units < 2:
        return waveform
    fingerprint = load_prosody_fingerprint("guabao")
    corpus_rate = float((prosody or {}).get("target_syllables_per_second") or (
        (fingerprint.get("runtime_targets") or {}).get("neutral_syllables_per_second")
    ) or 3.77)
    digest = hashlib.sha1(f"{text}|{mood}".encode("utf-8")).digest()[0]
    jitter = 0.96 + (digest / 255.0) * 0.08
    target_duration = max(0.72, units / (corpus_rate * jitter) + 0.18)
    current_duration = waveform.size / sample_rate
    pitch_semitones = float((prosody or {}).get("pitch_semitones", 0.0))
    # 轻微的 tape-style 联动：情绪越兴奋，速度和音高一起略升；低落时一起略降。
    # 这种幅度只做自然说话的微调，不追求明显的变声效果。
    emotion_factor = math.pow(2.0, pitch_semitones / 12.0)
    stretch_rate = float(np.clip((current_duration / target_duration) * emotion_factor, 0.96, 1.045))
    if abs(stretch_rate - 1.0) >= 0.025:
        # 使用极小幅度的高质量重采样，让情绪只改变一点点“说话快慢和音高”。
        # 大幅 phase-vocoder 变速仍保持关闭，避免长句出现朗读腔和拖尾。
        if os.environ.get("ECHO_GUABAO_PROSODY_DSP", "1").lower() in {"1", "true", "yes"}:
            ratio = int(round(stretch_rate * 1000))
            waveform = resample_poly(waveform, up=1000, down=max(1, ratio)).astype(np.float32)

    fade = min(int(sample_rate * 0.055), max(1, waveform.size // 12))
    if fade > 1:
        waveform[-fade:] *= np.linspace(1.0, 0.72, fade, dtype=np.float32)
    return np.asarray(waveform, dtype=np.float32)


def get_voice_prompt(model, slug, meta, mood, text):
    long_form = slug == "guabao" and _text_units(text) >= 8 and not _is_short_reaction(text)
    force_xvec = os.environ.get("ECHO_GUABAO_LONG_XVECTOR_ONLY", "0").lower() in {"1", "true", "yes"}
    mode = "xvec" if long_form and (force_xvec or meta.get("long_form_x_vector_only", False)) else "icl"
    cache_key = f"{slug}:{mood}:{mode}:{meta.get('trained_at', '')}"
    if cache_key in VOICE_PROMPT_CACHE:
        return VOICE_PROMPT_CACHE[cache_key]

    ref_audio, ref_text = select_reference(slug, meta, mood, text)
    if not ref_audio:
        return None

    prompt = model.create_voice_clone_prompt(
        ref_audio=ref_audio,
        ref_text=ref_text,
        x_vector_only_mode=(mode == "xvec" or not bool(ref_text)),
    )
    VOICE_PROMPT_CACHE[cache_key] = prompt
    return prompt


def main():
    try:
        with redirect_stdout(sys.stderr):
            from qwen_tts import Qwen3TTSModel
            import soundfile as sf
            import torch

            device = "cuda:0" if torch.cuda.is_available() else "cpu"
            dtype = torch.bfloat16 if device.startswith("cuda") else torch.float32
            model = Qwen3TTSModel.from_pretrained(
                "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
                device_map=device,
                dtype=dtype,
            )
        write_event({
            "type": "ready",
            "model": "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
            "device": device,
            "dtype": str(dtype),
        })
    except Exception as exc:
        write_event({"type": "fatal", "error": str(exc)})
        return

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            req_id = req.get("id")
            slug = req.get("slug") or "xiaoyu"
            text = req.get("text") or ""
            output_path = req.get("outputPath")
            if not text or not output_path:
                write_event({"type": "result", "id": req_id, "ok": False, "error": "missing text or outputPath"})
                continue

            meta = load_meta(slug)
            mood = str(req.get("mood") or "gentle")
            prosody = derive_prosody(
                mood,
                req.get("intensity", 0.5),
                req.get("warmth", 0.6),
                slug=slug,
                variant_key=req_id,
                text=text,
            )
            voice_prompt = get_voice_prompt(model, slug, meta, mood, text)
            if not voice_prompt:
                write_event({"type": "result", "id": req_id, "ok": False, "error": "missing reference audio"})
                continue

            mood_params = {
                "happy": (0.80, 0.88), "excited": (0.84, 0.90),
                "playful": (0.80, 0.88), "coquettish": (0.76, 0.84), "shy": (0.70, 0.80),
                "tender": (0.68, 0.78), "moved": (0.68, 0.78), "sad": (0.66, 0.76),
                "worried": (0.68, 0.78), "angry": (0.74, 0.82),
                "tired": (0.64, 0.74), "annoyed": (0.72, 0.80),
                "embarrassed": (0.70, 0.80), "surprised": (0.82, 0.90),
                "relieved": (0.68, 0.78), "calm": (0.70, 0.80), "relaxed": (0.68, 0.78),
                "gentle": (0.70, 0.80),
            }
            temperature, top_p = mood_params.get(mood, mood_params["gentle"])
            temperature = float(np.clip(temperature + prosody["arousal"] * 0.025 * prosody["intensity"], 0.62, 0.88))
            top_p = float(np.clip(top_p + prosody["arousal"] * 0.02 * prosody["intensity"], 0.74, 0.93))
            breath_group_units = int(prosody.get("breath_group_units") or 20)
            breath_groups = split_breath_groups(
                text,
                min_units=max(8, int(round(breath_group_units * 0.58))),
                max_units=breath_group_units,
            )
            waveforms = []
            sample_rate = None
            for group_index, group in enumerate(breath_groups):
                kwargs = {
                    "text": group,
                    "voice_clone_prompt": voice_prompt,
                    "non_streaming_mode": True,
                    "max_new_tokens": int(req.get("maxNewTokens") or max_tokens_for_text(group)),
                    "temperature": float(req.get("temperature") or temperature),
                    "top_p": float(req.get("topP") or top_p),
                    "do_sample": True,
                }
                with redirect_stdout(sys.stderr):
                    audio, sample_rate = model.generate_voice_clone(**kwargs)
                chunk = audio[0] if isinstance(audio, list) else audio
                waveforms.append(np.asarray(chunk, dtype=np.float32).reshape(-1))
                if group_index + 1 < len(breath_groups):
                    waveforms.append(breath_bridge(slug, sample_rate, group_index, mood, prosody))
            waveform = np.concatenate(waveforms) if waveforms else np.zeros(0, dtype=np.float32)
            waveform = cap_long_silences(waveform, sample_rate, mood, slug)
            if slug == "guabao":
                waveform = shape_guabao_prosody(waveform, sample_rate, text, mood, prosody)
            sf.write(output_path, waveform, sample_rate)
            write_event({
                "type": "result", "id": req_id, "ok": True, "outputPath": output_path,
                "mood": mood, "prosody": prosody, "breathGroups": breath_groups,
                "breathCount": max(0, len(breath_groups) - 1),
            })
        except Exception as exc:
            write_event({
                "type": "result",
                "id": req.get("id"),
                "ok": False,
                "error": str(exc),
                "trace": traceback.format_exc(limit=1),
            })


if __name__ == "__main__":
    main()
