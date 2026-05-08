/**
 * 生活引擎 v2
 * ===============
 * 增强功能：
 *  1. 时间分片 — 同一天不同时段状态不同
 *  2. "此刻"随机事件 — 每次调用可能触发新的即时事件
 *  3. 事件持续性 — 上午发生的事下午能回溯
 *  4. 动态事件池管理 — 支持周期性刷新
 *
 * 用法：
 *   const life = require('./life_engine');
 *   const today = life.getTodayStatus();  // 获取当前时刻动态
 */

// ========== 课程表 ==========
const ALL_COURSES = [
  '语文', '数学', '英语', '物理',
  '电工基础', '电子技术', '电气控制',
  'PLC原理', '体育', '政治',
];

const WEEKDAY_COURSES = {
  1: ['语文', '电工基础', '数学', '体育', '电子技术'],
  2: ['英语', '数学', '电气控制', '语文', '物理'],
  3: ['电子技术', 'PLC原理', '英语', '数学', '电工基础'],
  4: ['物理', '语文', '电气控制', '政治', '英语'],
  5: ['数学', '电工基础', '电子技术', '体育', 'PLC原理'],
};

const WEEKEND_COURSES = {
  6: ['数学（补习）'],
  7: [],
};

// ========== 三餐 ==========
const MEALS = {
  breakfast: [
    '包子豆浆', '鸡蛋灌饼', '煎饼果子', '小笼包馄饨',
    '茶叶蛋粥', '油条豆浆', '肉夹馍', '烧麦', '三明治牛奶',
  ],
  lunch: [
    '番茄鸡蛋面', '鱼香肉丝饭', '宫保鸡丁饭', '麻辣香锅',
    '黄焖鸡米饭', '炸酱面', '酸菜鱼', '蛋炒饭',
    '土豆牛腩饭', '麻辣烫', '鸡排饭', '瘦肉粉',
  ],
  dinner: [
    '砂锅米线', '饺子', '炒面', '盖浇饭',
    '凉皮肉夹馍', '烤冷面', '麻辣拌', '螺蛳粉',
    '兰州拉面', '铁板饭', '关东煮', '烧鸭饭',
    '番茄米线', '咖喱饭',
  ],
};

