function createReplyQualityPolicy({
  loadLanguageFingerprint = () => null,
  loadStyleRuntime = () => ({}),
  detectStyleCardKey = () => 'calm',
  isMemoryRecallQuery = () => false,
  isLiveNicknameRequest = () => false,
  isCurrentNicknameQuestion = () => false,
  random = Math.random,
} = {}) {
  function evaluate(slug, query, mood, reply, options = {}) {
    const profile = loadLanguageFingerprint(slug);
    const text = String(reply || '').trim();
    if (!profile || !text) {
      return { pass: true, reasons: [], target: null };
    }
    const queryText = String(query || '').trim();
    const recall = Boolean(options.memoryLocked || isMemoryRecallQuery(queryText));
    if (recall) {
      const compact = text.replace(/\s/g, '');
      const length = [...compact].length;
      const maximum = 24;
      const reasons = [];
      const nicknameRecall = /怎么叫你|叫过你|给你.{0,3}(?:称呼|外号|昵称)|(?:称呼|外号|昵称).{0,3}(?:什么|哪些)/.test(queryText);
      const nicknameMatches = nicknameRecall
        ? [...new Set(text.match(/学姐|姐姐|瓜包|小瓜|瓜瓜|小面包|小蛋糕|可爱包|早安包/g) || [])]
        : [];
      if (length > maximum) reasons.push(`回忆回复${length}字，上限${maximum}字`);
      if (nicknameMatches.length > 3) reasons.push('称呼回忆列举过多');
      if ((text.match(/…|\.{3,}/g) || []).length > 1) reasons.push('回忆回复省略号过多');
      return { pass: reasons.length === 0, reasons, target: [8, maximum], key: 'memory' };
    }
    const key = detectStyleCardKey(query, mood);
    const card = profile.cards[key] || profile.cards.calm;
    if (!card) return { pass: true, reasons: [], target: null };

    const limits = profile.fingerprint.runtime_limits || {};
    const compact = text.replace(/\s/g, '');
    const length = [...compact].length;
    const displayLength = [...text.replace(/[\t\r ]/g, '')].length;
    const ellipsisCount = (text.match(/…|\.{3,}/g) || []).length;
    const waveCount = (text.match(/[～~]/g) || []).length;
    const emojiCount = (text.match(/\p{Extended_Pictographic}/gu) || []).length;
    const opener = [...compact].slice(0, Math.min(4, [...compact].length)).join('');
    const styleRuntime = loadStyleRuntime(slug);
    const recentOpeners = options.ignoreRecentOpeners
      ? []
      : (styleRuntime.recent_openers || []).slice(-3);
    const recentExactReplies = options.ignoreRecentOpeners
      ? []
      : (styleRuntime.recent_exact_replies || []).slice(-8);
    const globalHardCap = Number(limits.hard_soft_cap_chars || 24);
    const targetMaximum = Number(card.target_chars?.[1] || 14);
    const hardCap = Math.min(
      globalHardCap,
      Math.max(targetMaximum, Number(card.soft_max_chars || 14) + 2),
    );
    const reasons = [];
    const emotionalVocalization = /^(?:呜+|呜呜|哭+|嘤+|qaq|t+t+)[！!。.]?$/i.test(queryText);
    const casualSupportOffer = /(?:我|学弟|弟弟).{0,4}(?:养你|照顾你|罩着你)|(?:可以|能不能).{0,5}(?:养你|照顾你)/.test(queryText);
    const explicitRolePlay = /play|主人|宠物|小狗|狗狗|奴隶|主仆|调教/i.test(queryText);
    const casualAffectionTest = /喜欢我吗|想不想我|爱不爱我|当你男朋友|当你女朋友|和我在一起/.test(queryText);
    if (length > hardCap) reasons.push(`长度${length}字，当前硬上限${hardCap}字`);
    if (/结婚|领证/.test(String(query)) && !isMemoryRecallQuery(query) && length > 10) reasons.push('随口关系试探回复超过10字');
    if (ellipsisCount > Number(limits.max_ellipsis_per_message ?? 1)) reasons.push('省略号过多');
    if (waveCount > Number(limits.max_wave_per_message ?? 1)) reasons.push('波浪号过多');
    if (emojiCount > 1) reasons.push('emoji过多');
    if (opener.length >= 2 && recentOpeners.includes(opener)) reasons.push(`连续重复开头“${opener}”`);
    if (recentExactReplies.includes(compact)) reasons.push('近期回复原样重复');
    if (emotionalVocalization && /共情|情绪价值|理解你的感受|作为(?:一个)?AI/.test(text)) reasons.push('用分析术语回应情绪声，语义不自然');
    if (casualSupportOffer && !explicitRolePlay && /奇怪的play|边界感|越界|冒犯/.test(text)) reasons.push('把普通照顾邀约误判为角色扮演或越界');
    if (casualSupportOffer && !explicitRolePlay && length > 10) reasons.push('普通照顾邀约回复超过10字');
    if (casualSupportOffer && !explicitRolePlay && ellipsisCount > 0) reasons.push('普通照顾邀约不使用省略号');
    if (casualAffectionTest && displayLength > 14) reasons.push('随口感情试探回复超过14字');
    if (casualAffectionTest && /边界感|越界|冒犯/.test(text)) reasons.push('用分析式边界词回应随口感情试探');
    if (casualAffectionTest && /说什么|什么意思|没听懂|啥意思/.test(text)) reasons.push('对明确感情试探装作没听懂');
    if (isLiveNicknameRequest(queryText) && (/我最常叫你|也叫过|还试着叫过|平时叫你/.test(text)
        || (text.match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 3)) {
      reasons.push('把当下称呼请求回答成历史称呼清单');
    }
    if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText) && /什么说法|什么意思|没听懂|为什么|叫啥|喊啥/.test(text)) {
      reasons.push('对明确的特殊称呼要求装作没听懂');
    }
    if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText)
        && (length > 8 || /奇怪的play|边界感|越界|冒犯/.test(text))) {
      reasons.push('特殊称呼回应过长或在解释边界');
    }
    if (isCurrentNicknameQuestion(queryText) && (text.match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 2) {
      reasons.push('当前称呼问题列出了多个历史称呼');
    }
    let target = card.target_chars || limits.default_target_chars || [4, 14];
    if (emotionalVocalization) target = [1, 8];
    if (casualSupportOffer && !explicitRolePlay) target = [2, 10];
    if (isLiveNicknameRequest(queryText)) target = [1, 8];
    if (isCurrentNicknameQuestion(queryText)) target = [1, 6];
    return { pass: reasons.length === 0, reasons, target, key };
  }

  function semanticFallback(slug, query, reply, history = []) {
    const queryText = String(query || '').trim();
    const recentExact = new Set((loadStyleRuntime(slug).recent_exact_replies || []).slice(-6));
    const choose = pool => {
      const available = pool.filter(item => !recentExact.has(item.replace(/\s/g, '')));
      const choices = available.length ? available : pool;
      return choices[Math.floor(random() * choices.length)];
    };
    const replyText = String(reply || '');
    if (isLiveNicknameRequest(queryText) && (/我最常叫你|也叫过|还试着叫过|平时叫你/.test(replyText)
        || (replyText.match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 3)) {
      return choose(['不叫', '你想得美', '少做梦', '不要']);
    }
    if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText) && /什么说法|什么意思|没听懂|为什么|叫啥|喊啥/.test(replyText)) {
      return choose(['不叫', '你想得美', '少做梦', '不要']);
    }
    if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText)
        && ([...replyText.replace(/\s/g, '')].length > 8 || /奇怪的play|边界感|越界|冒犯/.test(replyText))) {
      return choose(['不叫', '你想得美', '少做梦', '不要']);
    }
    if (isCurrentNicknameQuestion(queryText) && (replyText.match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 2) {
      return choose(['学弟啊', '叫学弟', '弟弟']);
    }
    if (/^(?:呜+|呜呜|哭+|嘤+|qaq|t+t+)[！!。.]?$/i.test(queryText)
        && /共情|情绪价值|理解你的感受|作为(?:一个)?AI/.test(replyText)) {
      return choose(['咋啦', '怎么啦', '别哭呀', '又咋啦']);
    }
    const casualSupportOffer = /(?:我|学弟|弟弟).{0,4}(?:养你|照顾你|罩着你)|(?:可以|能不能).{0,5}(?:养你|照顾你)/.test(queryText);
    const explicitRolePlay = /play|主人|宠物|小狗|狗狗|奴隶|主仆|调教/i.test(queryText);
    if (casualSupportOffer && !explicitRolePlay && /奇怪的play|边界感|越界|冒犯|…|\.{3,}/.test(replyText)) {
      return choose(['真的假的', '看你表现咯', '你先养好自己', '那我考虑下']);
    }
    if (casualSupportOffer && !explicitRolePlay && [...replyText.replace(/\s/g, '')].length > 10) {
      return choose(['养得起吗', '看你表现咯', '真的假的', '你先养好自己']);
    }
    const casualAffectionTest = /喜欢我吗|想不想我|爱不爱我|当你男朋友|当你女朋友|和我在一起/.test(queryText);
    if (casualAffectionTest && (/边界感|越界|冒犯|说什么|什么意思|没听懂|啥意思/.test(replyText)
        || [...replyText.replace(/\s/g, '')].length > 14)) {
      return choose(['你猜呀', '再看看咯', '我考虑下', '想得美']);
    }
    const lastAssistant = [...(Array.isArray(history) ? history : [])].reverse().find(item => item?.role === 'assistant');
    if (/^(?:那咋了|然后呢|所以呢|什么意思|啥意思|什么劫|咋了)[？?。.]?$/.test(queryText)
        && lastAssistant && /菜就多练|太共情了/.test(replyText)) {
      return choose(['就刚说的呀', '你接着说', '我听着呢']);
    }
    return reply;
  }

  return { evaluate, semanticFallback };
}

module.exports = { createReplyQualityPolicy };
