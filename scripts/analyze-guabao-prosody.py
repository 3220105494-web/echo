import json
import math
import os
import re
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf
from scipy.signal import find_peaks, medfilt


ROOT = Path(__file__).resolve().parents[1]
SOURCE_DIR = Path(os.environ.get("GUABAO_VOICE_SOURCE", ROOT / "private" / "guabao" / "voices"))
ROLE_DIR = ROOT / ".claude" / "skills" / "echo" / "echoes" / "guabao"
STYLE_DIR = ROLE_DIR / "knowledge" / "style"
OUT_JSON = STYLE_DIR / "voice-prosody-fingerprint.json"
OUT_REPORT = STYLE_DIR / "voice-prosody-report.md"
RUNTIME_FILE = ROLE_DIR / "data" / "voice_model" / "prosody-runtime.json"
META_FILE = ROLE_DIR / "data" / "voice_model" / "meta.json"
TRANSCRIPT_CACHE = ROLE_DIR / "knowledge" / "voice" / "corpus-transcripts-v1.json"
TARGET_SAMPLE_RATE = 16000


def finite(values):
    return [float(value) for value in values if value is not None and math.isfinite(float(value))]


def q(values, ratio):
    values = finite(values)
    return round(float(np.quantile(values, ratio)), 4) if values else 0.0


def summarize(items, key):
    values = [item.get(key) for item in items]
    return {
        "p10": q(values, 0.10),
        "p25": q(values, 0.25),
        "p50": q(values, 0.50),
        "p75": q(values, 0.75),
        "p90": q(values, 0.90),
    }


def runs(mask):
    padded = np.pad(np.asarray(mask, dtype=np.int8), (1, 1))
    changes = np.diff(padded)
    starts = np.where(changes == 1)[0]
    ends = np.where(changes == -1)[0]
    return list(zip(starts, ends))


def safe_db(value):
    return 20.0 * math.log10(max(float(value), 1e-8))


def robust_slope(values, valid_mask, hop_seconds):
    indices = np.flatnonzero(valid_mask)
    if indices.size < 8:
        return 0.0
    x = indices.astype(np.float64) * hop_seconds
    y = np.asarray(values, dtype=np.float64)[indices]
    lo, hi = np.quantile(y, [0.05, 0.95])
    keep = (y >= lo) & (y <= hi)
    if np.count_nonzero(keep) < 6:
        return 0.0
    return float(np.polyfit(x[keep], y[keep], 1)[0])


def local_stability(values, valid_mask):
    indices = np.flatnonzero(valid_mask)
    if indices.size < 8:
        return 0.0
    adjacent = indices[1:] == indices[:-1] + 1
    previous = np.asarray(values)[indices[:-1]][adjacent]
    current = np.asarray(values)[indices[1:]][adjacent]
    if previous.size < 5:
        return 0.0
    denominator = max(float(np.mean(np.abs(previous))), 1e-8)
    return float(np.mean(np.abs(current - previous)) / denominator)


def merge_active_runs(active_runs, max_gap_frames=12):
    if not active_runs:
        return []
    merged = [list(active_runs[0])]
    for start, end in active_runs[1:]:
        if start - merged[-1][1] <= max_gap_frames:
            merged[-1][1] = end
        else:
            merged.append([start, end])
    return [(start, end) for start, end in merged]


def frame_segment(audio, start_frame, end_frame, hop_length, frame_length):
    start = max(0, int(start_frame * hop_length))
    end = min(len(audio), int(end_frame * hop_length + frame_length))
    return audio[start:end]


def spectral_features(audio, sample_rate):
    if len(audio) < 512:
        return {"centroid": 0.0, "flatness": 0.0, "tilt": 0.0, "zcr": 0.0}
    spectrum = np.abs(np.fft.rfft(audio * np.hanning(len(audio)))) + 1e-9
    frequencies = np.fft.rfftfreq(len(audio), d=1.0 / sample_rate)
    centroid = float(np.sum(frequencies * spectrum) / np.sum(spectrum))
    power = spectrum * spectrum
    flatness = float(np.exp(np.mean(np.log(power + 1e-12))) / np.mean(power + 1e-12))
    low = float(np.mean(power[(frequencies >= 200) & (frequencies < 1000)]))
    high = float(np.mean(power[(frequencies >= 2000) & (frequencies < 5000)]))
    tilt = 10.0 * math.log10(max(low, 1e-12) / max(high, 1e-12)) / math.log2(3500 / 600)
    zcr = float(np.mean(np.abs(np.diff(np.signbit(audio)))))
    return {"centroid": centroid, "flatness": flatness, "tilt": tilt, "zcr": zcr}