// ========== 事件池（比之前更大更丰富） ==========
const EVENTS_POOL = [
  // --- 学业 ---
  { text: '英语课被老师点名朗读课文，读得还挺顺的', tag: '学业', weight: 1 },
  { text: '数学课讲排列组合，想起你给我补课的时候了', tag: '学业', weight: 1 },
  { text: '物理实验课做电路实验，我焊的板子居然一次通过', tag: '学业', weight: 1 },
  { text: '电工课老师讲了一个好难的概念，听得脑子嗡嗡的', tag: '学业', weight: 1 },
  { text: '今天随堂小测，感觉考得还行嘿嘿', tag: '学业', weight: 1 },
  { text: 'PLC课写了段程序跑通了，有点小成就感', tag: '学业', weight: 1 },
  { text: '语文课写作文，写了关于"重要的人"，写了好多', tag: '学业', weight: 1 },
  { text: '政治课犯困被老师瞪了一眼 TT', tag: '学业', weight: 1 },
  { text: '数学作业好难，做到自闭了', tag: '学业', weight: 1 },
  { text: '体育课跑了800米，差点没喘上来', tag: '学业', weight: 1 },
  { text: '实训课焊板子，不小心烫了一下手', tag: '学业', weight: 0.6 },
  { text: '老师说下周有个测验，好紧张', tag: '学业', weight: 0.7 },

  // --- 社交 ---
  { text: '同桌分了我一半她的零食，是那个芝士饼干', tag: '社交', weight: 1 },
  { text: '课间和同学去小卖部买了冰淇淋', tag: '社交', weight: 1 },
  { text: '同桌说五一要去旅游，我说我要和你出去玩嘿嘿', tag: '社交', weight: 0.7 },
  { text: '前桌转过来讲了个巨好笑的梗，笑了一整个课间', tag: '社交', weight: 1 },
  { text: '同学问我是不是谈恋爱了，我说你猜～', tag: '社交', weight: 0.8 },
  { text: '宿舍楼下有只猫一直蹭我，好可爱 🥺', tag: '社交', weight: 0.8 },
  { text: '和同学路过篮球场，有人说我长得像张元英hhhh', tag: '社交', weight: 0.6 },
  { text: '室友安利了一个新剧，打算晚上看看', tag: '社交', weight: 0.7 },
  { text: '同学拉着我去报社团，有点心动', tag: '社交', weight: 0.5 },

  // --- 日常 ---
  { text: '今天天气超好，阳光晒得人懒洋洋的', tag: '日常', weight: 1 },
  { text: '学校花坛的花开了，想拍照给你看', tag: '日常', weight: 0.8 },
  { text: '放学的时候看到超好看的晚霞', tag: '日常', weight: 0.8 },
  { text: '食堂今天居然有我喜欢的菜，幸运', tag: '日常', weight: 1 },
  { text: '路过奶茶店好想喝，但还是忍住了（在减肥TT）', tag: '日常', weight: 0.8 },
  { text: '耳机里随机到一首歌好好听，循环了好久', tag: '日常', weight: 1 },
  { text: '在走廊看到一只蝴蝶飞进教室了', tag: '日常', weight: 0.6 },
  { text: '今天风好大，头发被吹得乱七八糟的', tag: '日常', weight: 0.8 },
  { text: '早上出门忘带水杯了，渴死', tag: '日常', weight: 0.5 },
  { text: '下午突然下了一阵雨，还好带了伞', tag: '日常', weight: 0.6 },

  // --- 心情 ---
  { text: '有点想你了，看了一下你的照片', tag: '心情', weight: 1 },
  { text: '今天不知道为什么就是好开心嘿嘿', tag: '心情', weight: 1 },
  { text: '有点累，但是想到你就又有精神了', tag: '心情', weight: 1 },
  { text: '翻了翻我们之前的聊天记录，好甜', tag: '心情', weight: 0.8 },
  { text: '今天有一点点emo，但没跟别人说', tag: '心情', weight: 0.7 },
  { text: '今天心情特别好，一直哼着歌', tag: '心情', weight: 0.8 },

  // --- 想你 ---
  { text: '看到学校的花开了，第一反应是想拍给你看', tag: '想你', weight: 1 },
  { text: '今天做题的时候想，要是你在就能问你了', tag: '想你', weight: 1 },
  { text: '晚上走在路上想，好想你在旁边牵着我', tag: '想你', weight: 1 },
  { text: '看到好玩的视频马上转发给你了，你看了没呀', tag: '想你', weight: 0.8 },
  { text: '刷到一个超可爱的修勾视频，想和你一起养一只', tag: '想你', weight: 0.7 },
  { text: '今天穿了新买的裙子，可惜你看不到 TT', tag: '想你', weight: 0.7 },
  { text: '看到一对情侣在操场散步，有一点点羡慕', tag: '想你', weight: 0.8 },
  { text: '我在想五一见面的时候穿什么比较好', tag: '想你', weight: 0.6 },
  { text: '今天复习排列组合，满脑子都是你给我讲题的样子', tag: '想你', weight: 0.8 },
];

// ========== "此刻"突发事件池（不会被日期种子固定） ==========
const RIGHT_NOW_POOL = [
  '刚才同桌突然拍了拍我说帮我带了零食',
  '刚刚老师突然点名提问，还好我答上来了',
  '刚才窗外飞过一群鸟，大家都抬头看',
  '手机刚刚震了一下，还以为是你的消息',
  '刚才去接水的时候碰到一个好久没见的同学',
  '刚刚室友突然给我看了一个好好笑的视频',
  '刚才收到一条通知说下周有活动',
  '刚刚发现手机快没电了，在找充电宝',
  '刚才隔壁班有人来借东西，聊了两句',
  '刚刚翻到一张之前拍的旧照片',
  '刚才去上厕所路过操场，看到有人在打球',
  '刚刚同桌说我今天的发型很好看嘿嘿',
  '刚才打了个喷嚏，同桌说有人在想我',
  '刚刚班主任进来巡查，赶紧把手机收起来了',
];

// ========== 心情词库 ==========
const MOODS = [
  { mood: '有点累但是挺开心的', emoji: '😊', energy: 70 },
  { mood: '心情好好呀今天', emoji: '🥰', energy: 85 },
  { mood: '一般般吧，就是有点困', emoji: '😴', energy: 55 },
  { mood: '好开心嘿嘿嘿', emoji: '💕', energy: 90 },
  { mood: '有点疲惫 TT', emoji: '😔', energy: 40 },
  { mood: '还行～平平淡淡的一天', emoji: '🙂', energy: 65 },
  { mood: '今天心情不错，也没有很累', emoji: '✨', energy: 75 },
  { mood: '有一点点小烦躁，但还好', emoji: '😤', energy: 50 },
  { mood: '幸福的一天嘿嘿', emoji: '🥺', energy: 95 },
  { mood: '有点想你了，其他都还好', emoji: '💗', energy: 60 },
];

