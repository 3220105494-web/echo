"""Persistent CosyVoice worker used by Lingxi for emotion A/B tests.

The worker keeps model loading out of the Electron request path. Qwen remains
the default engine; this process is started only when the CosyVoice provider
is selected. Requests and results use one JSON object per line.
"""

import json
import os
import sys
import traceback
from contextlib import redirect_stdout

import numpy as np

from tts_worker import derive_prosody


PROJECT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", ".."))
DEFAULT_COSYVOICE_ROOT = os.path.abspath(os.environ.get(
    "COSYVOICE_ROOT",
    os.path.join(PROJECT_DIR, "..", "CosyVoice"),
))
MODEL_DIR = os.path.abspath(os.environ.get(
    "COSYVOICE_MODEL_DIR",
    os.path.join(DEFAULT_COSYVOICE_ROOT, "pretrained_models", "Fun-CosyVoice3-0.5B"),
))


def write_event(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def emotion_instruction(mood, intensity=0.5, warmth=0.6):
    """Map Lingxi's state vector to a restrained natural-language direction."""
    mood = str(mood or "calm")
    intensity = max(0.1, min(1.0, float(intensity or 0.5)))
    warmth = max(0.1, min(1.0, float(warmth or 0.6)))
    profiles = {
        "calm": "语气平静、像熟人随口聊天，句尾自然收住",
        "relaxed": "语气放松、慵懒一点，像下班后躺着聊天",
        "happy": "带着明显笑意，轻快自然，像分享开心的小事",
        "excited": "兴奋一点，语速略快，音高有自然起伏",
        "playful": "带一点调皮和逗弄，像故意逗熟人",
        "coquettish": "带一点撒娇和黏人感，轻轻的，不要夸张",
        "shy": "有一点害羞和不好意思，声音轻一点，停顿自然",
        "tender": "温柔、耐心、带照顾人的感觉",
        "moved": "有被触动的感觉，语气柔和，带一点笑意",
        "worried": "关心和担心，语气稍微收紧，像认真提醒熟人",
        "sad": "低落一点，速度稍慢，声音轻，不要戏剧化",
        "tired": "有一点疲惫，语速慢一些，像刚忙完",
        "annoyed": "轻微不耐烦，短一点，带一点嘴硬",
        "angry": "明确生气，但保持日常说话的克制感",
        "embarrassed": "有点尴尬和躲闪，轻声、短暂停顿",
        "confused": "疑惑、带一点反问，音高有轻微上扬",
        "surprised": "短暂惊讶，起音稍亮，随后回到自然语气",
        "relieved": "松了一口气，柔和、轻松，像误会解开了",
        "gentle": "温柔自然，像给熟人发一条短语音",
    }
    direction = profiles.get(mood, profiles["calm"])
    if intensity >= 0.78:
        strength = "情绪清楚一些"
    elif intensity <= 0.32:
        strength = "情绪很轻，保持克制"
    else:
        strength = "情绪适中"
    closeness = "和对方比较亲近" if warmth >= 0.72 else "保持自然熟悉感"
    return f"你是一个真实的人在微信里发语音。{direction}；{strength}；{closeness}。不要朗读腔，不要播音腔，不要解释语气。<|endofprompt|>"


def maybe_add_paralinguistic(text, mood, intensity):
    """Use CosyVoice's native markers at semantic breath boundaries."""
    value = str(text or "").strip()
    if not value:
        return value
    spoken_units = sum(1 for char in value if "\u4e00" <= char <= "\u9fff")
    if spoken_units >= 20 and "[breath]" not in value:
        import re
        boundaries = list(re.finditer(r"[，；。！？]", value))
        if boundaries:
            midpoint = len(value) / 2
            selected = min(boundaries, key=lambda match: abs(match.end() - midpoint))
            value = value[:selected.end()] + "[breath]" + value[selected.end():]
    level = float(intensity or 0.5)
    if mood in {"happy", "excited", "playful"} and level >= 0.82 and value.endswith(("呀", "呢", "嘛")):
        return value
    return value


def install_soundfile_loader():
    """Use soundfile for prompt WAVs so TorchCodec/FFmpeg is not required."""
    import math
    import soundfile as sf
    import torch
    from scipy.signal import resample_poly

    def load_wav_safe(path, target_sr):
        audio, sample_rate = sf.read(path, dtype="float32", always_2d=True)
        if int(sample_rate) != int(target_sr):
            gcd = math.gcd(int(target_sr), int(sample_rate))
            audio = resample_poly(audio, target_sr // gcd, sample_rate // gcd, axis=0)
        return torch.from_numpy(audio.T.copy())

    import cosyvoice.utils.file_utils as file_utils
    import cosyvoice.cli.frontend as frontend
    file_utils.load_wav = load_wav_safe
    frontend.load_wav = load_wav_safe


def main():
    model = None
    try:
        if not os.path.exists(MODEL_DIR):
            raise FileNotFoundError(
                f"CosyVoice model directory not found: {MODEL_DIR}. "
                "Set COSYVOICE_MODEL_DIR or run scripts/setup-cosyvoice.ps1."
            )
        sys.path.insert(0, DEFAULT_COSYVOICE_ROOT)
        sys.path.insert(0, os.path.join(DEFAULT_COSYVOICE_ROOT, "third_party", "Matcha-TTS"))
        with redirect_stdout(sys.stderr):
            from cosyvoice.cli.cosyvoice import AutoModel
            install_soundfile_loader()
            fp16 = os.environ.get("COSYVOICE_FP16", "1").lower() in {"1", "true", "yes"}
        # CosyVoice3's current official CLI does not accept load_jit; keep
        # optional acceleration disabled for a portable RTX/CPU sidecar.
        model = AutoModel(model_dir=MODEL_DIR, load_trt=False, load_vllm=False, fp16=fp16)
        write_event({
            "type": "ready",
            "model": MODEL_DIR,
            "provider": "cosyvoice",
            "sampleRate": int(model.sample_rate),
        })
    except Exception as exc:
        write_event({"type": "fatal", "provider": "cosyvoice", "error": str(exc), "trace": traceback.format_exc(limit=2)})
        return

    import soundfile as sf

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            req_id = req.get("id")
            text = str(req.get("text") or "").strip()
            output_path = req.get("outputPath")
            prompt_audio = req.get("promptAudio")
            prompt_text = str(req.get("promptText") or "").strip()
            if not text or not output_path or not prompt_audio or not os.path.exists(prompt_audio):
                raise ValueError("missing text, outputPath, or promptAudio")
            mood = str(req.get("mood") or "calm")
            intensity = float(req.get("intensity", 0.5))
            warmth = float(req.get("warmth", 0.6))
            slug = str(req.get("slug") or "guabao")
            prosody = derive_prosody(
                mood,
                intensity,
                warmth,
                slug=slug,
                variant_key=req_id,
                text=text,
            )
            default_speed = float(prosody.get("speed_factor", 1.0))
            speed = float(req.get("speed", default_speed))
            speed = max(0.94, min(1.06, speed))
            state_instruction = emotion_instruction(mood, intensity, warmth).replace("<|endofprompt|>", "").rstrip("。；; ")
            custom_instruction = str(req.get("instruct") or "").replace("<|endofprompt|>", "").strip("。；; ")
            instruction = state_instruction
            if custom_instruction:
                instruction = f"{state_instruction}；{custom_instruction}"
            # CosyVoice3 requires the end-of-prompt token in the instruction
            # text. The server's planner predates CosyVoice and may omit it.
            instruction = f"{instruction.rstrip('。；; ')}。<|endofprompt|>"
            synth_text = maybe_add_paralinguistic(text, mood, intensity)
            breath_count = synth_text.count("[breath]") + synth_text.count("[quick_breath]")
            # Fun-CosyVoice3 requires the control boundary in prompt_text.
            # Keep the exact reference transcript after the boundary so the
            # cloned speaker content remains aligned with prompt_audio.
            cosy_prompt_text = prompt_text
            if "<|endofprompt|>" not in cosy_prompt_text:
                cosy_prompt_text = f"You are a helpful assistant.<|endofprompt|>{cosy_prompt_text}"
            with redirect_stdout(sys.stderr):
                outputs = model.inference_zero_shot(
                    synth_text,
                    cosy_prompt_text,
                    prompt_audio,
                    stream=False,
                    speed=speed,
                    text_frontend=True,
                )
                chunks = []
                for item in outputs:
                    speech = item.get("tts_speech")
                    if speech is None:
                        continue
                    array = speech.detach().float().cpu().numpy() if hasattr(speech, "detach") else np.asarray(speech)
                    chunks.append(array.reshape(-1))
            if not chunks:
                raise RuntimeError("CosyVoice returned no audio")
            waveform = np.concatenate(chunks).astype(np.float32)
            os.makedirs(os.path.dirname(output_path), exist_ok=True)
            sf.write(output_path, waveform, int(model.sample_rate))
            write_event({
                "type": "result",
                "id": req_id,
                "ok": True,
                "provider": "cosyvoice",
                "outputPath": output_path,
                "mood": mood,
                "instruction": instruction,
                "synthesisMode": "zero_shot",
                "speed": round(speed, 4),
                "prosody": prosody,
                "breathCount": breath_count,
                "reference": prompt_audio,
                "sampleRate": int(model.sample_rate),
            })
        except Exception as exc:
            write_event({
                "type": "result",
                "id": req.get("id"),
                "ok": False,
                "provider": "cosyvoice",
                "error": str(exc),
                "trace": traceback.format_exc(limit=1),
            })


if __name__ == "__main__":
    main()
