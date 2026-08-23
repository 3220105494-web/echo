# HumanLens Harness

HumanLens 是灵犀的离线评测器。它读取已经生成的回复和 Trace，检查确定性问题，生成隐私化报告，并支持新旧版本对比。正式聊天默认不运行它。

## 运行模式

- `off`：跳过场景执行和报告写入；这是运行时默认值。
- `report`：执行评测并生成 JSON、Markdown 报告。
- `gate`：在 `report` 基础上检查关键错误和最低分，失败时命令返回非零状态。

环境变量为 `ECHO_HUMAN_EVAL`。命令行显式传入的模式优先。

## 命令

```powershell
npm run test:human-lens
npm run test:human-lens:graph
npm run test:human-lens:locked
npm run test:human-lens:trace
npm run eval:human:smoke
npm run eval:human:text -- --input D:\path\captured-suite.json
npm run eval:human:gate -- --input D:\path\captured-suite.json --min-score 80
npm run eval:human:observed
```

默认报告目录是 `.codex_tmp/human-lens-reports/`。该目录已被 Git 忽略。

`harness-smoke-v1.json` 只验证评测器自身，不代表当前聊天模型质量。

`guabao-locked-text-v1.json` 保存 40 个锁定输入，分为 8 个意图组，每组 5 种问法。锁定文件没有 `output`，需要 Reply Graph 捕获适配器或后续正式模型执行器生成候选结果。

`eval:human:observed` 只读 `.codex_tmp/logs/chat-trace.jsonl`，配对 `reply_graph` 和 `final` 记录，评估用户真实收到的回复。它不重放消息，也不修改角色状态。

## 场景格式

```json
{
  "name": "guabao-text-regression",
  "version": "1.0.0",
  "cases": [
    {
      "id": "meal-followup-01",
      "category": "life-continuity",
      "character": "guabao",
      "metamorphicGroup": "ask-current-meal",
      "messages": [
        { "role": "user", "content": "外卖到了吗" }
      ],
      "constraints": {
        "maxChars": 16,
        "maxEllipsis": 0
      },
      "output": {
        "text": "还在等呢",
        "trace": {
          "operation": "query_snapshot",
          "lifeStateBeforeHash": "same",
          "lifeStateAfterHash": "same",
          "memoryWrites": []
        }
      }
    }
  ]
}
```

场景中禁止添加 `expectedReply`。约束描述行为范围，运行代码不能按测试句子返回固定文本。

## 第一版检查项

- 空回复。
- 场景长度上限。
- 省略号段数上限。
- 读取生活快照时状态发生变化。
- `simulated_life` 被写入事实记忆。
- 当前角色读取或写入其他角色的记忆。
- 同一意图变体组中 80% 以上回复表面相同。
- 场景可以用 `reviewDimensions` 指定人类感、情绪连续性和语音等人工复核项；进入队列不会自动判定失败。

第一版没有调用外部评审模型。语义对齐、情绪自然度和语音朗读感继续进入人工复核。后续版本会增加本地或匿名化的评审适配器。

## 报告隐私

持久化 JSON 和 Markdown 默认只保存回复 SHA-256、字数、问题代码和场景 ID。内存中的 `runSuite()` 返回值会保留当前进程生成的文本，调用方不得把它写入普通日志。

## 公共接口

```js
const { createHumanLensHarness } = require('../../server/evaluation/human-lens-harness');

const harness = createHumanLensHarness({
  mode: 'report',
  reportDir: '.codex_tmp/human-lens-reports',
});

const report = await harness.runSuite(suite, { respond });
const comparison = harness.compareReports(baselineReport, candidateReport);
```

`respond` 是回复生成边界。传入它时，评测器会执行场景；省略它时，评测器读取每个场景已有的 `output`，适合离线回放。

Reply Graph 捕获使用 `createReplyGraphCaptureAdapter({ runtime })`。测试时应使用临时角色仓储和临时 checkpoint，外部模型作为注入边界。

真实 Trace 捕获使用 `createChatTraceCaptureAdapter({ traceFile })`。它只使用最终回复和对应图验证结果，忽略原始模型稿与其他角色记录。