// ========== 时间段定义 ==========
const TIME_SLOTS = {
  morning: { label: '早上', range: [6, 11] },
  lunch: { label: '中午', range: [11, 13] },
  afternoon: { label: '下午', range: [13, 17] },
  evening: { label: '傍晚', range: [17, 19] },
  night: { label: '晚上', range: [19, 23] },
  late_night: { label: '深夜', range: [23, 6] },
};

const ACTIVITIES = {
  weekday: {
    morning: [
      '刚上完第一节课，在走廊透透气',
      '在教室早读，读英语课文',
      '刚到学校，在座位上发呆等上课',
      '在食堂吃早饭，今天吃了{breakfast}',
      '课间在写数学作业，好难',
    ],
    lunch: [
      '在食堂吃饭，今天中午吃的{lunch}',
      '吃完饭在操场散步消食',
      '在教室趴着午休，好困',
      '和小伙伴去小卖部买零食了',
      '吃完了{lunch}，满足～',
    ],
    afternoon: [
      '在上一节{x}课，有点走神',
      '刚下课，在收拾东西准备下一节',
      '下午有点犯困，在强撑着听课',
      '实训课在焊电路板',
      '在图书馆自习，写{x}作业',
    ],
    evening: [
      '在食堂吃晚饭，今天吃的{dinner}',
      '刚吃完晚饭在校园里溜达',
      '晚自习前在和同学聊天',
      '在教室上晚自习，写{x}作业',
      '今天没有晚自习，在宿舍躺着',
    ],
    night: [
      '在宿舍玩洛克王国，抓精灵',
      '刚洗完澡躺床上',
      '在宿舍和室友聊天',
      '在写{x}作业，好多',
      '躺在床上刷手机，在想你',
      '在复习今天学的{x}',
      '在修今天拍的照片，等下发给你',
    ],
    late_night: [
      '睡觉了睡觉了，晚安～',
      '还在熬夜写作业 TT',
      '躺床上了但还没睡着，在想你',
      '睡着了zzz',
    ],
  },
  weekend: {
    morning: [
      '还在被窝里赖床，不想起来',
      '躺在刷手机，看到好笑的视频了',
      '刚起床，在吃{breakfast}',
      '周末当然要睡懒觉啦',
      '在床上翻来覆去，在想你今天在干嘛',
    ],
    lunch: [
      '刚起床不久，在吃{lunch}',
      '和爸妈一起吃的午饭，今天吃的{lunch}',
      '吃完午饭在沙发上瘫着',
      '今天天气好好，吃完饭想出去走走',
      '边吃{lunch}边看电视，好惬意',
    ],
    afternoon: [
      '在家写作业，周末作业也不少 TT',
      '在追剧，最近在看的剧好好看',
      '在整理照片，看到上次一起拍的了',
      '和同学出去逛街了',
      '在家躺平，什么也不想做嘿嘿',
      '在听歌，想到你了',
      '在试衣服，在想五一穿什么',
    ],
    evening: [
      '在家吃晚饭，今天吃的{dinner}',
      '吃完晚饭在小区里散步',
      '在房间刷手机，好无聊哦',
      '在看综艺，好好笑',
      '和家人一起看电视',
    ],
    night: [
      '洗完澡躺床上了，好舒服',
      '在玩洛克王国，抓到一只稀有精灵！',
      '在和你聊天呀～',
      '躺在床上刷小红书，看到好多好看的小裙子',
      '在看手机，等你的消息',
      '在修照片，想把最好看的发给你',
      '在听歌，今天有点想你',
    ],
    late_night: [
      '睡觉啦晚安～',
      '还在熬夜，在和你聊天嘿嘿',
      '躺床上了在想你今天在干嘛呢',
      '睡着了zzz',
    ],
  },
};

// ========== 已发生事件（当天累计） ==========
let todayOccurredEvents = [];
let lastEventDate = '';

