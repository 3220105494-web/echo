# 灵犀架构现代化工作规范

本文是灵犀后续架构优化的长期依据。每次修改聊天、记忆、情绪、语音或界面前，都要先核对本文；完成修改后，要同步更新阶段状态、验证结果和决策记录。

## 文档状态

本文用于记录当前约束、目标架构、迁移阶段、质量门和实施历史。

| 字段 | 当前值 |
|---|---|
| 状态 | 生效中 |
| 当前阶段 | 第四阶段：React Renderer（待执行） |
| 技术方向 | Electron + React + TypeScript + LangGraph.js |
| 当前运行时 | Electron + Node.js CommonJS + 原生 HTML |
| 默认 LLM | DeepSeek `deepseek-chat` |
| 本地优先 | 是 |
| 最后更新 | 2026-08-04 |

## 产品目标

架构调整服务于可验证的聊天质量，不以框架迁移本身作为完成标准。

| 目标 | 验收指标 |
|---|---|
| 上下文连贯 | 多轮承接测试通过率不低于 95% |
| 回复多样 | 最近 20 条非功能性回复的语义近似重复率低于 10% |
| 记忆准确 | 有证据的回忆题事实方向正确率不低于 98% |
| 角色隔离 | 跨角色人设、称呼和记忆污染为 0 |
| 语音自然 | 试听集中的朗读感、异常停顿和音色漂移均通过人工门检 |
| 语音清洁 | 输出低能量噪声底相对当前基线改善至少 8 dB |
| 可诊断 | 每轮能定位原始生成、检索证据、校验结果和最终输出 |

## 架构原则

后续实现遵守以下约束。

- 服务端保存角色、记忆、情绪和对话状态。React 只保存界面状态。
- 文字与语音共用同一个回复生成流程。
- 完整聊天素材保持只读并长期保留。摘要、索引和 checkpoint 可以重建。
- 记忆检索返回事实与证据，不直接返回固定成句的日常回复。
- 每个生成步骤都接收显式状态并返回局部状态更新。
- API Key 只存在于本地服务进程，不进入 React renderer、日志或 checkpoint。
- checkpoint 只保存文本状态、标识符和文件路径，不保存音频 Base64。
- 新框架通过适配器接入，旧 API 在迁移期间保持兼容。
- 每次优化都要提供复现用例、自动验证和回滚点。

## 当前架构

当前服务器将 HTTP 路由、模型调用、记忆检索、情绪、回复校验和语音编排集中在 `server/chat-server.js`。聊天页面将布局、状态和交互集中在 `server/chat-app.html`。

```mermaid
flowchart LR
    UI["原生 HTML Renderer"] --> API["chat-server.js"]
    API --> LLM["DeepSeek"]
    API --> MEM["Markdown / JSON 记忆"]
    API --> EMO["情绪 JSON"]
    API --> TTS["Qwen / Edge TTS"]
```

该结构可以运行，但一次回复会跨越大量共享变量和内联函数。文字与语音路径也执行不同的质量校验。

## 目标架构

目标架构保留 Electron 和本地 Node 服务，引入 React renderer 与 LangGraph.js 状态图。

```mermaid
flowchart LR
    E["Electron Main"] --> R["React Renderer"]
    R --> A["Local API"]
    A --> G["LangGraph Reply Graph"]
    G --> I["Intent"]
    I --> M["Memory"]
    M --> D["DeepSeek"]
    D --> V["Validation"]
    V -->|"rewrite"| D
    V --> F["Final Reply"]
    F --> T["Voice Graph"]
    G --> C["SQLite Checkpoint"]
    M --> K["Durable Memory Store"]
```

### 回复状态

LangGraph阶段使用单一状态对象传递每轮信息。

```ts
type ReplyState = {
  characterId: string;
  threadId: string;
  messages: ChatMessage[];
  userMessage: string;
  dialogueAct?: "recall" | "request" | "emotion" | "followup" | "casual";
  currentTopic?: string;
  lastAssistantClaim?: string;
  referents: Record<string, string>;
  emotion: EmotionState;
  retrievedMemories: MemoryEvidence[];
  draftReply?: string;
  validation?: ReplyValidation;
  finalReply?: string;
  voicePlan?: VoicePlan;
};
```

### 回复节点

回复图按以下顺序运行，校验节点可以把状态送回生成节点一次。

