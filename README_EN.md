<div align="center">

# Lingxi

**V1.0.0** · 2026-08-23

> 把聊天记录蒸馏成 AI 人格 — 用她的语气说话、记得你们的事、连声音都一样。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Python 3.9+](https://img.shields.io/badge/Python-3.9%2B-blue.svg)](https://python.org)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green.svg)](https://nodejs.org)

</div>

---

## 这是什么

导入聊天记录，生成一个**像某人一样说话的 AI**。  
角色会记得你们的事，保留自己的性格和语气，还能用她的声音说话。

Vibe coding 的产物。前后写了两个多月，从聊天解析到语音克隆，从 Electron 客户端到实时对话，一点点搭起来的。

---

## 核心功能

| 功能 | 说明 |
|------|------|
| 性格提取 | 从聊天记录分析表达习惯、情绪模式、吵架风格 |
| 共同记忆 | 关系时间线、日常仪式、偏好习惯 |
| 语音克隆 | 上传几段音频 → 合成她的声音，语调随情绪变化 |
| 桌面聊天 | 微信风格界面，Markdown 消息，表情包系统 |
| 持续进化 | 追加聊天记录 / 对话纠正 / 版本回滚 |

---

## 快速开始

```bash
# 安装依赖
pip install -r requirements.txt
npm install

# 语音克隆（可选）
pip install git+https://github.com/QwenLM/Qwen3-TTS.git
pip install openai-whisper edge-tts soundfile torch torchaudio

# 启动聊天服务
node server/chat-server.js
# 浏览器打开 http://localhost:3466
```

Claude Code 用户：
```
/echo
```

---

## 语音克隆

1. 聊天界面点 📎 → 🎙 训练声音 → 选她的音频（wav/mp3）
2. 训练完成 → 开语音模式 🔊
3. 她的消息自动用克隆声音播报，带情绪语调

技术：Qwen3-TTS 声纹嵌入 + 情绪指令 + edge-tts 回退。

---

## 项目结构

```
├── .claude/skills/echo/   ← Claude Code Skill
│   ├── SKILL.md
│   ├── prompts/               ← 分析 & 生成的 Prompt
│   ├── tools/                 ← 解析器、语音克隆、版本管理
│   └── exes/example_xiaomei/  ← 示例角色
├── server/                    ← 聊天服务
│   ├── chat-server.js         ← AI 对话 + TTS + 多角色
│   └── chat-app.html          ← 微信风格聊天 UI
├── electron/                  ← 桌面端
└── setup.sh
```

---

## 技术栈

| 层 | 技术 |
|----|------|
| AI | DeepSeek API |
| 语音 | Qwen3-TTS + Whisper + edge-tts |
| 后端 | Node.js |
| 前端 | Vanilla JS |
| 桌面 | Electron |
| 数据 | Python (soundfile, torch, numpy) |

---

## License

MIT
