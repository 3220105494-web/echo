import importlib.util
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
FINGERPRINT = ROOT / ".claude" / "skills" / "echo" / "echoes" / "guabao" / "knowledge" / "style" / "voice-prosody-fingerprint.json"
WORKER = ROOT / ".claude" / "skills" / "echo" / "tools" / "tts_worker.py"


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def load_worker():
    spec = importlib.util.spec_from_file_location("guabao_tts_worker", WORKER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    fingerprint = json.loads(FINGERPRINT.read_text(encoding="utf-8-sig"))
    require(fingerprint.get("version", 0) >= 4, "fingerprint v4 is required")
    require(fingerprint.get("files_analyzed") == 200, "all 200 source clips must be analyzed")
    require(not fingerprint.get("failures"), "source analysis must have no failures")
    require((fingerprint.get("trusted_synthesis_targets") or {}).get("files", 0) >= 80, "trusted corpus is too small")

    families = fingerprint.get("feature_families") or {}
    require(set(families) == {
        "tempo_rhythm", "intonation", "energy_delivery", "phonation", "breathing", "recording_quality", "semantic_delivery"
    }, "fingerprint feature families are incomplete")
    targets = fingerprint.get("runtime_targets") or {}
    low, high = targets.get("natural_rate_band") or [0, 0]
    require(3.0 <= low < high <= 5.8, "natural speech-rate band is implausible")
    require(0.08 <= targets.get("breath_duration_s", 0) <= 0.35, "breath duration is implausible")
    semantic = fingerprint.get("semantic_voice_profile") or {}
    require(semantic.get("coverage", 0) >= 0.98, "ASR coverage is too low")
    require((semantic.get("trusted_emotion_profiles") or {}).get("neutral", {}).get("files", 0) >= 50, "trusted emotional evidence is missing")
    require(len(semantic.get("trusted_text_length_profiles") or {}) >= 3, "length-conditioned voice profiles are missing")

    worker = load_worker()
    profiles = {
        mood: worker.derive_prosody(mood, 0.7, 0.7, "guabao", f"case-{mood}", "今天下班以后我先去买点吃的，然后回家直播")
        for mood in ["gentle", "happy", "sad", "angry", "coquettish", "tired"]
    }
    for mood, profile in profiles.items():
        require(profile.get("fingerprint_version", 0) >= 4, f"{mood} did not load fingerprint v4")
        require(3.0 <= profile.get("target_syllables_per_second", 0) <= 5.5, f"{mood} speech rate is unsafe")
        require(0.10 <= profile.get("breath_duration_s", 0) <= 0.32, f"{mood} breath duration is unsafe")
        require(0.014 <= profile.get("breath_peak", 0) <= 0.036, f"{mood} breath is too loud")
        require(12 <= profile.get("breath_group_units", 0) <= 26, f"{mood} breath grouping is unsafe")
    require(profiles["happy"]["target_syllables_per_second"] > profiles["sad"]["target_syllables_per_second"], "happy should be faster than sad")
    require(profiles["tired"]["target_pause_s"] > profiles["happy"]["target_pause_s"], "tired should pause longer than happy")

    print(json.dumps({
        "ok": True,
        "fingerprintVersion": fingerprint["version"],
        "sourceClips": fingerprint["files_analyzed"],
        "trustedClips": fingerprint["trusted_synthesis_targets"]["files"],
        "runtimeProfiles": profiles,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