1. `analyzeInput`：识别对话行为、主题、指代和回复目标。
2. `updateEmotion`：应用情绪惯性和直接触发信号。
3. `planMemoryRetrieval`：判断是否需要长期记忆。
4. `retrieveMemory`：返回摘要、记忆卡和原始证据。
5. `generateReply`：调用选定的 LLM provider。
6. `validateGrounding`：检查事实方向、角色隔离和证据。
7. `validateContextAndNovelty`：检查承接关系和语义重复。
8. `rewriteReply`：根据失败原因重新规划反应后生成一次。
9. `finalizeReply`：执行标点、连发和长度处理。
10. `persistTurn`：保存 checkpoint、消息和运行指标。

### 记忆分层

记忆继续采用渐进式披露，并通过 repository 接口访问。

| 层级 | 内容 | 载入条件 |
|---|---|---|
| 工作记忆 | 最近对话、当前主题、指代 | 每轮 |
| 长期摘要 | 稳定关系与角色事实 | 每轮，限制长度 |
| 主题记忆卡 | 结构化事实、方向和证据 ID | 意图和主题命中 |
| 原始证据 | 原始聊天片段 | 回忆或高风险事实题 |
| 完整档案 | 16996 条文字和完整时间线 | 不直接进入 prompt |

### 语音流程

语音使用最终文字回复生成，不再维护独立的人格提示链。

```text
finalReply
  -> voicePlan
  -> emotion-matched clean reference
  -> Qwen clone
  -> light post-processing
  -> noise / duration / ASR quality gate
  -> voice message
```

## 模块目录

迁移期间采用 CommonJS 模块，React阶段再逐步切换 TypeScript。

```text
server/
├─ adapters/
│  └─ langgraph-memory-adapter.js
├─ core/
│  └─ chat-trace.js
├─ graphs/
│  ├─ reply-graph.js
│  └─ shadow-reply-graph.js
├─ providers/
│  └─ llm-provider.js
├─ repositories/
│  └─ character-memory-repository.js
├─ services/
│  ├─ emotion-engine.js
│  ├─ checkpoint-retention.js
│  ├─ reply-quality-policy.js
│  ├─ semantic-novelty.js
│  └─ voice-planner.js
└─ chat-server.js
```

## 迁移阶段

每个阶段通过退出条件后才能进入下一阶段。

### 第一阶段：核心模块边界

本阶段抽离稳定接口，不改变页面、路由、数据格式和正常回复行为。

- [x] 抽离 LLM provider。
- [x] 抽离角色记忆文件 repository。
- [x] 抽离情绪引擎。
- [x] 抽离回复质量策略。
- [x] 抽离语音表现规划。
- [x] 抽离聊天追踪。
- [x] 增加模块契约测试。
- [x] 通过现有文字与语音回归。

退出条件：服务正常启动，原 API 保持兼容，DeepSeek状态正常，文字和语音测试通过，模块契约测试通过。

### 第二阶段：LangGraph影子流程

本阶段引入 LangGraph.js，Graph生成结果只写入对比日志，不直接回复用户。

- [x] 定义 `ReplyState` 和 reducer。
- [x] 实现回复节点与条件边。
- [x] 接入本地 SQLite checkpointer。
- [x] 现有记忆 repository 通过适配器接入。
- [x] 对比旧流程与 Graph 的相关性、重复率和耗时。

退出条件：固定测试集通过，Graph无角色污染，失败可从 checkpoint 复现。

### 第三阶段：LangGraph主流程

本阶段将 Graph 切换为正式回复路径，保留旧流程开关用于回滚。

- [x] 文字聊天切换到 Graph。
- [x] 语音聊天使用同一 Reply Graph。
- [x] 实现语义级最近回复去重。
- [x] 将记忆卡固定回复改为结构化事实。
- [x] 配置 checkpoint 保留和清理策略。

退出条件：连续运行稳定，质量指标达到本文目标，旧流程开关经过回滚验证。

### 第四阶段：React Renderer

本阶段使用 React、TypeScript和Vite重建渲染层，服务端继续作为状态来源。

- [ ] 迁移角色列表和聊天窗口。
- [ ] 迁移输入、语音条和播放状态。
- [ ] 迁移设置和记忆查看界面。
- [ ] 迁移实时通话界面。
- [ ] 保持 Electron context isolation 和最小 preload 接口。

退出条件：原界面功能齐全，刷新和切换角色不丢消息，renderer无法读取服务端密钥。

### 第五阶段：语音质量升级

本阶段重新筛选参考音，降低合成噪声并建立自动质量门。

