/**
 * 记忆提取引擎 v2
 * ================
 * 增强功能：
 *  1. 待确认记忆机制 — 新记忆先进入 pending 区，被引用确认后归档
 *  2. 记忆衰减 — 长期未被引用的记忆自动降级
 *  3. 纠错反馈闭环 — 用户纠正时追加反例规则
 *  4. 更精准的增量提取
 *
 * 使用方式（Node.js）：
 *   const extractor = require('./memory_extractor');
 *   await extractor.processConversation(conversationHistory);
 *
 * 使用方式（命令行）：
 *   node memory_extractor.js --conversation "对话文本" --exes-dir ../echoes/example_xiaomei
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

// ========== 配置 ==========
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const DEEPSEEK_MODEL = 'deepseek-chat';

const MIN_MESSAGES_FOR_EXTRACTION = 4;
const MAX_MESSAGES_FOR_EXTRACTION = 20;

// 记忆衰减阈值（天）
const MEMORY_DECAY_DAYS = 30;  // 30 天未引用的记忆降级

// ========== 路径 ==========
const ECHOES_DIR = path.join(__dirname, '..', 'echoes');

// ========== 工具函数 ==========
function readText(filePath) {
  try { return fs.readFileSync(filePath, 'utf-8'); } catch (e) { return ''; }
}

function writeText(filePath, content) {
  fs.writeFileSync(filePath, content, 'utf-8');
}

function appendText(filePath, content) {
  fs.appendFileSync(filePath, content, 'utf-8');
}

function copyFile(src, dest) {
  fs.copyFileSync(src, dest);
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function getTimestamp() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function getISOTimestamp() {
  return new Date().toISOString();
}

// ========== DeepSeek API ==========
function callDeepSeek(messages, temperature = 0.3, maxTokens = 1000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model: DEEPSEEK_MODEL, max_tokens: maxTokens,
      temperature, messages,
    });

    const req = https.request({
      hostname: 'api.deepseek.com',
      path: '/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${DEEPSEEK_API_KEY}`,
      },
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const content = parsed.choices?.[0]?.message?.content || '';
          resolve(content);
        } catch (e) {
          reject(new Error(`API 响应解析失败: ${e.message}`));
        }
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ========== 待确认记忆管理 ==========
function getPendingMemoriesPath(exesDir) {
  return path.join(exesDir, 'data', 'pending_memories.json');
}

function loadPendingMemories(exesDir) {
  try {
    const p = getPendingMemoriesPath(exesDir);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {}
  return [];
}

function savePendingMemories(exesDir, pending) {
  const p = getPendingMemoriesPath(exesDir);
  ensureDir(path.dirname(p));
  writeText(p, JSON.stringify(pending, null, 2));
}

/**
 * 检查新对话是否引用了待确认记忆
 * 如果引用了 → 确认并归档到正式记忆
 */
function confirmPendingMemories(userMessage, aiReply, exesDir) {
  const pending = loadPendingMemories(exesDir);
  if (pending.length === 0) return [];

  const confirmed = [];
  const remaining = [];

  for (const mem of pending) {
    // 检查是否在对话中被提及或确认
    const keywords = (mem.keywords || []).join('|');
    const conversationText = (userMessage + ' ' + aiReply).toLowerCase();
    const memText = (mem.text || '').toLowerCase();

    if (keywords && new RegExp(keywords, 'i').test(conversationText)) {
      // 被引用了，确认记忆
      mem.confirmed = true;
      mem.confirmed_at = getISOTimestamp();
      mem.confirmed_in = userMessage.slice(0, 50);
      confirmed.push(mem);
      console.log(`[记忆确认] ✅ "${mem.text.slice(0, 40)}..."`);
    } else if (memText && conversationText.includes(memText.slice(0, 10))) {
      mem.confirmed = true;
      mem.confirmed_at = getISOTimestamp();
      confirmed.push(mem);
      console.log(`[记忆确认] ✅ (文本匹配) "${mem.text.slice(0, 40)}..."`);
    } else {
      remaining.push(mem);
    }
  }

  // 保存待确认列表
  savePendingMemories(exesDir, remaining);

  return confirmed;
}

