import json
import os
import sys
import traceback


def write_event(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    model_name = os.environ.get("ECHO_ASR_MODEL", "base")
    try:
        import whisper
        try:
            import torch
            device = "cuda" if torch.cuda.is_available() else "cpu"
        except Exception:
            device = "cpu"

        model = whisper.load_model(model_name, device=device)
        use_fp16 = device == "cuda"
        write_event({"type": "ready", "model": model_name, "device": device, "fp16": use_fp16})
    except Exception as exc:
        write_event({"type": "fatal", "error": str(exc)})
        return

    initial_prompt = (
        "以下是普通话中文语音，内容是日常电话聊天。"
        "常见称呼包括宝宝、小鱼、灵犀。"
        "请只转写真正说出的中文内容，不要翻译，不要补字幕，不要猜测。"
    )

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            req_id = req.get("id")
            audio_path = req.get("audioPath")
            if not audio_path or not os.path.exists(audio_path):
                write_event({"type": "result", "id": req_id, "ok": False, "error": "audio file not found"})
                continue

            result = model.transcribe(
                audio_path,
                language="zh",
                task="transcribe",
                fp16=use_fp16,
                condition_on_previous_text=False,
                temperature=(0.0, 0.2, 0.4),
                beam_size=5,
                best_of=5,
                no_speech_threshold=0.85,
                logprob_threshold=-1.5,
                compression_ratio_threshold=2.8,
                initial_prompt=initial_prompt,
            )
            segments = result.get("segments") or []
            no_speech_prob = max([s.get("no_speech_prob", 0) for s in segments] or [0])
            avg_logprob = sum([s.get("avg_logprob", 0) for s in segments] or [0]) / max(1, len(segments))
            write_event({
                "type": "result",
                "id": req_id,
                "ok": True,
                "text": (result.get("text") or "").strip(),
                "noSpeechProb": no_speech_prob,
                "avgLogprob": avg_logprob,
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
