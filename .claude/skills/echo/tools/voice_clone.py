#!/usr/bin/env python3
"""
语音克隆 & 合成工具
- 训练: 输入几段音频 → 提取声纹嵌入
- 合成: 输入文字 + 声纹 → 输出克隆语音

依赖: pip install openai-whisper torch soundfile numpy edge-tts
语音克隆: pip install git+https://github.com/QwenLM/Qwen3-TTS.git
"""

import os, sys, json, io, wave, struct, hashlib, shutil
import numpy as np

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# ========== 声纹嵌入（简化版：基于音频特征） ==========

def extract_mel_features(audio_path):
    """提取音频特征作为声纹"""
    try:
        import soundfile as sf
        import torch
        audio, sr = sf.read(audio_path)
        if len(audio.shape) > 1:
            audio = audio.mean(axis=1)
        waveform = torch.from_numpy(audio).float().unsqueeze(0)
        if sr != 16000:
            import torchaudio.functional as F
            waveform = F.resample(waveform, sr, 16000)
            sr = 16000
        import torchaudio.transforms as T
        mel = T.MelSpectrogram(sample_rate=16000, n_mels=80, n_fft=400, hop_length=160)(waveform)
        return mel.numpy()
    except Exception as e:
        print(f"[voice_clone] 特征提取失败: {e}")
        return None

def save_embedding(slug, audio_paths, ref_text=None):
    """保存参考音频用于语音克隆"""
    try:
        voice_dir = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model')
        os.makedirs(voice_dir, exist_ok=True)

        ref_audio = audio_paths[0] if audio_paths else None
        if not ref_audio or not os.path.exists(ref_audio):
            return None

        dest = os.path.join(voice_dir, 'reference.wav')
        # Skip copy if source is already the destination
        if os.path.normpath(os.path.abspath(ref_audio)) != os.path.normpath(os.path.abspath(dest)):
            shutil.copy(ref_audio, dest)

        meta = {
            'slug': slug,
            'audio_count': len(audio_paths),
            'method': 'qwen3-tts',
            'model': 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
            'ref_text': ref_text or '',
        }
        with open(os.path.join(voice_dir, 'meta.json'), 'w', encoding='utf-8') as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
        print(f'[voice_clone] 参考音频已保存到 {voice_dir}')
        return voice_dir
    except Exception as e:
        print(f'[voice_clone] 保存失败: {e}')
        return None

def _has_qwen():
    try:
        import qwen_tts
        return True
    except ImportError:
        return False

def _load_qwen_meta(slug):
    """加载语音模型的 meta.json"""
    meta_path = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model', 'meta.json')
    if os.path.exists(meta_path):
        with open(meta_path, 'r', encoding='utf-8') as f:
            return json.load(f)
    return {}

def synthesize_qwen(text, slug, output_path, instruct=None):
    """使用 Qwen3-TTS 克隆语音，可选情绪指令"""
    voice_dir = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model')
    ref_audio = os.path.join(voice_dir, 'reference.wav')
    if not os.path.exists(ref_audio):
        return None
    try:
        from qwen_tts import Qwen3TTSModel
        meta = _load_qwen_meta(slug)
        ref_text = meta.get('ref_text', '') or None
        use_icl = bool(ref_text)

        print(f'[voice_clone] 加载模型...')
        model = Qwen3TTSModel.from_pretrained('Qwen/Qwen3-TTS-12Hz-0.6B-Base')
        extra = f' instruct={instruct}' if instruct else ''
        print(f'[voice_clone] 合成: {text[:30]}... (mode: {"ICL" if use_icl else "xvector"}{extra})')

        kwargs = dict(
            text=text,
            ref_audio=ref_audio,
            ref_text=ref_text,
            x_vector_only_mode=not use_icl,
        )
        if instruct:
            kwargs['instruct'] = instruct

        audio = model.generate_voice_clone(**kwargs)
        if isinstance(audio, tuple):
            audio = audio[0]
        import soundfile as sf
        sf.write(output_path, audio[0] if isinstance(audio, list) else audio, 24000)
        return output_path
    except Exception as e:
        print(f'[voice_clone] 合成失败: {e}')
        import traceback; traceback.print_exc()
        return None

async def _edge_tts_synthesize(text, output_path):
    """edge-tts 回退合成"""
    import edge_tts
    voice = 'zh-CN-XiaoxiaoNeural'
    communicate = edge_tts.Communicate(text, voice, rate='-10%', pitch='+8Hz')
    await communicate.save(output_path)

def transcribe_audio(audio_path):
    """Whisper 语音转文字"""
    try:
        import whisper
        model = whisper.load_model("small")
        result = model.transcribe(audio_path, language="zh")
        return result.get("text", "").strip()
    except ImportError:
        print("[voice_clone] 请安装 whisper: pip install openai-whisper")
        return None
    except Exception as e:
        print(f"[voice_clone] 转写失败: {e}")
        return None

# ========== CLI ==========
if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'help'

    if cmd == 'train':
        slug = sys.argv[2]
        audio_files = [a for a in sys.argv[3:] if not a.startswith('--')]
        # 解析 --ref-text 参数
        ref_text = None
        for i, a in enumerate(sys.argv):
            if a == '--ref-text' and i + 1 < len(sys.argv):
                ref_text = sys.argv[i + 1]
                break
        if not ref_text and audio_files:
            print('[voice_clone] 无 --ref-text，尝试 Whisper 转写...')
            ref_text = transcribe_audio(audio_files[0])
            if ref_text:
                print(f'[voice_clone] 转写结果: {ref_text[:60]}...')
        result = save_embedding(slug, audio_files, ref_text)
        if result:
            print(f"TRAIN_OK {result}")
        else:
            print("TRAIN_FAIL")

    elif cmd == 'synthesize':
        slug = sys.argv[2]
        text = sys.argv[3]
        output = sys.argv[4] if len(sys.argv) > 4 else 'output.wav'
        # 解析 --instruct
        instruct = None
        for i, a in enumerate(sys.argv):
            if a == '--instruct' and i + 1 < len(sys.argv):
                instruct = sys.argv[i + 1]
                break
        result = synthesize_qwen(text, slug, output, instruct)
        if not result:
            try:
                import asyncio
                asyncio.run(_edge_tts_synthesize(text, output))
                print(f"SYNTH_OK {output} (edge-tts fallback)")
            except Exception as e:
                print(f"SYNTH_FAIL {e}")
        else:
            print(f"SYNTH_OK {output}")

    elif cmd == 'transcribe':
        audio_path = sys.argv[2]
        text = transcribe_audio(audio_path)
        if text:
            print(f"TRANSCRIBE_OK {text}")
        else:
            print("TRANSCRIBE_FAIL")

    elif cmd == 'check':
        if _has_qwen():
            print("QWEN_AVAILABLE")
        else:
            print("QWEN_NOT_FOUND (run: pip install git+https://github.com/QwenLM/Qwen3-TTS.git)")
        try:
            import whisper
            print("WHISPER_AVAILABLE")
        except ImportError:
            print("WHISPER_NOT_FOUND (run: pip install openai-whisper)")
        try:
            import edge_tts
            print("EDGE_TTS_AVAILABLE")
        except ImportError:
            print("EDGE_TTS_NOT_FOUND (run: pip install edge-tts)")

    else:
        print("Usage: python voice_clone.py [train|synthesize|transcribe|check] [args...]")
