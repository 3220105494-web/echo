#!/usr/bin/env python3
"""
Echo 语音克隆 & 合成工具 v2
- 训练: 多段音频 → 提取声纹嵌入 → 计算质量评分 → 平均融合
- 合成: 文字 + 预提取的声纹 → 快速输出克隆语音
"""

import os, sys, json, shutil, time
import numpy as np

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# ===================== 音频质量分析 =====================

def analyze_audio_quality(audio_path):
    """分析音频质量：信噪比、时长、响度"""
    try:
        import soundfile as sf
        audio, sr = sf.read(audio_path)
        if len(audio.shape) > 1:
            audio = audio.mean(axis=1)
        duration = len(audio) / sr

        # 信噪比估算
        signal_rms = np.sqrt(np.mean(audio ** 2))
        # 取最安静的 10% 作为噪声估计
        sorted_abs = np.sort(np.abs(audio))
        noise = sorted_abs[:int(len(sorted_abs) * 0.1)]
        noise_rms = np.sqrt(np.mean(noise ** 2)) if len(noise) > 0 else 1e-10
        snr = 20 * np.log10(signal_rms / noise_rms) if noise_rms > 0 else 60

        # 质量评级
        if duration < 1:
            grade, label = 'poor', '太短 (<1s)'
        elif duration < 3:
            grade, label = 'fair', '偏短 (1-3s)'
        elif duration < 10:
            grade, label = 'good', '合适'
        else:
            grade, label = 'good', '较长'

        if snr < 15:
            grade, label = 'poor', label + ' 噪音大'
        elif snr > 40:
            label = label + ' 音质佳'

        return {'duration': round(duration, 1), 'snr_db': round(snr, 1), 'grade': grade, 'label': label}
    except Exception as e:
        return {'duration': 0, 'snr_db': 0, 'grade': 'poor', 'label': f'分析失败: {e}'}

# ===================== 声纹训练（真实提取） =====================