def hnr_proxy(audio, sample_rate, f0_values, voiced_mask, hop_length, frame_length=640):
    scores = []
    voiced_indices = np.flatnonzero(voiced_mask)
    if voiced_indices.size > 80:
        voiced_indices = voiced_indices[np.linspace(0, voiced_indices.size - 1, 80, dtype=int)]
    for frame_index in voiced_indices:
        start = int(frame_index * hop_length)
        frame = audio[start:start + frame_length]
        if frame.size < frame_length:
            continue
        frame = frame - np.mean(frame)
        energy = float(np.dot(frame, frame))
        if energy < 1e-7:
            continue
        lag = int(round(sample_rate / max(float(f0_values[frame_index]), 1.0)))
        if lag < 2 or lag >= frame_length // 2:
            continue
        correlation = float(np.dot(frame[:-lag], frame[lag:]) / math.sqrt(
            max(float(np.dot(frame[:-lag], frame[:-lag]) * np.dot(frame[lag:], frame[lag:])), 1e-12)
        ))
        correlation = float(np.clip(correlation, 0.001, 0.999))
        scores.append(10.0 * math.log10(correlation / (1.0 - correlation)))
    return float(np.median(scores)) if scores else 0.0


def detect_breaths(audio, sample_rate, pause_runs, speech_level_db, hop_length, frame_length):
    candidates = []
    for start, end in pause_runs:
        duration = (end - start) * hop_length / sample_rate
        if duration < 0.09 or duration > 0.9:
            continue
        segment = frame_segment(audio, start, end, hop_length, frame_length)
        if segment.size < int(sample_rate * 0.07):
            continue
        level_db = safe_db(np.sqrt(np.mean(segment * segment) + 1e-12))
        relative_db = level_db - speech_level_db
        features = spectral_features(segment, sample_rate)
        score = 0.0
        score += float(np.clip((relative_db + 36.0) / 18.0, 0.0, 1.0)) * 0.25
        score += float(np.clip((features["centroid"] - 700.0) / 1800.0, 0.0, 1.0)) * 0.25
        score += float(np.clip((features["flatness"] - 0.03) / 0.22, 0.0, 1.0)) * 0.30
        score += float(np.clip((features["zcr"] - 0.015) / 0.11, 0.0, 1.0)) * 0.20
        if -38.0 <= relative_db <= -9.0 and score >= 0.46:
            candidates.append({
                "start_s": round(start * hop_length / sample_rate, 4),
                "end_s": round((end * hop_length + frame_length) / sample_rate, 4),
                "duration_s": round(duration, 4),
                "relative_level_db": round(relative_db, 4),
                "spectral_centroid_hz": round(features["centroid"], 4),
                "spectral_flatness": round(features["flatness"], 5),
                "score": round(score, 4),
            })
    return candidates