- [ ] 重新估计 200 段素材的真实背景噪声。
- [ ] 每种情绪筛选 2–3 段干净参考音。
- [ ] 取消大幅时间拉伸。
- [ ] 增加轻度降噪和响度统一。
- [ ] 增加噪声、时长、削波和 ASR 回听检查。
- [ ] 建立人工 A/B 试听记录。

退出条件：生成语音噪声底较当前基线改善至少 8 dB，试听集通过。

## 质量验证

所有优化至少运行与改动范围相符的测试。

| 测试集 | 最低数量 | 检查内容 |
|---|---:|---|
| 日常闲聊 | 30 轮 | 长度、语气、复读 |
| 多轮承接 | 20 组 | 指代、追问、上下文 |
| 记忆回忆 | 20 组 | 日期、事实方向、证据 |
| 同题多次生成 | 每题 5 次 | 语义多样性 |
| 角色隔离 | 每角色 10 组 | 人设、称呼、记忆污染 |
| 情绪语音 | 15 条 | 情绪、朗读感、停顿 |
| 音频质量 | 全部测试语音 | 噪声、削波、时长、ASR |

## 变更工作流

以后每次优化按以下顺序执行。

1. 阅读本文的当前阶段、约束和未完成项。
2. 在“决策记录”写入问题、证据、方案和回滚点。
3. 只修改当前阶段允许的模块。
4. 运行模块测试和对应质量测试。
5. 将结果写入“实施记录”。
6. 更新阶段复选框和当前阶段。
7. 保留旧实现或明确的可恢复版本，直到新阶段稳定。

## 决策记录

架构决策按日期追加。记录描述选择及其约束，避免后续重复讨论已经确定的问题。

### 2026-08-03：采用 LangGraph.js 与 React

- 决定：服务端使用 LangGraph.js 编排回复状态，renderer使用 React + TypeScript + Vite。
- 原因：现有服务器和页面体积过大，文字与语音流程分叉，状态难以追踪。
- 约束：保持本地优先；迁移期间兼容现有 HTTP、WebSocket和文件记忆。
- 回滚点：每个阶段保留旧入口，Graph先以影子模式运行。

### 2026-08-03：第一阶段不改变行为

- 决定：先抽离模块接口，不修改提示词、回复策略参数和存储格式。
- 原因：框架迁移和行为调优同时进行会扩大回归范围。
- 回滚点：`chat-server.js`可以重新使用原内联实现。

### 2026-08-03：影子图复用旧流程草稿

- 决定：第二阶段用旧流程原始回复作为 Graph 草稿，Graph负责意图、记忆、校验、条件重写、定稿、指标和 checkpoint。
- 原因：影子阶段不额外调用一次 LLM，避免每条消息增加费用和延迟；第三阶段再让 Graph直接负责生成。
- 隔离：每个请求使用 `shadow:<角色>:<请求>` 线程 ID，checkpoint只保存最近文本和结构化证据。
- 回滚点：设置 `ECHO_SHADOW_GRAPH=0` 可以停用影子图，旧回复路径继续运行。

### 2026-08-04：Reply Graph切换为正式路径

- 决定：文字和语音入口统一调用 `reply-v1.2`，LLM生成、记忆检索、校验、单次重写和定稿都在同一状态图内执行。
- 记忆约束：记忆卡只携带事实、方向、必含组、拒绝模式和回答约束；实时称呼请求不会召回历史称呼卡。
- 质量约束：最终定稿后重新检查事实方向、角色隔离、语言质量和语义重复；纯标点结果会修复成简短有效回应。
- 持久化：正式图 checkpoint保存在 `.codex_tmp/checkpoints/reply.sqlite`，默认保留14天和最近500个线程。
- 回滚点：设置 `ECHO_REPLY_GRAPH_MODE=legacy` 并重启灵犀，可恢复旧回复流程。

## 实施记录

实施记录只写已经完成并验证的内容。

### 2026-08-03：第一阶段

- 状态：已完成。
- 实现：新增 `server/core/chat-trace.js`、`server/providers/llm-provider.js`、`server/repositories/character-memory-repository.js`、`server/services/emotion-engine.js`、`server/services/reply-quality-policy.js` 和 `server/services/voice-planner.js`。
- 接入：现有服务器通过兼容函数调用新模块，HTTP 路由、角色目录和存储格式保持不变。
- 契约测试：`npm run test:architecture` 通过，覆盖六个模块的输入输出接口。
- 服务测试：桌面程序重启成功；角色列表返回 5 个角色，瓜包存在；DeepSeek为 `ready`，模型为 `deepseek-chat`。
- 语音回归：瓜包端到端语音测试通过，ASR 约 1.2 秒、LLM 约 1.3 秒、TTS 约 2.6 秒、总耗时约 5.1 秒，状态为 `dynamic_ready`。
- 语音就绪：`local_first_ready`，8/8 缓存语音可用，无阻断项。近期缺少真实麦克风样本，保留为第五阶段的人工试听输入。
- 下一步：第二阶段仅以影子模式引入 LangGraph.js，不直接替换用户收到的回复。

