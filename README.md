<div align="center">

# 灵犀

**V1.0.0** · 2026-08-23

架构迁移、质量目标和后续优化规则见 [灵犀架构现代化工作规范](docs/architecture/modernization-workplan.md)。

> 把聊天记录蒸馏成 AI 人格——她会用她的语气说话，记得你们的事，连声音都一样。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Python 3.9+](https://img.shields.io/badge/Python-3.9%2B-blue.svg)](https://python.org)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green.svg)](https://nodejs.org)

</div>

---

## 这是什么

灵犀把一段关系的数字痕迹——微信聊天记录、照片、社交媒体——**蒸馏成一个会说话、有记忆、带性格的 AI 人格**。

跟普通的角色扮演完全不同。她不只是一个 prompt，她有五层人格结构（从核心性格到表达风格到吵架模式），有从聊天记录里提取的共同记忆（第一次约会在哪、她喜欢吃火锅但不想吃面），有情绪惯性和身体状态（开心时回得快、午睡时回得慢、生气了要哄 3 轮才好）。

最特别的是——**她会用她的声音说话**。

---

## 核心亮点

### 🎤 语音克隆 + 情绪语调

上传几段她的音频，灵犀用 Qwen3-TTS 提取声纹嵌入，合成时不仅克隆音色，还根据消息内容自动调整情绪语调：

| 情绪 | 效果 |
|------|------|
| 开心 / 兴奋 | 语速加快，声音上扬 |
| 撒娇 / 想你 | 温柔轻缓 |
| 难过 / 伤心 | 低沉放慢 |
| 生气 / 不耐烦 | 干脆短促 |

全都在本地运行，不需要联网。网络不好时自动回退到 edge-tts。

### 💻 桌面聊天应用

Electron 打包的微信风格桌面聊天界面。

- 多角色切换，聊天记录隔离
- 语音消息：按住说话，松开发送，支持转文字
- 表情包系统：上传自定义表情，AI 会自动匹配使用
- 人设和聊天记录可视化导入
- 一键训练声音，训练完就能在语音模式下听她说话

### ⏱ 真人感系统

回复不像机器人——有一套完整的弛豫机制：

- **对数正态分布延迟**：正常聊天峰值 ~30 秒，不会秒回也不会拖太久
- **情境感知**：开心 15 秒、生气 8 秒、上课中 3 分钟、午睡半小时
- **情绪惯性**：不会从生气瞬间变开心，需要 3-5 轮对话过渡
- **写了又删**：5% 几率显示"正在输入..."然后消失
- **打错字**：3% 的消息里有自然的小笔误（"好滴吧"→"好滴爸"）
- **撤回重发**：8% 几率撤回第一条，换种说法重新发
- **连发消息**：偶尔快速发 2-3 条

### 🧠 人格蒸馏引擎

不靠手写 prompt。从聊天记录里自动提取：

| 层 | 内容 |
|----|------|
| Layer 0 — 核心性格 | 硬规则，任何情况不得违背 |
| Layer 1 — 身份设定 | 年龄、职业、关系、MBTI |
| Layer 2 — 表达风格 | 用词习惯、标点偏好、中英夹杂程度 |
| Layer 3 — 情感逻辑 | 怎么表达开心/生气/难过 |
| Layer 4 — 关系行为 | 怎么撒娇、怎么吵架、怎么翻旧账 |

### 📱 多源数据导入

| 来源 | 类型 |
|------|------|
| 微信 | 聊天记录（TXT / HTML / CSV / 多行格式） |
| iMessage | macOS chat.db 或导出文件 |
| 短信 | Android SMS Backup XML/CSV |
| 照片 | EXIF 元数据时间线提取 |
| 社交媒体 | 微博 / 豆瓣 / 小红书 / Instagram |
| 直接粘贴 | 文本直接输入 |

### 🔄 持续进化

- 追加聊天记录 → 增量分析 → 自动 merge 进对应模块
- 对话中纠正（"她不会这样说，她应该是..."） → 写入 Correction 层，立即生效
- 版本管理 → 每次更新自动存档，支持回滚到任意历史版本

---

## 快速开始

```bash
git clone https://github.com/3220105494-web/echo.git
cd echo
npm install
# 复制 .env.example 为 .env.local，并填写 DEEPSEEK_API_KEY
# 语音克隆（可选，~3GB）
pip install git+https://github.com/QwenLM/Qwen3-TTS.git
pip install openai-whisper edge-tts soundfile torch
```

双击 `启动.bat`，浏览器自动打开 http://localhost:3466。

Claude Code 用户输入 `/echo` 进入创建向导。

---

## 技术栈

| 层 | 技术 |
|----|------|
| AI 对话 | DeepSeek API |
| 语音克隆 | Qwen3-TTS 12Hz 0.6B + edge-tts 回退 |
| 语音识别 | OpenAI Whisper (small) |
| 后端 | Node.js 原生 HTTP |
| 前端 | Vanilla JS + Web Audio API + MediaRecorder |
| 桌面 | Electron |
| 数据处理 | Python (soundfile, torch, numpy, librosa) |

---

## 结构

```
├── .claude/skills/echo/   ← Claude Code Skill 入口
│   ├── SKILL.md
│   ├── prompts/           ← 分析 & 生成用 Prompt 模板
│   ├── tools/             ← Python 工具（解析 / 语音克隆 / 版本管理）
│   └── echoes/            ← 生成的角色数据
├── server/                ← Node.js 聊天服务
│   ├── chat-server.js     ← AI 对话 + TTS + 多角色管理
│   └── chat-app.html      ← 微信风格单页 UI
├── electron/              ← Electron 桌面端
├── 启动.bat               ← Windows 一键启动
└── setup.sh               ← Linux/macOS 安装脚本
```

---

## License

MIT

## 版本

- [V1.0.0 发布说明](docs/handoff/v1.0.0-release-notes.md)
- [变更日志](CHANGELOG.md)