def analyze_file(path):
    raw_audio, source_rate = sf.read(path, always_2d=False)
    if raw_audio.ndim > 1:
        raw_audio = np.mean(raw_audio, axis=1)
    raw_audio = np.asarray(raw_audio, dtype=np.float32)
    if int(source_rate) != TARGET_SAMPLE_RATE:
        raw_audio = librosa.resample(raw_audio, orig_sr=int(source_rate), target_sr=TARGET_SAMPLE_RATE)
    sample_rate = TARGET_SAMPLE_RATE
    if len(raw_audio) < sample_rate // 3:
        raise ValueError("audio too short")

    raw_peak = float(np.max(np.abs(raw_audio))) or 1e-8
    raw_rms = float(np.sqrt(np.mean(raw_audio * raw_audio) + 1e-12))
    clipping_ratio = float(np.mean(np.abs(raw_audio) >= 0.995))
    dc_offset = float(np.mean(raw_audio))
    audio = raw_audio / raw_peak
    raw_duration = len(audio) / sample_rate
    trimmed, trim_index = librosa.effects.trim(audio, top_db=38)
    active_duration = len(trimmed) / sample_rate
    if active_duration < 0.25:
        raise ValueError("speech region too short")

    frame_length = 400
    hop_length = 160
    hop_seconds = hop_length / sample_rate
    rms = librosa.feature.rms(y=trimmed, frame_length=frame_length, hop_length=hop_length, center=True)[0]
    rms_db_relative = librosa.amplitude_to_db(np.maximum(rms, 1e-7), ref=np.max)
    active_mask = rms_db_relative > -32
    speech_level_db = safe_db(np.median(rms[active_mask]) * raw_peak) if np.any(active_mask) else safe_db(raw_rms)

    pause_runs_all = runs(~active_mask)
    pause_runs = []
    pause_durations = []
    for start, end in pause_runs_all:
        seconds = (end - start) * hop_seconds
        if seconds >= 0.12:
            pause_runs.append((start, end))
            pause_durations.append(seconds)

    active_runs = merge_active_runs(runs(active_mask), max_gap_frames=int(0.12 / hop_seconds))
    chunk_durations = [(end - start) * hop_seconds for start, end in active_runs if end > start]

    f0 = librosa.yin(trimmed, fmin=85, fmax=500, sr=sample_rate, frame_length=1024, hop_length=hop_length)
    frame_count = min(len(f0), len(active_mask), len(rms))
    f0 = f0[:frame_count]
    active_mask = active_mask[:frame_count]
    rms = rms[:frame_count]
    rms_db_relative = rms_db_relative[:frame_count]
    voiced = active_mask & np.isfinite(f0) & (f0 >= 85) & (f0 <= 500)
    voiced_f0 = f0[voiced]
    if len(voiced_f0) < 8:
        raise ValueError("insufficient voiced frames")
    f0_median = float(np.median(voiced_f0))
    semitone_full = np.zeros(frame_count, dtype=np.float64)
    semitone_full[voiced] = 12 * np.log2(voiced_f0 / f0_median)
    voiced_semitone = semitone_full[voiced]

    first_third = np.arange(frame_count) < max(1, frame_count // 3)
    last_third = np.arange(frame_count) >= frame_count - max(1, frame_count // 3)
    first = f0[voiced & first_third]
    last = f0[voiced & last_third]
    contour_delta = 0.0
    if len(first) >= 3 and len(last) >= 3:
        contour_delta = 12 * math.log2(float(np.median(last)) / float(np.median(first)))

    smooth_rms = np.convolve(rms, np.ones(5) / 5, mode="same")
    peak_distance = max(1, int(0.105 / hop_seconds))
    prominence = max(float(np.std(smooth_rms) * 0.18), 1e-5)
    syllable_peaks, _ = find_peaks(
        smooth_rms,
        distance=peak_distance,
        prominence=prominence,
        height=np.quantile(smooth_rms, 0.42),
    )
    syllable_intervals = np.diff(syllable_peaks) * hop_seconds
    estimated_syllables_per_second = len(syllable_peaks) / max(active_duration, 0.1)

    smooth_f0 = medfilt(np.where(voiced, f0, f0_median), kernel_size=5)
    f0_prominence = max(1.0, float(np.std(smooth_f0[voiced])) * 0.30)
    f0_peaks, _ = find_peaks(smooth_f0, distance=max(2, int(0.18 / hop_seconds)), prominence=f0_prominence)
    f0_peaks = [index for index in f0_peaks if voiced[index]]

    leading_silence = trim_index[0] / sample_rate
    trailing_silence = (len(audio) - trim_index[1]) / sample_rate
    final_frames = rms_db_relative[-max(2, int(0.18 / hop_seconds)):]
    final_release_db = float(np.median(final_frames) - np.median(rms_db_relative[active_mask])) if np.any(active_mask) else 0.0

    silence_parts = []
    if trim_index[0] >= int(sample_rate * 0.05):
        silence_parts.append(raw_audio[:trim_index[0]])
    if len(raw_audio) - trim_index[1] >= int(sample_rate * 0.05):
        silence_parts.append(raw_audio[trim_index[1]:])
    if silence_parts:
        silence_audio = np.concatenate(silence_parts)
        noise_rms = float(np.sqrt(np.mean(silence_audio * silence_audio) + 1e-12))
    else:
        frame_rms_absolute = rms * raw_peak
        noise_rms = float(np.quantile(frame_rms_absolute, 0.10))
    noise_floor_dbfs = safe_db(noise_rms)
    snr_proxy_db = speech_level_db - noise_floor_dbfs

    spectral = spectral_features(trimmed[::2], sample_rate // 2)
    hnr = hnr_proxy(trimmed, sample_rate, f0, voiced, hop_length)
    jitter = local_stability(1.0 / np.maximum(f0, 1.0), voiced)
    shimmer = local_stability(rms, voiced)

    tail_scores = []
    for start, end in active_runs:
        boundary = int(end * hop_length)
        early = trimmed[boundary:boundary + int(sample_rate * 0.08)]
        late = trimmed[boundary + int(sample_rate * 0.08):boundary + int(sample_rate * 0.28)]
        if early.size >= 64 and late.size >= 64:
            early_rms = float(np.sqrt(np.mean(early * early) + 1e-12))
            late_rms = float(np.sqrt(np.mean(late * late) + 1e-12))
            tail_scores.append(20.0 * math.log10(max(late_rms, 1e-8) / max(early_rms, 1e-8)))
    reverb_tail_ratio_db = float(np.median(tail_scores)) if tail_scores else -40.0

    breaths = detect_breaths(
        trimmed,
        sample_rate,
        pause_runs_all,
        safe_db(np.median(rms[active_mask])) if np.any(active_mask) else -20.0,
        hop_length,
        frame_length,
    )

    pause_cv = float(np.std(pause_durations) / max(np.mean(pause_durations), 1e-6)) if len(pause_durations) >= 2 else 0.0
    syllable_cv = float(np.std(syllable_intervals) / max(np.mean(syllable_intervals), 1e-6)) if syllable_intervals.size >= 3 else 0.0
    breath_durations = [item["duration_s"] for item in breaths]
    breath_levels = [item["relative_level_db"] for item in breaths]

    return {
        "file": path.name,
        "raw_duration_s": round(raw_duration, 4),
        "active_duration_s": round(active_duration, 4),
        "leading_silence_s": round(leading_silence, 4),
        "trailing_silence_s": round(trailing_silence, 4),
        "speech_chunk_count": len(chunk_durations),
        "speech_chunk_median_s": round(float(np.median(chunk_durations)), 4) if chunk_durations else 0.0,
        "pause_count_ge_120ms": len(pause_durations),
        "pause_rate_per_min": round(len(pause_durations) * 60.0 / max(active_duration, 0.1), 4),
        "pause_ratio": round(float(np.mean(~active_mask)), 4),
        "pause_median_s": round(float(np.median(pause_durations)), 4) if pause_durations else 0.0,
        "pause_p90_s": round(float(np.quantile(pause_durations, 0.9)), 4) if pause_durations else 0.0,
        "pause_cv": round(pause_cv, 4),
        "estimated_syllables_per_second": round(estimated_syllables_per_second, 4),
        "syllable_interval_median_s": round(float(np.median(syllable_intervals)), 4) if syllable_intervals.size else 0.0,
        "syllable_interval_cv": round(syllable_cv, 4),
        "f0_median_hz": round(f0_median, 4),
        "f0_p10_hz": round(float(np.quantile(voiced_f0, 0.1)), 4),
        "f0_p90_hz": round(float(np.quantile(voiced_f0, 0.9)), 4),
        "f0_range_semitones": round(float(np.quantile(voiced_semitone, 0.9) - np.quantile(voiced_semitone, 0.1)), 4),
        "f0_variation_semitones": round(float(np.std(voiced_semitone)), 4),
        "f0_slope_semitones_per_s": round(robust_slope(semitone_full, voiced, hop_seconds), 4),
        "f0_accent_rate_per_s": round(len(f0_peaks) / max(active_duration, 0.1), 4),
        "ending_pitch_delta_semitones": round(contour_delta, 4),
        "rms_dynamic_range_db": round(float(np.quantile(rms_db_relative, 0.9) - np.quantile(rms_db_relative, 0.1)), 4),
        "rms_slope_db_per_s": round(robust_slope(rms_db_relative, active_mask, hop_seconds), 4),
        "rms_accent_rate_per_s": round(len(syllable_peaks) / max(active_duration, 0.1), 4),
        "final_release_db": round(final_release_db, 4),
        "spectral_centroid_median_hz": round(spectral["centroid"], 4),
        "spectral_flatness": round(spectral["flatness"], 6),
        "spectral_tilt_db_per_octave": round(spectral["tilt"], 4),
        "hnr_proxy_db": round(hnr, 4),
        "jitter_local": round(jitter, 6),
        "shimmer_local": round(shimmer, 6),
        "speech_level_dbfs": round(speech_level_db, 4),
        "noise_floor_dbfs": round(noise_floor_dbfs, 4),
        "snr_proxy_db": round(snr_proxy_db, 4),
        "reverb_tail_ratio_db": round(reverb_tail_ratio_db, 4),
        "clipping_ratio": round(clipping_ratio, 8),
        "dc_offset": round(dc_offset, 8),
        "breath_event_count": len(breaths),
        "breath_event_rate_per_min": round(len(breaths) * 60.0 / max(active_duration, 0.1), 4),
        "breath_duration_median_s": round(float(np.median(breath_durations)), 4) if breath_durations else 0.0,
        "breath_relative_level_db": round(float(np.median(breath_levels)), 4) if breath_levels else 0.0,
        "breath_candidates": breaths,
    }


def metric_keys():
    return [
        "raw_duration_s", "active_duration_s", "leading_silence_s", "trailing_silence_s",
        "speech_chunk_count", "speech_chunk_median_s", "pause_count_ge_120ms", "pause_rate_per_min",
        "pause_ratio", "pause_median_s", "pause_p90_s", "pause_cv",
        "estimated_syllables_per_second", "transcribed_units_per_second", "syllable_interval_median_s", "syllable_interval_cv",
        "f0_median_hz", "f0_range_semitones", "f0_variation_semitones", "f0_slope_semitones_per_s",
        "f0_accent_rate_per_s", "ending_pitch_delta_semitones", "rms_dynamic_range_db",
        "rms_slope_db_per_s", "rms_accent_rate_per_s", "final_release_db",
        "spectral_centroid_median_hz", "spectral_flatness", "spectral_tilt_db_per_octave",
        "hnr_proxy_db", "jitter_local", "shimmer_local", "speech_level_dbfs", "noise_floor_dbfs",
        "snr_proxy_db", "reverb_tail_ratio_db", "clipping_ratio", "dc_offset",
        "breath_event_count", "breath_event_rate_per_min", "breath_duration_median_s",
        "breath_relative_level_db",
    ]


def subset_distributions(items):
    return {key: summarize(items, key) for key in metric_keys()}


def classify_semantic_mood(text):
    value = str(text or "")
    patterns = {
        "happy": r"哈哈|嘿嘿|嘻嘻|开心|好玩|笑死|可爱|太棒|喜欢",
        "worried": r"担心|焦虑|紧张|怎么办|小心|注意安全|没事吧",
        "sad": r"难过|委屈|哭|想哭|不开心|好累|累死|难受",
        "angry": r"生气|气死|讨厌|烦死|可恶|没礼貌|咋这样",
        "coquettish": r"哄哄|抱抱|乖乖|宝宝|小狗狗|嘛$|好不好嘛",
        "gentle": r"晚安|早点睡|慢慢来|没关系|没事的|辛苦啦|好好休息",
        "surprised": r"我天|天哪|真的假的|不会吧|啊？|蛤",
    }
    scores = {mood: len(re.findall(pattern, value)) for mood, pattern in patterns.items()}
    mood, score = max(scores.items(), key=lambda pair: pair[1])
    return mood if score > 0 else "neutral"


def text_length_bucket(units):
    if units <= 8:
        return "reaction"
    if units <= 24:
        return "short"
    if units <= 55:
        return "medium"
    return "long"


def sentence_mode(text):
    value = str(text or "").strip()
    if re.search(r"[？?]", value) or re.search(r"吗[啊呀呢]?$|怎么|为什么|咋|是不是|有没有", value):
        return "question"
    if re.search(r"[！!]", value) or re.search(r"太.+了|天哪|我天|救命|气死|笑死", value):
        return "exclamation"
    return "statement"


def attach_transcripts(items):
    if not TRANSCRIPT_CACHE.exists():
        return {"available": False, "accepted": 0, "markers": {}, "emotion_profiles": {}}
    payload = json.loads(TRANSCRIPT_CACHE.read_text(encoding="utf-8-sig"))
    by_file = {item.get("file"): item for item in payload.get("items") or []}
    marker_counts = defaultdict(int)
    ending_counts = defaultdict(int)
    mood_groups = defaultdict(list)
    length_groups = defaultdict(list)
    mode_groups = defaultdict(list)
    opening_counts = defaultdict(int)
    accepted = 0
    accepted_duration_s = 0.0
    total_units = 0
    backchannel_files = []
    for item in items:
        transcript = by_file.get(item["file"]) or {}
        text = str(transcript.get("text") or "").strip()
        is_accepted = bool(transcript.get("accepted")) and bool(text)
        item["asr_transcript"] = text
        item["asr_accepted"] = is_accepted
        item["asr_no_speech_probability"] = round(float(transcript.get("noSpeechProb") or 0.0), 5)
        item["transcribed_units_per_second"] = None
        item["transcribed_units"] = 0
        item["semantic_mood"] = None
        item["text_length_bucket"] = None
        item["sentence_mode"] = None
        if not is_accepted:
            continue
        accepted += 1
        accepted_duration_s += float(item["active_duration_s"])
        units = len(re.findall(r"[\u3400-\u9fff]", text)) + len(re.findall(r"[A-Za-z0-9]+", text))
        item["transcribed_units"] = units
        total_units += units
        if units:
            item["transcribed_units_per_second"] = round(units / max(float(item["active_duration_s"]), 0.1), 4)
        mood = classify_semantic_mood(text)
        item["semantic_mood"] = mood
        mood_groups[mood].append(item)
        length_key = text_length_bucket(units)
        item["text_length_bucket"] = length_key
        length_groups[length_key].append(item)
        mode = sentence_mode(text)
        item["sentence_mode"] = mode
        mode_groups[mode].append(item)
        normalized = re.sub(r"[\s\W_]+", "", text)
        if re.fullmatch(r"(?:嗯+|恩+|嗯哼|啊|哦|诶|欸)", normalized):
            marker_counts["standalone_backchannel"] += 1
            backchannel_files.append({"file": item["file"], "text": text, "duration_s": item["active_duration_s"]})
        marker_counts["en"] += len(re.findall(r"嗯+|恩+", text))
        marker_counts["a"] += len(re.findall(r"啊+|呀+", text))
        marker_counts["hesitation"] += len(re.findall(r"呃+|额+|那个", text))
        marker_counts["ranhou"] += text.count("然后")
        marker_counts["jiushi"] += text.count("就是")
        marker_counts["laughter"] += len(re.findall(r"哈{2,}|嘿{2,}|嘻{2,}|笑死", text))
        for opening in ["哎呀", "啊", "嗯", "对", "好", "那", "然后", "就是", "我觉得", "我跟你说"]:
            if normalized.startswith(opening):
                opening_counts[opening] += 1
                break
        if normalized and normalized[-1] in "呀呢嘛啦啊哦诶欸呗哎":
            ending_counts[normalized[-1]] += 1
    marker_rates_per_1000_units = {
        key: round(value * 1000.0 / max(1, total_units), 4)
        for key, value in marker_counts.items()
    }
    return {
        "available": True,
        "cache_version": payload.get("version"),
        "files": len(by_file),
        "accepted": accepted,
        "coverage": round(accepted / max(1, len(items)), 4),
        "accepted_duration_minutes": round(accepted_duration_s / 60.0, 4),
        "transcribed_units": total_units,
        "utterance_units": summarize([item for item in items if item.get("asr_accepted")], "transcribed_units"),
        "markers": dict(marker_counts),
        "marker_rates_per_1000_units": marker_rates_per_1000_units,
        "opening_markers": dict(sorted(opening_counts.items(), key=lambda pair: (-pair[1], pair[0]))),
        "sentence_endings": dict(sorted(ending_counts.items(), key=lambda pair: (-pair[1], pair[0]))),
        "backchannel_files": sorted(backchannel_files, key=lambda item: (item["duration_s"], item["file"])),
        "text_length_profiles": {
            key: {"files": len(values), "distributions": subset_distributions(values)}
            for key, values in length_groups.items()
        },
        "sentence_mode_profiles": {
            key: {"files": len(values), "distributions": subset_distributions(values)}
            for key, values in mode_groups.items()
        },
        "emotion_profiles": {
            mood: {"files": len(values), "distributions": subset_distributions(values)}
            for mood, values in mood_groups.items()
        },
    }


def duration_bucket(item):
    duration = item["active_duration_s"]
    if duration <= 6:
        return "short"
    if duration <= 14:
        return "medium"
    return "long"


def acoustic_class(item, medians):
    rate = item["estimated_syllables_per_second"]
    pitch = item["f0_range_semitones"]
    dynamic = item["rms_dynamic_range_db"]
    release = item["final_release_db"]
    if rate >= medians["rate"] * 1.08 and pitch >= medians["pitch"]:
        return "bright_animated"
    if rate <= medians["rate"] * 0.90 and release <= medians["release"]:
        return "low_energy_soft"
    if dynamic >= medians["dynamic"] * 1.15 and pitch >= medians["pitch"] * 1.08:
        return "emphatic"
    if item["spectral_tilt_db_per_octave"] >= medians["tilt"] * 1.10:
        return "warm_soft"
    return "neutral_conversational"


def load_reference_profiles():
    if not META_FILE.exists():
        return {}
    meta = json.loads(META_FILE.read_text(encoding="utf-8-sig"))
    samples_dir = META_FILE.parent / "samples"
    grouped = defaultdict(list)
    for sample in meta.get("scores", []):
        path = samples_dir / sample.get("file", "")
        if not path.exists():
            continue
        try:
            features = analyze_file(path)
        except Exception:
            continue
        labels = []
        for mood, ref in (meta.get("emotion_references") or {}).items():
            if ref.get("file") == sample.get("file"):
                labels.append(mood)
        for label in labels or ["neutral"]:
            grouped[label].append(features)
    return {
        mood: {
            "samples": [item["file"] for item in values],
            "sample_count": len(values),
            "targets": subset_distributions(values),
        }
        for mood, values in grouped.items()
    }


def main():
    files = sorted(SOURCE_DIR.glob("*.wav"))
    if not files:
        raise SystemExit(f"No wav files in {SOURCE_DIR}")
    STYLE_DIR.mkdir(parents=True, exist_ok=True)
    items = []
    failures = []
    for index, path in enumerate(files, 1):
        try:
            items.append(analyze_file(path))
        except Exception as error:
            failures.append({"file": path.name, "error": str(error)})
        if index % 20 == 0:
            print(f"analyzed {index}/{len(files)}", flush=True)

    semantic_profile = attach_transcripts(items)
    distributions = subset_distributions(items)
    duration_minutes = sum(item["raw_duration_s"] for item in items) / 60
    rise_rate = sum(item["ending_pitch_delta_semitones"] > 0.8 for item in items) / max(1, len(items))
    fall_rate = sum(item["ending_pitch_delta_semitones"] < -0.8 for item in items) / max(1, len(items))
    flat_rate = max(0.0, 1.0 - rise_rate - fall_rate)

    duration_groups = defaultdict(list)
    for item in items:
        duration_groups[duration_bucket(item)].append(item)

    medians = {
        "rate": distributions["estimated_syllables_per_second"]["p50"],
        "pitch": distributions["f0_range_semitones"]["p50"],
        "dynamic": distributions["rms_dynamic_range_db"]["p50"],
        "release": distributions["final_release_db"]["p50"],
        "tilt": distributions["spectral_tilt_db_per_octave"]["p50"],
    }
    acoustic_groups = defaultdict(list)
    for item in items:
        acoustic_groups[acoustic_class(item, medians)].append(item)

    snr_floor = distributions["snr_proxy_db"]["p25"]
    reverb_ceiling = distributions["reverb_tail_ratio_db"]["p75"]
    trusted = [
        item for item in items
        if item["snr_proxy_db"] >= snr_floor
        and item["reverb_tail_ratio_db"] <= reverb_ceiling
        and item["clipping_ratio"] <= 0.001
    ]
    target_items = trusted or items
    target_distributions = subset_distributions(target_items)

    trusted_mood_groups = defaultdict(list)
    trusted_length_groups = defaultdict(list)
    for item in target_items:
        if not item.get("asr_accepted"):
            continue
        trusted_mood_groups[item.get("semantic_mood") or "neutral"].append(item)
        trusted_length_groups[item.get("text_length_bucket") or "medium"].append(item)
    semantic_profile["trusted_emotion_profiles"] = {
        mood: {"files": len(values), "distributions": subset_distributions(values)}
        for mood, values in trusted_mood_groups.items()
    }
    semantic_profile["trusted_text_length_profiles"] = {
        key: {"files": len(values), "distributions": subset_distributions(values)}
        for key, values in trusted_length_groups.items()
    }

    actual_rate = target_distributions["transcribed_units_per_second"]
    estimated_rate = target_distributions["estimated_syllables_per_second"]
    rate_distribution = actual_rate if actual_rate["p50"] > 0 else estimated_rate

    fingerprint = {
        "version": 4,
        "role": "guabao",
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source_directory": str(SOURCE_DIR),
        "source_policy": "audio_only",
        "files_scanned": len(files),
        "files_analyzed": len(items),
        "failures": failures,
        "duration_minutes": round(duration_minutes, 3),
        "feature_families": {
            "tempo_rhythm": ["syllable rate", "syllable interval variation", "pause rate", "pause duration", "speech chunks"],
            "intonation": ["median f0", "f0 range", "f0 slope", "accent rate", "ending contour"],
            "energy_delivery": ["dynamic range", "energy slope", "accent rate", "final release"],
            "phonation": ["HNR proxy", "jitter", "shimmer", "spectral tilt", "spectral flatness"],
            "breathing": ["breath event rate", "breath duration", "relative breath level", "candidate timestamps"],
            "recording_quality": ["speech level", "noise floor", "SNR proxy", "reverb tail", "clipping", "DC offset"],
            "semantic_delivery": ["transcribed speaking rate", "length-conditioned rate", "fillers", "backchannels", "openings", "sentence modes", "sentence endings", "lexical emotion anchors"],
        },
        "distributions": distributions,
        "trusted_synthesis_targets": {
            "files": len(target_items),
            "selection": {
                "snr_proxy_db_min": snr_floor,
                "reverb_tail_ratio_db_max": reverb_ceiling,
                "clipping_ratio_max": 0.001,
            },
            "distributions": target_distributions,
        },
        "duration_profiles": {
            key: {"files": len(values), "distributions": subset_distributions(values)}
            for key, values in duration_groups.items()
        },
        "acoustic_delivery_profiles": {
            key: {"files": len(values), "distributions": subset_distributions(values)}
            for key, values in acoustic_groups.items()
        },
        "emotion_reference_profiles": load_reference_profiles(),
        "semantic_voice_profile": semantic_profile,
        "ending_contour": {
            "rising_rate": round(rise_rate, 4),
            "falling_rate": round(fall_rate, 4),
            "flat_rate": round(flat_rate, 4),
        },
        "runtime_targets": {
            "neutral_syllables_per_second": rate_distribution["p50"],
            "natural_rate_band": [
                rate_distribution["p25"],
                rate_distribution["p75"],
            ],
            "speech_rate_source": "asr_transcribed_units" if actual_rate["p50"] > 0 else "acoustic_peak_estimate",
            "pause_median_s": target_distributions["pause_median_s"]["p50"],
            "pause_band_s": [
                target_distributions["pause_median_s"]["p25"],
                target_distributions["pause_p90_s"]["p75"],
            ],
            "breath_duration_s": target_distributions["breath_duration_median_s"]["p50"],
            "breath_relative_level_db": target_distributions["breath_relative_level_db"]["p50"],
            "pitch_range_semitones": target_distributions["f0_range_semitones"]["p50"],
            "dynamic_range_db": target_distributions["rms_dynamic_range_db"]["p50"],
            "final_release_db": target_distributions["final_release_db"]["p50"],
            "falling_ending_probability": round(fall_rate, 4),
            "emotion_profiles": {
                mood: {
                    "files": len(values),
                    "rate": summarize(values, "transcribed_units_per_second")["p50"],
                    "pause_s": summarize(values, "pause_median_s")["p50"],
                    "pitch_range_semitones": summarize(values, "f0_range_semitones")["p50"],
                    "ending_pitch_delta_semitones": summarize(values, "ending_pitch_delta_semitones")["p50"],
                    "dynamic_range_db": summarize(values, "rms_dynamic_range_db")["p50"],
                    "breath_duration_s": summarize(values, "breath_duration_median_s")["p50"],
                    "breaths_per_minute": summarize(values, "breath_event_rate_per_min")["p50"],
                }
                for mood, values in trusted_mood_groups.items()
            },
            "text_length_profiles": {
                key: {
                    "files": len(values),
                    "rate": summarize(values, "transcribed_units_per_second")["p50"],
                    "pause_s": summarize(values, "pause_median_s")["p50"],
                    "pause_p90_s": summarize(values, "pause_p90_s")["p50"],
                    "breaths_per_minute": summarize(values, "breath_event_rate_per_min")["p50"],
                    "units_per_breath_group": round(
                        summarize(values, "transcribed_units_per_second")["p50"] * 60.0
                        / max(summarize(values, "breath_event_rate_per_min")["p50"], 1.0), 2
                    ),
                }
                for key, values in trusted_length_groups.items()
            },
        },
        "synthesis_controls": {
            "delivery": "像给熟人随手发微信语音，起音自然，咬字松，句尾放掉",
            "speed": "从可信原声的语速分布取值，同一情绪保留小范围波动",
            "pauses": "在语义边界停顿，时长从原声四分位区间取值",
            "pitch": "使用原声音高范围和句尾走势，避免每句同一条曲线",
            "breath": "长句在语义组之间换气，真实呼吸素材必须经过人工听审",
            "noise": "生成结果不继承参考音中的房间尾音和底噪",
        },
        "per_file": items,
    }
    OUT_JSON.write_text(json.dumps(fingerprint, ensure_ascii=False, indent=2), encoding="utf-8")

    report = f"""# 瓜包语音韵律指纹报告 v4

- 原声文件：{len(files)} 段
- 成功分析：{len(items)} 段
- 总时长：{duration_minutes:.2f} 分钟
- 可信合成目标样本：{len(target_items)} 段
- ASR 语义覆盖：{semantic_profile.get('accepted', 0)}/{len(items)} 段
- 实际字词速率中位数：{rate_distribution['p50']:.2f}/秒
- 自然语速四分位区间：{rate_distribution['p25']:.2f}–{rate_distribution['p75']:.2f}/秒
- 停顿中位数：{target_distributions['pause_median_s']['p50']:.2f} 秒
- 音高中位数：{target_distributions['f0_median_hz']['p50']:.1f} Hz
- 音高起伏中位数：{target_distributions['f0_range_semitones']['p50']:.2f} 半音
- 句尾走势：上扬 {rise_rate:.1%}，下降 {fall_rate:.1%}，平稳 {flat_rate:.1%}
- 呼吸事件中位频率：{target_distributions['breath_event_rate_per_min']['p50']:.2f} 次/分钟
- 信噪比代理中位数：{target_distributions['snr_proxy_db']['p50']:.2f} dB
- 房间尾音代理中位数：{target_distributions['reverb_tail_ratio_db']['p50']:.2f} dB

## 已纳入运行时的维度

语速、停顿、音高范围、句尾走向、能量释放、换气位置、底噪和房间尾音都会进入合成或质量验收。反应词、短句、中句、长句分别保留自己的统计分布。问句、感叹句、陈述句以及开场词、语气词均单独统计。情绪参数优先使用通过信噪比与房间尾音筛选的真实聊天语音。

## 呼吸素材规则

检测器只产生候选时间点。候选经过人工听审后才能放入 `breaths/approved`，防止把空房间回声或风噪当成换气声。
"""
    OUT_REPORT.write_text(report, encoding="utf-8")

    runtime = {
        "version": 4,
        "fingerprint": "knowledge/style/voice-prosody-fingerprint.json",
        "target_source": "trusted_synthesis_targets",
        "last_mood": None,
        "recent_speed_factors": [],
        "recent_pause_styles": [],
        "recent_pitch_ranges": [],
        "recent_breath_patterns": [],
        "updated_at": None,
    }
    RUNTIME_FILE.write_text(json.dumps(runtime, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "ok": True,
        "version": 4,
        "files": len(files),
        "analyzed": len(items),
        "trusted": len(target_items),
        "minutes": round(duration_minutes, 3),
        "output": str(OUT_JSON),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
