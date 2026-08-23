# 灵犀实时语音通话基线

更新时间：2026-08-23

这份文档约束后续语音通话开发。当前语音消息继续使用稳定的 Qwen 克隆链路；实时通话单独建设低延迟会话链路，共用人物记忆、情绪状态和语音指纹。

## 当前决策

| 环节 | 默认方案 | 作用 |
|---|---|---|
| 传输 | Electron WebRTC + LiveKit | 音频上下行、弱网处理、会话控制 |
| 端点检测 | Silero VAD | 判断用户开始、停顿和结束说话 |
| 中文识别 | FunASR 两遍流式识别 | 局部文字用于低延迟预测，最终文字用于回复和记忆 |
| 回复生成 | DeepSeek `stream=true` | 按语义短句提交给 TTS |
| 实时合成候选 | CosyVoice3 双流 | 接收增量文本并持续输出音频块 |
| 稳定合成与回退 | Qwen3-TTS Base | 语音消息、关键句、Cosy 异常时接管 |
| 回声消除 | WebRTC Audio Processing | AEC、降噪、自动增益 |
| 离线质检 | Whisper + 文字/时长质量门 | 检查语音内容、坍缩、拉长和静音 |

CosyVoice3 在本机零样本合成中出现过 0.36 秒坍缩和 11.9 秒异常拉长。当前默认顺序为 Qwen → CosyVoice。实时模式启用 CosyVoice 前，需要完成流式专用压测、显存隔离和中断恢复测试。

## 会话状态

实时协调器维护以下状态：

- `idle`：双方都没有说话。
- `user_speaking`：用户正在说话，ASR 持续给出局部结果。
- `thinking`：用户完成一句，LLM 正在产生回复。
- `assistant_speaking`：TTS 音频块正在播放。
- `interrupted`：用户明确接管话轮，立刻取消未播放音频和未提交文字。
- `recovering`：引擎重连或回退，恢复后继续会话。

关键事件：

```text
vad.speech_start
asr.partial
asr.final
tts.start
tts.text_delta
tts.text_commit
tts.audio_chunk
tts.cancel
tts.cancelled
playback.ack
```

取消后的未播文字不会写入聊天记录，也不会进入记忆候选。

## “嗯”与聆听反馈

聆听反馈属于独立声道，不进入正式回复文本。

- 用户连续说话至少 2.5 秒后才允许触发。
- 只在 300–650 毫秒的短暂停顿中考虑触发。
- ASR 已确认一句说完时不触发。
- 助手正在完整回答或用户正在明确打断时不触发。
- 每个用户话轮最多一次，默认冷却 9 秒。
- 反馈音从经过听审的原声短音中选择，如“嗯”“嗯嗯”。
- 播放时比正常回答低约 7 dB，不抢用户话轮。
- 同一短音连续两次使用会被抑制。

相关策略代码位于 `server/audio/realtime-conversation-policy.js`。

## 长句换气

长句按语义拆成 8–20 个口语单位一组，优先使用逗号、分号和完整小句作为边界。当前指纹给出的自然换气长度中心约 0.20 秒，运行范围限制为 0.10–0.32 秒。

Qwen 链路会在组间加入轻微换气桥。真实呼吸素材只从 `breaths/approved` 读取。自动检测结果存放在 `breaths/candidates-v2`，听审前不会进入正式输出。CosyVoice 链路使用模型支持的 `[breath]` 标记。

换气受情绪影响：

- 开心、兴奋：较短，句子连接更紧。
- 疲惫、担心、低落：稍长，能量收得更早。
- 生气、烦躁：短促，减少柔和拖尾。
- 亲近、撒娇：停顿可以稍长，音量保持轻。

## 韵律指纹

第二版指纹分析 200 段原声、43.91 分钟，覆盖以下指标：

- 语速、音节间隔和节奏波动。
- 停顿频率、停顿长度和话组长度。
- 基频中心、基频范围、局部重音和句尾走向。
- 能量范围、能量斜率和句尾释放。
- HNR 代理、jitter、shimmer、频谱倾斜和气声代理。
- 换气候选、换气长度和相对响度。
- 底噪、信噪比代理、房间尾音代理、削波和直流偏置。

运行时从 104 段较干净样本的分布读取目标值。日常语速中心约 3.66 音节/秒，四分位区间约 3.31–3.95；句尾下降约占 75.5%。

## 延迟预算

| 指标 | 目标 |
|---|---:|
| VAD 检测到开始说话，p95 | < 100 ms |
| 用户打断到助手静音，p95 | < 200 ms |
| LLM 首个可用片段，p95 | < 600 ms |
| TTS 收到短句到首段 PCM，p95 | < 300 ms |
| 用户说完到听见回复，p50 | < 900 ms |
| 用户说完到听见回复，p95 | < 1500 ms |

## 验收

- 50 次随机打断后不出现永久静音。
- 取消的内容不写入消息和记忆。
- 40 个保留测试句的语音文字一致性全部通过。
- 短句、中句、长句分别检查时长，拦截坍缩和异常拉长。
- 20 分钟通话中聆听反馈不超过自然频率，每个话轮最多一次。
- 长句换气位置落在语义边界，听不到固定节拍。
- AEC 开启时，助手声音不会被 ASR 当成用户输入。
- 弱网和设备切换后可以恢复，不重复播放已经确认的音频块。
- 200 轮压力测试没有未清理的会话、音频文件和 GPU 任务。

## 可参考项目

- [LiveKit Agents](https://github.com/livekit/agents)：WebRTC 会话、打断和代理编排。
- [FunASR](https://github.com/modelscope/FunASR)：中文流式与两遍识别。
- [Silero VAD](https://github.com/snakers4/silero-vad)：轻量语音活动检测。
- [CosyVoice](https://github.com/FunAudioLLM/CosyVoice)：增量文本和音频流式合成。
- [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS)：高质量克隆和语音消息回退。
- [Pipecat](https://github.com/pipecat-ai/pipecat)：实时语音流水线设计参考。
- [OpenAvatarChat](https://github.com/HumanAIGC-Engineering/OpenAvatarChat)：端到端实时数字人架构参考。
- [WebRTC Audio Processing](https://chromium.googlesource.com/external/webrtc/+/master/modules/audio_processing/)：AEC、降噪和增益控制。

## 实施顺序

1. 完成语音消息质量门、韵律指纹和原声短反馈资产。
2. 建立 `RealtimeSessionCoordinator`，先用录制音频回放测试状态机。
3. 接入 Silero VAD 和 FunASR，跑半双工通话。
4. 接入 DeepSeek 流式短句提交和 Qwen 分段播放。
5. 单独验证 CosyVoice3 双流，达到延迟和稳定标准后进入实时主路径。
6. 接入 LiveKit/WebRTC、AEC 和完整打断处理。
7. 完成 50 次打断、20 分钟自然度和 200 轮稳定性测试。