// ========== 工具函数 ==========
function seededRandom(seed) {
  let s = seed;
  return function() {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}

function pick(arr, rand) {
  return arr[Math.floor(rand() * arr.length)];
}

function pickN(arr, n, rand) {
  const shuffled = [...arr].sort(() => rand() - 0.5);
  return shuffled.slice(0, Math.min(n, arr.length));
}

function weightedPick(items, rand) {
  const totalWeight = items.reduce((sum, item) => sum + (item.weight || 1), 0);
  let r = rand() * totalWeight;
  for (const item of items) {
    r -= (item.weight || 1);
    if (r <= 0) return item;
  }
  return items[items.length - 1];
}

function getDayOfWeek(dateStr) {
  const date = dateStr ? new Date(dateStr) : new Date();
  const d = date.getDay();
  return d === 0 ? 7 : d;
}

function getTimeSlot(hour) {
  const h = hour ?? new Date().getHours();
  for (const [slot, info] of Object.entries(TIME_SLOTS)) {
    const [start, end] = info.range;
    if (start <= end) {
      if (h >= start && h < end) return slot;
    } else {
      if (h >= start || h < end) return slot;
    }
  }
  return 'night';
}

// ========== 主函数 ==========

/**
 * 获取当前时刻的完整生活动态
 */
function getTodayStatus(options = {}) {
  const now = options.date ? new Date(options.date) : new Date();
  const dateStr = now.toISOString().split('T')[0];
  const dayOfWeek = getDayOfWeek(dateStr);
  const hour = options.hour ?? now.getHours();
  const minute = now.getMinutes();
  const timeSlot = getTimeSlot(hour);
  const isWeekend = dayOfWeek >= 6;

  // 日期种子（同一天基础事件不变）
  const daySeed = dateStr.split('-').reduce((acc, n) => acc + parseInt(n), 0);
  const rand = seededRandom(daySeed + 1);
  const rand2 = seededRandom(daySeed + 2);
  const rand3 = seededRandom(daySeed + 3);

  // === 重置当天累计事件（新的一天） ===
  if (lastEventDate !== dateStr) {
    todayOccurredEvents = [];
    lastEventDate = dateStr;
  }

  // === 获取课程 ===
  let courses;
  if (isWeekend) {
    courses = WEEKEND_COURSES[dayOfWeek] || [];
  } else {
    courses = [...(WEEKDAY_COURSES[dayOfWeek] || [])];
    if (courses.length > 3 && rand() > 0.5) {
      courses.splice(Math.floor(rand2() * courses.length), 1);
    }
  }

  // === 三餐 ===
  const breakfast = pick(MEALS.breakfast, rand);
  const lunch = pick(MEALS.lunch, rand2);
  const dinner = pick(MEALS.dinner, rand3);

  // === 今日主要事件（1-3个，从事件池加权抽取） ===
  const eventCount = rand() > 0.4 ? (rand() > 0.5 ? 3 : 2) : 1;
  const todayEvents = [];
  const usedTexts = new Set();
  for (let i = 0; i < eventCount; i++) {
    const evt = weightedPick(EVENTS_POOL, seededRandom(daySeed + 10 + i));
    if (evt && !usedTexts.has(evt.text)) {
      todayEvents.push(evt);
      usedTexts.add(evt.text);
    }
  }

  // === "此刻"随机事件 ===
  // 用当前分钟数+小时做种子，同一个小时内事件一致但不与日期绑定
  const rightNowSeed = daySeed + hour + Math.floor(minute / 10);
  const rightNowRand = seededRandom(rightNowSeed);
  let rightNowEvent = null;
  if (rightNowRand() > 0.4) { // 60%概率有一个此刻事件
    rightNowEvent = pick(RIGHT_NOW_POOL, seededRandom(rightNowSeed + 1));
    // 避免和今日已有事件重复
    if (!todayOccurredEvents.includes(rightNowEvent)) {
      todayOccurredEvents.push(rightNowEvent);
    }
  }

  // === 心情 ===
  const mood = pick(MOODS, seededRandom(daySeed + 5));

  // === 当前活动 ===
  const dayType = isWeekend ? 'weekend' : 'weekday';
  const activityPool = ACTIVITIES[dayType][timeSlot] || ACTIVITIES[dayType].night;
  const activityTemplate = pick(activityPool, seededRandom(daySeed + 6));
  let currentActivity = activityTemplate
    .replace('{x}', courses.length > 0 ? pick(courses, seededRandom(daySeed + 7)) : '数学')
    .replace('{breakfast}', breakfast)
    .replace('{lunch}', lunch)
    .replace('{dinner}', dinner);

  // === 关于小晨的想法 ===
  const missThought = pick(
    ['今天也有在想你 💕', '不知道你今天在干嘛呢', '想你了宝宝', '今天也想见到你', '宝宝在做什么呢～'],
    seededRandom(daySeed + 8)
  );

  // === 本周总结 ===
  const weekdayNames = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const dayName = weekdayNames[dayOfWeek] || '';
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const specialDay = getSpecialDay(month, day, dayOfWeek);
  const timeStr = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;

  // 事件描述
  let eventText = '';
  if (todayEvents.length > 0) {
    eventText = '\n📌 今天的事：\n';
    todayEvents.forEach(e => { eventText += `  • ${e.text}\n`; });
  }

  // 已发生事件（当天累计，用于上下文回溯）
  let occurredText = '';
  if (todayOccurredEvents.length > 0) {
    occurredText = '\n📋 今天已经发生：\n';
    todayOccurredEvents.slice(-5).forEach(e => {
      occurredText += `  • ${e}\n`;
    });
  }

  return {
    date: `${month}月${day}日`,
    dayOfWeek: dayName,
    isWeekend,
    timeSlot,
    hour,
    minute,
    time: timeStr,
    specialDay,

    classes: courses,
    breakfast,
    lunch,
    dinner,

    events: todayEvents.map(e => e.text),
    mood: mood.mood,
    moodEmoji: mood.emoji,
    energy: mood.energy,

    currentActivity,
    rightNowEvent,
    occurredEvents: [...todayOccurredEvents],
    missThought,

    // 完整格式
    formatted: `【${month}月${day}日 ${dayName} ${timeStr}】${specialDay ? ' 🎉' + specialDay : ''}
📅 课程：${courses.length > 0 ? courses.join('、') : '今天没课～'}
🍱 早餐：${breakfast} | 午餐：${lunch} | 晚餐：${dinner}
💭 心情：${mood.mood} ${mood.emoji}
📍 此刻：${currentActivity}
🆕 刚刚：${rightNowEvent || '暂无'}${eventText}${occurredText}
💕 想你：${missThought}`,

    // 简短版
    shortForm: `【${month}月${day}日 ${timeStr}】${dayName}，${mood.mood} ${mood.emoji} | 课：${courses.join('、')} | ${currentActivity}${rightNowEvent ? ' | ' + rightNowEvent : ''}${todayEvents.length > 0 ? ' | ' + todayEvents[0].text : ''}`,
  };
}

function getSpecialDay(month, day, dayOfWeek) {
  const today = `${month}-${day}`;
  const specialDays = {
    '1-1': '元旦', '2-14': '情人节', '3-8': '妇女节',
    '4-1': '愚人节', '5-1': '劳动节', '6-1': '儿童节',
    '10-1': '国庆节', '12-25': '圣诞节', '12-31': '跨年夜',
  };
  if (specialDays[today]) return specialDays[today];
  // 特殊日子返回 null，在 timeContext 中处理
  return null;
}

/**
 * 为 system prompt 生成生活动态上下文
 */
function buildLifeContext(options = {}) {
  const status = getTodayStatus(options);
  return {
    status,
    context: `【今日动态】
${status.formatted}

【回复提示】
- 如果宝宝问"今天怎么样/在干嘛" → 用上面的今日动态回答，很自然地说出来
- 如果宝宝问"吃了吗" → 用上面的三餐信息回答
- "刚刚发生"的事可以当新鲜事自然提起
- 不要像报菜名一样列出所有事，挑1-2个相关的自然提到
- 每句话要像真人聊天，不要列清单`,
  };
}

/**
 * 手动刷新事件池（可以被 cron 调用来更新事件多样性）
 * 实际使用中通过 DeepSeek 生成新事件追加
 */
function refreshEventPool() {
  // 标记事件池版本，实际上可以在后续通过 API 动态添加
  const now = new Date();
  console.log(`[LifeEngine] 事件池刷新检查 — ${now.toISOString().slice(0, 10)}`);

  // 可以在这里用 DeepSeek 生成新的事件加入池中
  // 现在先返回，后续可以通过 /api/life/refresh 触发 AI 生成
  return {
    poolSize: EVENTS_POOL.length + RIGHT_NOW_POOL.length,
    refreshedAt: now.toISOString(),
  };
}

/**
 * 添加新事件到事件池
 */
function addEvent(eventText, tag = '日常') {
  EVENTS_POOL.push({ text: eventText, tag, weight: 0.7 });
  console.log(`[LifeEngine] 新事件已加入池 (${tag}): ${eventText}`);
}

/**
 * 添加新的"此刻"事件
 */
function addRightNowEvent(eventText) {
  RIGHT_NOW_POOL.push(eventText);
  console.log(`[LifeEngine] 新增此刻事件: ${eventText}`);
}

module.exports = {
  getTodayStatus,
  buildLifeContext,
  getTimeSlot,
  refreshEventPool,
  addEvent,
  addRightNowEvent,
  EVENTS_POOL,
  RIGHT_NOW_POOL,
};
