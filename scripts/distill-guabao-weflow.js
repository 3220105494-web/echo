#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const ROOT = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(ROOT, '.env') });
dotenv.config({ path: path.join(ROOT, '.env.local'), override: true });

const SOURCE = process.env.GUABAO_WEFLOW_JSON || path.join(ROOT, 'private', 'guabao', 'weflow.json');
const USER_NAME = process.env.GUABAO_USER_NAME || '用户';
const ROLE_NAME = process.env.GUABAO_ROLE_NAME || '角色';
const ROLE_DIR = path.join(ROOT, '.claude', 'skills', 'echo', 'echoes', 'guabao');
const OUT_DIR = path.join(ROOT, '.codex_tmp', 'guabao-memory-import');
const NORMALIZED_FILE = path.join(ROLE_DIR, 'knowledge', 'chats', '001_私聊_瓜包.normalized.jsonl');
const IMPORTED_FILE = path.join(ROLE_DIR, 'data', 'imported_history.json');
const API_KEY = process.env.DEEPSEEK_API_KEY || '';

function cleanText(value) {
  return String(value || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function asMillis(value) {
  const number = Number(value || 0);
  return number > 0 && number < 1e12 ? number * 1000 : number;
}

function normalize(data) {
  return (Array.isArray(data.messages) ? data.messages : [])
    .filter(message => Number(message.localType) === 1 && cleanText(message.content))
    .map(message => ({
      sourceId: message.localId,
      role: Number(message.isSend) === 1 ? 'user' : 'assistant',
      sender: Number(message.isSend) === 1 ? USER_NAME : ROLE_NAME,
      content: cleanText(message.content),
      timestamp: asMillis(message.createTime),
      formattedTime: message.formattedTime || new Date(asMillis(message.createTime)).toISOString(),
    }))
    .sort((a, b) => a.timestamp - b.timestamp);
}

function buildTranscript(messages) {
  let previousDay = '';
  const lines = [];
  for (const message of messages) {
    const date = new Date(message.timestamp);
    const day = date.toISOString().slice(0, 10);
    if (day !== previousDay) {
      lines.push(`\n### ${day}`);
      previousDay = day;
    }
    const time = date.toTimeString().slice(0, 5);
    const speaker = message.role === 'assistant' ? '瓜包' : '我';
    lines.push(`[${time}] ${speaker}：${message.content}`);
  }
  return lines;
}

function chunkLines(lines, maxChars = 42000) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    if (current.length && size + line.length + 1 > maxChars) {
      chunks.push(current.join('\n'));
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length) chunks.push(current.join('\n'));
  return chunks;
}

async function callDeepSeek(system, user, maxTokens = 2600) {
  if (!API_KEY) throw new Error('DEEPSEEK_API_KEY is not configured');
  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      temperature: 0.2,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}: ${raw.slice(0, 500)}`);
  const data = JSON.parse(raw);
  return String(data.choices?.[0]?.message?.content || '').trim();
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function stripFence(text) {
  return text.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

async function main() {
  if (process.argv.includes('--index-only')) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const evidencePath = path.join(OUT_DIR, 'evidence.md');
    if (!fs.existsSync(evidencePath)) throw new Error(`Evidence file missing: ${evidencePath}`);
    const evidence = fs.readFileSync(evidencePath, 'utf8');
    const prompt = `根据下面的全量分段证据生成一份每轮对话可加载的 memories.md 索引，正文控制在 5000 个中文字符以内，并确保文件结构完整收尾。详细时间线和原始聊天会另行完整保存，因此这里只保留：关系脉络、10至18个高价值共同事件、固定称呼与暗号、共同日常、饮食娱乐偏好、互相照顾方式、冲突修复、明确边界、记忆调用规则。每项带日期或短原话依据。删除精确住址和真实姓名等不必要隐私。不添加推断。不要使用“不是……而是……”及同类强行转折句式。直接输出完整 Markdown。\n\n${evidence}`;
    const index = stripFence(await callDeepSeek('你是分层长期记忆系统的索引编辑。输出短、完整、事实密集的 Markdown。', prompt, 3800));
    fs.writeFileSync(path.join(OUT_DIR, 'memories.index.md'), index, 'utf8');
    process.stdout.write(`INDEX_OK chars=${index.length}\n`);
    return;
  }

  if (process.argv.includes('--compress-only')) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const draftPath = path.join(OUT_DIR, 'memories.draft.md');
    if (!fs.existsSync(draftPath)) throw new Error(`Memory draft missing: ${draftPath}`);
    const draft = fs.readFileSync(draftPath, 'utf8');
    const prompt = `把下面的共同记忆压缩为适合每轮聊天加载的 memories.md，正文控制在 6500 个中文字符以内。保留关系脉络、高价值共同事件、固定称呼、真实偏好、照顾方式、冲突修复和明确边界。删除重复流水账、精确住址、真实姓名等不必要隐私。细节可以留给按话题检索的原始聊天库。每条事实继续保持日期或原话依据，不添加推断。避免AI腔，不使用“不是……而是……”及同类强行转折句式。直接输出完整 Markdown。\n\n${draft}`;
    const compact = stripFence(await callDeepSeek('你是长期记忆压缩编辑。目标是小上下文、高事实密度、可追溯。', prompt, 4200));
    fs.writeFileSync(path.join(OUT_DIR, 'memories.compact.md'), compact, 'utf8');
    process.stdout.write(`COMPRESS_OK chars=${compact.length}\n`);
    return;
  }

  if (!fs.existsSync(SOURCE)) throw new Error(`WeFlow source missing: ${SOURCE}`);
  fs.mkdirSync(path.dirname(NORMALIZED_FILE), { recursive: true });
  fs.mkdirSync(path.dirname(IMPORTED_FILE), { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const source = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
  const messages = normalize(source);
  if (!messages.length) throw new Error('No text messages found in WeFlow export');

  fs.writeFileSync(NORMALIZED_FILE, messages.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(IMPORTED_FILE, JSON.stringify(messages.map(({ role, content, timestamp, sender }) => ({ role, content, timestamp, sender })), null, 2), 'utf8');

  const transcriptLines = buildTranscript(messages);
  const chunks = chunkLines(transcriptLines);
  const evidenceSystem = `你负责从真实微信聊天中提炼证据。只写聊天中明确出现的内容，不推测身份、日期、关系状态或长期习惯。每条结论必须附日期和一条不超过35字的原话。重点提取共同经历、日常互动、吃喝玩乐、称呼与暗号、照顾方式、矛盾与修复、情绪需要、瓜包的说话习惯。忽略系统消息和无意义单字回复。用简洁中文 Markdown 输出。`;
  const summaries = await mapWithConcurrency(chunks, 3, async (chunk, index) => {
    const summary = await callDeepSeek(evidenceSystem, `这是第 ${index + 1}/${chunks.length} 段聊天：\n\n${chunk}`, 2400);
    fs.writeFileSync(path.join(OUT_DIR, `chunk-${String(index + 1).padStart(2, '0')}.md`), summary, 'utf8');
    process.stdout.write(`CHUNK ${index + 1}/${chunks.length} OK\n`);
    return summary;
  });

  const evidence = summaries.map((summary, index) => `## 分段 ${index + 1}\n${summary}`).join('\n\n');
  fs.writeFileSync(path.join(OUT_DIR, 'evidence.md'), evidence, 'utf8');

  const currentMemories = fs.readFileSync(path.join(ROLE_DIR, 'memories.md'), 'utf8');
  const currentPersona = fs.readFileSync(path.join(ROLE_DIR, 'persona.md'), 'utf8');
  const manualFacts = cleanText(process.env.GUABAO_MANUAL_FACTS || '');

  const memoryPrompt = `请生成完整 memories.md。保留有依据的既有信息，把聊天证据整理进关系时间线、共同日常、称呼与暗号、吃、玩、照顾、重要事件、冲突与修复、情感模式。每个具体记忆尽量带日期；不确定的信息不写。不要声称关系性质，除非聊天明确。避免空泛总结和AI腔。不要使用“不是……而是……”及同类强行转折句式。\n\n${manualFacts}\n\n现有文件：\n${currentMemories}\n\n聊天证据：\n${evidence}`;
  const memoriesDraft = stripFence(await callDeepSeek('你是严格依据聊天证据整理长期共同记忆的编辑。直接输出 Markdown 文件正文。', memoryPrompt, 5000));
  fs.writeFileSync(path.join(OUT_DIR, 'memories.draft.md'), memoriesDraft, 'utf8');

  const personaPrompt = `请生成完整 persona.md。用户确认标签优先；聊天中的瓜包消息用于校准真实口头禅、句长、连发习惯、情绪表达、关心方式、边界和关系行为。示例话术必须来自聊天原句或贴近原句，不添加素材中没有的长期经历。保留严格事实约束和“素材不足时不编造”的规则。避免客服腔、播音腔和心理旁白。不要使用“不是……而是……”及同类强行转折句式。\n\n${manualFacts}\n\n现有文件：\n${currentPersona}\n\n聊天证据：\n${evidence}`;
  const personaDraft = stripFence(await callDeepSeek('你是依据真实聊天校准人物表达与情感逻辑的编辑。直接输出 Markdown 文件正文。', personaPrompt, 6000));
  fs.writeFileSync(path.join(OUT_DIR, 'persona.draft.md'), personaDraft, 'utf8');

  const report = {
    source: SOURCE,
    sourceMessageCount: Array.isArray(source.messages) ? source.messages.length : 0,
    importedTextCount: messages.length,
    userTextCount: messages.filter(item => item.role === 'user').length,
    guabaoTextCount: messages.filter(item => item.role === 'assistant').length,
    dateRange: [new Date(messages[0].timestamp).toISOString(), new Date(messages[messages.length - 1].timestamp).toISOString()],
    chunks: chunks.length,
    normalizedFile: path.relative(ROLE_DIR, NORMALIZED_FILE).replace(/\\/g, '/'),
    importedHistoryFile: path.relative(ROLE_DIR, IMPORTED_FILE).replace(/\\/g, '/'),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  process.stdout.write(`DONE ${JSON.stringify(report)}\n`);
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