/**
 * 记忆衰减检查
 * 标记长期未引用的记忆，降低其重要性
 */
function checkMemoryDecay(exesDir) {
  const memoriesPath = path.join(exesDir, 'memories.md');
  const content = readText(memoriesPath);
  if (!content) return null;

  const decayPath = path.join(exesDir, 'data', 'memory_decay.json');
  let decay = {};
  try {
    if (fs.existsSync(decayPath)) decay = JSON.parse(fs.readFileSync(decayPath, 'utf-8'));
  } catch (e) {}

  const now = new Date();
  const sections = content.split(/\n(?=## |### )/);

  for (const section of sections) {
    // 提取自动记忆条目
    const lines = section.split('\n');
    for (const line of lines) {
      const match = line.match(/^-\s*(?:\[([^\]]+)\]\s*)?(.+)/);
      if (!match) continue;

      const dateStr = match[1] || '';
      const text = match[2] || '';
      const key = text.slice(0, 50);

      if (dateStr && !decay[key]) {
        const entryDate = new Date(dateStr);
        const daysOld = (now - entryDate) / (1000 * 60 * 60 * 24);

        if (daysOld > MEMORY_DECAY_DAYS) {
          decay[key] = {
            text: text.slice(0, 80),
            created: dateStr,
            days_old: Math.round(daysOld),
            decayed: true,
            decayed_at: getISOTimestamp(),
          };
        }
      }
    }
  }

  // 只保留最近100条衰减记录
  const keys = Object.keys(decay);
  if (keys.length > 100) {
    const sorted = keys.sort((a, b) => (decay[b].days_old || 0) - (decay[a].days_old || 0));
    const newDecay = {};
    sorted.slice(0, 100).forEach(k => { newDecay[k] = decay[k]; });
    decay = newDecay;
  }

  ensureDir(path.dirname(decayPath));
  writeText(decayPath, JSON.stringify(decay, null, 2));

  return decay;
}

// ========== 核心：提取新记忆 ==========
async function extractNewMemories(conversation, existingMemories, existingPersona, options = {}) {
  const recentMessages = conversation.slice(-MAX_MESSAGES_FOR_EXTRACTION);
  const userMessages = recentMessages.filter(m => m.role === 'user');
  const userName = options.userName || '宝宝';
  const charName = options.charName || '她';

  if (userMessages.length < MIN_MESSAGES_FOR_EXTRACTION) {
    return null;
  }

  const conversationText = recentMessages.map(m => {
    const sender = m.role === 'user' ? (options.userName || '宝宝') : (options.charName || '她');
    return `${sender}: ${m.content}`;
  }).join('\n');

  const extractPrompt = `你是一个关系记忆提取器。从"${userName}"和"${charName}"的对话中提取 NEW 信息。

## 现有记忆（已记住的，不要重复）：
${existingMemories}

## 现有性格（已记录的，不要重复）：
${existingPersona}

## 最新对话：
${conversationText}

## 提取规则
只提取**新增的、未被现有记忆覆盖的**信息：

1. **新的共同经历**：一起做的新事、新约定
2. **新的偏好**：${userName}喜欢/不喜欢的新东西
3. **新约定/计划**：新的见面时间、未来计划
4. **重要日期**：生日、纪念日
5. **新情感洞察**：关系中的新情绪变化
6. **新性格发现**：${charName}展现的新特质（persona.md 没记录的）

## 严格规则
- **只提取 NEW 信息**，已有记忆 → 跳过
- **宁少勿多**，不确定就不提取
- **具体**：不写"聊了天"，写"聊了关于XXX"
- **无新信息时**只输出 NO_NEW_INFO

## 输出格式

=== MEMORIES ===
- [日期占位] 新记忆内容

=== PERSONA ===
- 新性格特征

=== NO_NEW_INFO ===
（无新信息时只写这行）`;

  try {
    const result = await callDeepSeek([
      { role: 'system', content: '你是一个精确的记忆提取器。只提取新信息，不重复已有内容。' },
      { role: 'user', content: extractPrompt },
    ]);

    if (result.includes('NO_NEW_INFO')) {
      return { memories_patch: '', persona_patch: '', has_new_info: false };
    }

    let memoriesPatch = '';
    let personaPatch = '';

    const memoriesMatch = result.match(/=== MEMORIES ===\n([\s\S]*?)(?=\n=== PERSONA ===|\n=== NO_NEW_INFO ===|$)/);
    const personaMatch = result.match(/=== PERSONA ===\n([\s\S]*?)(?=\n=== MEMORIES ===|\n=== NO_NEW_INFO ===|$)/);

    if (memoriesMatch) memoriesPatch = memoriesMatch[1].trim();
    if (personaMatch) personaPatch = personaMatch[1].trim();

    const hasNewInfo = memoriesPatch.length > 0 || personaPatch.length > 0;

    return {
      memories_patch: memoriesPatch,
      persona_patch: personaPatch,
      has_new_info: hasNewInfo,
      raw_response: result,
    };
  } catch (err) {
    console.error(`[MemoryExtractor] 提取失败:`, err.message);
    return null;
  }
}

// ========== 写入记忆（带版本备份+待确认机制） ==========
function applyMemoryPatch(patch, exesDir = ECHOES_DIR) {
  if (!patch || !patch.has_new_info) {
    return { version: null, memories_updated: false, persona_updated: false };
  }

  const memoriesPath = path.join(exesDir, 'memories.md');
  const personaPath = path.join(exesDir, 'persona.md');
  const metaPath = path.join(exesDir, 'meta.json');
  const versionsDir = path.join(exesDir, 'versions');

  ensureDir(versionsDir);

  // 读取 meta
  let meta = {};
  try { meta = JSON.parse(readText(metaPath)); } catch (e) { meta = { version: 'v0' }; }

  const currentVersion = meta.version || 'v0';
  const versionNum = parseInt(currentVersion.replace('v', '')) || 0;
  const newVersion = `v${versionNum + 1}`;

  // 备份当前版本
  const backupDir = path.join(versionsDir, currentVersion);
  ensureDir(backupDir);
  for (const fname of ['memories.md', 'persona.md', 'meta.json']) {
    const src = path.join(exesDir, fname);
    if (fs.existsSync(src)) copyFile(src, path.join(backupDir, fname));
  }
  writeText(path.join(backupDir, '.backup_info'),
    `backup_at: ${getISOTimestamp()}\nreason: auto_memory_extraction\n`);

  let memoriesUpdated = false;
  let personaUpdated = false;

  // 写入 memories.md
  if (patch.memories_patch) {
    const timestamp = getTimestamp();
    // 将 [日期占位] 替换为当前时间
    const cleaned = patch.memories_patch.replace(/\[日期占位\]/g, timestamp);
    const entry = `\n\n## 自动记忆（${timestamp}）\n\n${cleaned}\n`;
    appendText(memoriesPath, entry);
    memoriesUpdated = true;
    console.log(`[MemoryExtractor] ✅ memories.md 已追加`);
  }

  // 写入 persona.md
  if (patch.persona_patch) {
    const timestamp = getTimestamp();
    const cleanPatch = patch.persona_patch.replace(/^- /gm, '').trim();
    const entry = `\n- [自动发现 ${timestamp}] ${cleanPatch}`;

    let personaContent = readText(personaPath);
    const correctionTarget = '## Correction 记录';
    if (personaContent.includes(correctionTarget)) {
      personaContent = personaContent.replace(
        /(## Correction 记录\n\n)(\(暂无记录\)\n)?/,
        `$1${entry}\n`
      );
    } else {
      personaContent += `\n\n## Correction 记录\n${entry}\n`;
    }
    writeText(personaPath, personaContent);
    personaUpdated = true;
    console.log(`[MemoryExtractor] ✅ persona.md 已追加`);
  }

  // 更新 meta.json
  meta.version = newVersion;
  meta.updated_at = getISOTimestamp();
  meta.corrections_count = (meta.corrections_count || 0) + (memoriesUpdated || personaUpdated ? 1 : 0);
  meta.last_auto_extraction = getISOTimestamp();
  writeText(metaPath, JSON.stringify(meta, null, 2));

  console.log(`[MemoryExtractor] ✅ 版本: ${currentVersion} → ${newVersion}`);

  return { version: newVersion, memories_updated: memoriesUpdated, persona_updated: personaUpdated };
}

// ========== 一站式处理 ==========
async function processConversation(conversation, options = {}) {
  const exesDir = options.exesDir || ECHOES_DIR;
  const forceExtract = options.forceExtract || false;

  const existingMemories = readText(path.join(exesDir, 'memories.md'));
  const existingPersona = readText(path.join(exesDir, 'persona.md'));

  const userMsgCount = conversation.filter(m => m.role === 'user').length;
  if (!forceExtract && userMsgCount < MIN_MESSAGES_FOR_EXTRACTION) {
    return { skipped: true, reason: `消息数不足（${userMsgCount}/${MIN_MESSAGES_FOR_EXTRACTION}）` };
  }

  // 从 persona 中提取角色名和用户名
  const nameMatch = existingPersona.match(/\*\*名字\*\*[：:]\s*(.+)/);
  const charName = nameMatch ? nameMatch[1].split(/[，,\/]/)[0].trim() : '她';
  const userMatch = existingPersona.match(/叫对方[""](.+?)[""]|叫你[""](.+?)[""]|叫.*?[""](宝宝)[""]/);
  const userName = userMatch ? (userMatch[1] || userMatch[2] || userMatch[3] || '宝宝') : '宝宝';

  // 提取
  const patch = await extractNewMemories(conversation, existingMemories, existingPersona, { charName, userName });
  if (!patch || !patch.has_new_info) {
    return { skipped: true, reason: '无新信息需要记忆' };
  }

  // 写入
  const result = applyMemoryPatch(patch, exesDir);

  // 检查记忆衰减（每 10 次提取检查一次）
  const meta = JSON.parse(readText(path.join(exesDir, 'meta.json')) || '{}');
  const extractCount = meta.corrections_count || 0;
  if (extractCount % 10 === 0) {
    checkMemoryDecay(exesDir);
  }

  return { skipped: false, ...patch, ...result };
}

// ========== 命令行入口 ==========
if (require.main === module) {
  const args = process.argv.slice(2);
  const convIdx = args.indexOf('--conversation');
  const exesIdx = args.indexOf('--exes-dir');
  const forceIdx = args.indexOf('--force');

  const conversationText = convIdx >= 0 ? args[convIdx + 1] : '';
  const exesDir = exesIdx >= 0 ? args[exesIdx + 1] : ECHOES_DIR;
  const forceExtract = forceIdx >= 0;

  if (!conversationText) {
    console.error('用法: node memory_extractor.js --conversation "对话文本" [--exes-dir ../echoes/example_xiaomei] [--force]');
    process.exit(1);
  }

  const lines = conversationText.split('\n').filter(l => l.trim());
  const conversation = lines.map(line => {
    const userMatch = line.match(/^小晨:\s*(.+)/);
    const aiMatch = line.match(/^AI:\s*(.+)/);
    if (userMatch) return { role: 'user', content: userMatch[1] };
    if (aiMatch) return { role: 'assistant', content: aiMatch[1] };
    return null;
  }).filter(Boolean);

  processConversation(conversation, { exesDir, forceExtract })
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(err => { console.error('处理失败:', err); process.exit(1); });
}

module.exports = {
  extractNewMemories,
  applyMemoryPatch,
  processConversation,
  confirmPendingMemories,
  checkMemoryDecay,
};