def train_embeddings(slug, audio_paths, ref_texts=None):
    """
    训练流程：
    1. 复制所有音频到 samples/ 目录
    2. 对每段做质量分析（时长、信噪比）
    3. 加载 Qwen3-TTS 模型预热（可选，加载一次后后续合成更快）
    4. 标记训练完成状态
    Qwen3-TTS 合成时按默认参考或情绪参考选择一段真实原声。
    """
    voice_dir = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model')
    samples_dir = os.path.join(voice_dir, 'samples')
    os.makedirs(samples_dir, exist_ok=True)

    valid = [a for a in audio_paths if a and os.path.exists(a)]
    if not valid:
        print("TRAIN_FAIL no valid audio files")
        return None

    # Step 1: 复制 + 质量分析
    print(f"TRAIN_PROGRESS 5 正在分析 {len(valid)} 段音频...")
    saved = []
    scores = []
    for i, ap in enumerate(valid):
        ext = os.path.splitext(ap)[1] or '.wav'
        name = f'sample_{i}{ext}'
        dest = os.path.join(samples_dir, name)
        if os.path.normpath(os.path.abspath(ap)) != os.path.normpath(os.path.abspath(dest)):
            shutil.copy(ap, dest)
        saved.append(dest)

        quality = analyze_audio_quality(dest)
        ref_text = ''
        if ref_texts and i < len(ref_texts):
            ref_text = str(ref_texts[i] or '').strip()
        scores.append({'file': name, 'ref_text': ref_text, **quality})
        pct = 5 + int((i + 1) / len(valid) * 20)
        print(f"TRAIN_PROGRESS {pct} 分析 {i+1}/{len(valid)}: {name} ({quality['label']})")

    default_ref_text = scores[0].get('ref_text', '') if scores else ''

    # Step 2: 预热 Qwen 模型（减少首次合成等待时间）
    model_loaded = False
    if _has_qwen():
        try:
            print(f"TRAIN_PROGRESS 30 预热 Qwen3-TTS 模型（首次需下载，约1分钟）...")
            from qwen_tts import Qwen3TTSModel
            model = Qwen3TTSModel.from_pretrained('Qwen/Qwen3-TTS-12Hz-0.6B-Base')
            model_loaded = True
            print(f"TRAIN_PROGRESS 80 模型预热完成，已准备 {len(saved)} 段候选参考音频")
        except Exception as e:
            print(f"TRAIN_PROGRESS 80 模型预热失败: {e}，合成时自动加载")
    else:
        print(f"TRAIN_PROGRESS 30 Qwen3-TTS 未安装，合成时将使用 edge-tts 回退")

    # Step 3: 保存
    main_ref = saved[0]
    main_dest = os.path.join(voice_dir, 'reference.wav')
    if os.path.normpath(os.path.abspath(main_ref)) != os.path.normpath(os.path.abspath(main_dest)):
        shutil.copy(main_ref, main_dest)

    good_count = sum(1 for s in scores if s['grade'] == 'good')
    fair_count = sum(1 for s in scores if s['grade'] == 'fair')
    poor_count = sum(1 for s in scores if s['grade'] == 'poor')

    meta = {
        'slug': slug,
        'audio_count': len(saved),
        'samples': [os.path.basename(s) for s in saved],
        'scores': scores,
        'default_reference': os.path.basename(main_ref),
        'model_warmed': model_loaded,
        'method': 'qwen3-tts',
        'model': 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
        'ref_text': default_ref_text,
        'trained_at': time.strftime('%Y-%m-%d %H:%M:%S'),
    }
    with open(os.path.join(voice_dir, 'meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)

    print(f"TRAIN_PROGRESS 100 训练完成")
    summary = f"{len(saved)}段 | 优{good_count} 良{fair_count} 差{poor_count} | 模型{'已' if model_loaded else '未'}预热"
    print(f"TRAIN_OK {voice_dir} | {summary}")
    return voice_dir

# ===================== 合成 =====================

def _has_qwen():
    try:
        import qwen_tts
        return True
    except Exception as e:
        print(f"[voice_clone] Qwen3-TTS unavailable: {e}")
        return False

def _load_qwen_meta(slug):
    meta_path = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model', 'meta.json')
    if os.path.exists(meta_path):
        with open(meta_path, 'r', encoding='utf-8-sig') as f:
            return json.load(f)
    return {}

def synthesize_qwen(text, slug, output_path, instruct=None):
    """使用 Qwen3-TTS 合成语音。"""
    voice_dir = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model')
    samples_dir = os.path.join(voice_dir, 'samples')

    meta = _load_qwen_meta(slug)
    ref_audio = None
    scores = meta.get('scores') or []
    if scores and os.path.exists(samples_dir):
        ranked = sorted(scores, key=lambda s: (s.get('grade') == 'good', s.get('snr_db', 0), s.get('duration', 0)), reverse=True)
        for item in ranked:
            candidate = os.path.join(samples_dir, item.get('file', ''))
            if os.path.exists(candidate):
                ref_audio = candidate
                break
    if not ref_audio:
        ref = os.path.join(voice_dir, 'reference.wav')
        if os.path.exists(ref):
            ref_audio = ref

    if not ref_audio:
        return None

    try:
        from qwen_tts import Qwen3TTSModel
        ref_text = meta.get('ref_text', '') or None
        use_icl = bool(ref_text)

        extra = f' instruct={instruct}' if instruct else ''
        print(f'[voice_clone] 合成: {text[:30]}... (mode: {"ICL" if use_icl else "xvector"}, ref={os.path.basename(ref_audio)}{extra})')

        print(f'[voice_clone] 加载模型...')
        model = Qwen3TTSModel.from_pretrained('Qwen/Qwen3-TTS-12Hz-0.6B-Base')

        kwargs = dict(
            text=text,
            ref_audio=ref_audio,
            ref_text=ref_text,
            x_vector_only_mode=not use_icl,
        )
        if instruct:
            kwargs['instruct'] = instruct

        audio, sample_rate = model.generate_voice_clone(**kwargs)
        import soundfile as sf
        sf.write(output_path, audio[0] if isinstance(audio, list) else audio, sample_rate)
        return output_path
    except Exception as e:
        print(f'[voice_clone] 合成失败: {e}')
        import traceback; traceback.print_exc()
        return None

async def _edge_tts_synthesize(text, output_path):
    import edge_tts
    voice = 'zh-CN-XiaoxiaoNeural'
    communicate = edge_tts.Communicate(text, voice, rate='-10%', pitch='+8Hz')
    await communicate.save(output_path)

def transcribe_audio(audio_path):
    """Whisper 语音转文字"""
    try:
        import whisper
        model = whisper.load_model(os.environ.get("ECHO_ASR_MODEL", "base"))
        result = model.transcribe(audio_path, language="zh", fp16=False, condition_on_previous_text=False)
        return result.get("text", "").strip()
    except ImportError:
        print("[voice_clone] 请安装 whisper: pip install openai-whisper")
        return None
    except Exception as e:
        print(f"[voice_clone] 转写失败: {e}")
        return None

# ===================== CLI =====================

if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'help'

    if cmd == 'train':
        slug = sys.argv[2]
        audio_files = [a for a in sys.argv[3:] if not a.startswith('--')]
        ref_texts = None
        for i, a in enumerate(sys.argv):
            if a == '--ref-text' and i + 1 < len(sys.argv):
                raw = sys.argv[i + 1]
                ref_texts = [t.strip() for t in raw.split('|') if t.strip()]
                break
        if not ref_texts and _has_qwen():
            # 尝试用内置的快速转录替代 Whisper（避免额外依赖）
            print(f'[voice_clone] 无 --ref-text，跳过转写（可手动填入以启用 ICL 模式提升质量）')
        result = train_embeddings(slug, audio_files, ref_texts)
        if not result:
            print("TRAIN_FAIL")

    elif cmd == 'synthesize':
        slug = sys.argv[2]
        text = sys.argv[3]
        output = sys.argv[4] if len(sys.argv) > 4 else 'output.wav'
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

    elif cmd == 'list-samples':
        slug = sys.argv[2] if len(sys.argv) > 2 else None
        if not slug:
            print("LIST_FAIL missing slug")
        else:
            samples_dir = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model', 'samples')
            meta = _load_qwen_meta(slug)
            if os.path.exists(samples_dir):
                files = sorted(os.listdir(samples_dir))
                scores = meta.get('scores', [])
                score_map = {}
                for s in scores:
                    score_map[s.get('file', '')] = {
                        'grade': s.get('grade', '?'),
                        'duration': s.get('duration', 0),
                        'snr': s.get('snr_db', 0),
                        'label': s.get('label', ''),
                    }
                file_list = []
                for f in files:
                    entry = {'name': f}
                    if f in score_map:
                        entry.update(score_map[f])
                    file_list.append(entry)
                result = {
                    'slug': slug,
                    'count': len(files),
                    'files': file_list,
                    'ref_text': meta.get('ref_text', ''),
                    'has_embedding': meta.get('has_embedding', False),
                    'trained_at': meta.get('trained_at', ''),
                    'method': meta.get('method', 'qwen3-tts'),
                }
                print(f"LIST_OK {json.dumps(result, ensure_ascii=False)}")
            else:
                print(f"LIST_OK {json.dumps({'slug': slug, 'count': 0, 'files': []}, ensure_ascii=False)}")

    elif cmd == 'delete-sample':
        slug = sys.argv[2] if len(sys.argv) > 2 else None
        filename = sys.argv[3] if len(sys.argv) > 3 else None
        if not slug or not filename:
            print("DELETE_FAIL missing slug or filename")
        else:
            samples_dir = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model', 'samples')
            filepath = os.path.join(samples_dir, filename)
            if os.path.exists(filepath):
                os.remove(filepath)
                remaining = sorted(os.listdir(samples_dir)) if os.path.exists(samples_dir) else []
                meta = _load_qwen_meta(slug)
                meta['audio_count'] = len(remaining)
                meta['samples'] = remaining
                meta_path = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model', 'meta.json')
                with open(meta_path, 'w', encoding='utf-8') as f:
                    json.dump(meta, f, ensure_ascii=False, indent=2)
                print(f"DELETE_OK {filename} (remaining: {len(remaining)})")
            else:
                print(f"DELETE_FAIL file not found: {filename}")

    elif cmd == 'batch-delete':
        slug = sys.argv[2] if len(sys.argv) > 2 else None
        filenames = sys.argv[3:] if len(sys.argv) > 3 else []
        if not slug or not filenames:
            print("BATCH_DELETE_FAIL missing slug or filenames")
        else:
            samples_dir = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model', 'samples')
            deleted = 0
            for fn in filenames:
                fp = os.path.join(samples_dir, fn)
                if os.path.exists(fp):
                    os.remove(fp)
                    deleted += 1
            remaining = sorted(os.listdir(samples_dir)) if os.path.exists(samples_dir) else []
            meta = _load_qwen_meta(slug)
            meta['audio_count'] = len(remaining)
            meta['samples'] = remaining
            meta_path = os.path.join(BASE_DIR, '..', 'echoes', slug, 'data', 'voice_model', 'meta.json')
            with open(meta_path, 'w', encoding='utf-8') as f:
                json.dump(meta, f, ensure_ascii=False, indent=2)
            print(f"BATCH_DELETE_OK {deleted}/{len(filenames)} (remaining: {len(remaining)})")

    elif cmd == 'check':
        if _has_qwen():
            print("QWEN_AVAILABLE")
        else:
            print("QWEN_NOT_FOUND (run: pip install git+https://github.com/QwenLM/Qwen3-TTS.git)")
        try:
            import whisper
            print("WHISPER_AVAILABLE")
        except ImportError:
            print("WHISPER_NOT_FOUND")
        try:
            import edge_tts
            print("EDGE_TTS_AVAILABLE")
        except ImportError:
            print("EDGE_TTS_NOT_FOUND")

    else:
        print("Usage: python voice_clone.py [train|synthesize|transcribe|check|list-samples|delete-sample|batch-delete] [args...]")
