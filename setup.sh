#!/bin/bash
# Echo — 环境安装脚本
# 语音克隆需要 GPU（推荐）或 CPU（较慢）

echo "📦 安装 Python 依赖..."
pip install -r requirements.txt

echo ""
echo "🎤 安装语音克隆依赖（可选，约需 3GB 磁盘）..."
echo "   Qwen3-TTS:    pip install git+https://github.com/QwenLM/Qwen3-TTS.git"
echo "   Whisper:      pip install openai-whisper"
echo "   edge-tts:     pip install edge-tts"
echo "   soundfile:    pip install soundfile torch torchaudio"
echo ""

read -p "是否安装语音克隆依赖？(y/n) " -n 1 -r
echo
if [[ $REPLY =~ ^[Yy]$ ]]; then
    pip install git+https://github.com/QwenLM/Qwen3-TTS.git
    pip install openai-whisper edge-tts soundfile torch torchaudio
    echo "✅ 语音克隆依赖安装完成"
fi

echo ""
echo "📦 安装 Node.js 依赖..."
npm install

echo ""
echo "✅ 安装完成！"
echo "   启动聊天服务: node server/chat-server.js"
echo "   创建前任 Skill: /echo"