### 2026-08-03：第二阶段

- 状态：已完成。
- 依赖：接入 `@langchain/langgraph`、`@langchain/langgraph-checkpoint-sqlite` 和 Zod；`better-sqlite3` 已按 Electron 28 ABI 重建。
- 状态图：实现输入分析、情绪快照、记忆规划、证据检索、草稿、事实校验、上下文与复读校验、单次条件重写、定稿和指标节点。
- 持久化：SQLite checkpoint保存在 `.codex_tmp/checkpoints/shadow-reply.sqlite`，每个请求可以按线程恢复最终状态和节点轨迹。
- 记忆：`langgraph-memory-adapter.js`只从当前角色 repository检索卡片和原始证据。
- 接入：文字与语音完成后异步执行影子图；用户收到的回复、现有 HTTP API 和语音生成路径保持原样。
- 固定测试：`npm run test:shadow-graph` 通过 10 个场景，覆盖双角色隔离、回忆证据、条件重写、指标范围和 checkpoint恢复。
- 兼容测试：`npm run test:architecture` 通过；瓜包端到端语音回归通过，最新一轮总耗时约 4.3 秒，状态为 `dynamic_ready`。
- 真实影子记录：`shadow-v1.1` 文字请求执行约 29ms，校验失败 0，跨角色证据 0，错误 0。
- 安全检查：生产依赖审计为 0 个已知漏洞；API Key、音频 Base64和完整聊天档案均未写入 checkpoint。
- 修复记录：解决 SQLite 的 Electron ABI、Electron Node 18 Web Crypto兼容、语音请求 ID作用域和语言指纹自比较假阳性。
- 报告命令：运行 `npm run shadow:report` 查看相关性、相似度、复读、耗时和角色隔离指标。
- 下一步：第三阶段把正式文字回复切换到 Graph，并保留旧流程开关用于回滚。

### 2026-08-04：第三阶段

- 状态：已完成。
- 正式图：`server/graphs/reply-graph.js` 提供主流程入口；文字和语音路由共用同一个 Reply Graph，旧路径只在主图异常或显式回滚时启用。
- 多样性：`semantic-novelty.js` 对最近助手回复做语义近似检查，阈值为0.82；同题连续生成固定测试没有近似复读。
- 结构化记忆：瓜包记忆卡已移除 `fallback_reply`、`fallback_replies` 和 `force_variant_reply`，改用事实、方向、必含组和回答约束。
- 误召回修复：历史称呼卡增加意图门控；“以后叫我爸爸”一类实时请求不会读取历史称呼证据。
- 最终校验：定稿节点会按最终文本重新计算事实约束、角色隔离、语言质量与重复度；纯标点回复有固定回归用例。
- checkpoint：实现14天、500线程的生产保留策略；测试以25线程上限验证自动清理。
- 自动测试：`npm run test:reply-graph` 通过30轮闲聊、20组承接、20组回忆、5次同题生成、双角色隔离、结构化记忆、纯标点修复和称呼意图门控；`npm run test:shadow-graph` 与 `npm run test:architecture` 同时通过。
- 真实路径：`reply-v1.2` 完成1次文字和1次语音主图请求；错误0、校验失败0、低新颖度0、跨角色证据0。文字回复为“在呀，咋啦”。
- 语音回归：瓜包动态语音一次完成，总耗时约7.14秒，其中ASR约2.24秒、LLM约2.22秒、TTS约2.68秒，音频下载、输入留档和静音拒绝用例通过。
- 回滚验证：`legacy` 模式显示主图 `active=false`、`ready=false`；恢复默认启动后 `reply-v1.2` 显示 `active=true`、`ready=true`。
- 启动约束：开发环境使用 `npm start`，启动器会设置项目 `.venv311`；直接运行 Electron 会使语音服务误用系统 Python。
- 报告命令：运行 `npm run reply:report` 查看正式图版本、来源、错误、校验失败、重复度和角色隔离。
- 下一步：第四阶段迁移 React Renderer，服务端 Reply Graph、HTTP接口和本地记忆格式保持兼容。
