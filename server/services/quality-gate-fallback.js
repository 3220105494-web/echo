function compact(value) {
  return String(value || '').replace(/\s|[，。！？、,.!?~～…"'“”‘’]/g, '');
}

function messageLength(value) {
  return [...String(value || '').replace(/[\t\r ]/g, '')].length;
}

function choose(pool, recentReplies) {
  const recent = new Set((recentReplies || []).map(compact));
  return pool.find(item => !recent.has(compact(item))) || pool[0];
}

function recoverCandidate(candidate, issues, recentReplies) {
  let text = String(candidate || '').trim();
  if ((issues || []).some(issue => /称呼回忆列举过多/.test(issue))) {
    const names = [...new Set(text.match(/学姐|姐姐|瓜包|小瓜|瓜瓜|小面包|小蛋糕|可爱包|早安包/g) || [])].slice(0, 3);
    if (names.length >= 2) text = `你叫过我${names.join('、')}`;
  }
  const repeatedIssue = (issues || []).find(issue => /连续重复开头“[^”]+”/.test(issue));
  const repeatedOpener = repeatedIssue && repeatedIssue.match(/连续重复开头“([^”]+)”/)?.[1];
  if (repeatedOpener && text.startsWith(repeatedOpener)) {
    text = text.slice(repeatedOpener.length).replace(/^[\s，,。！!]+/, '').trim();
  }
  const maximum = Number((issues || []).join(' ').match(/(?:上限|超过)(\d+)字/)?.[1] || 24);
  if (messageLength(text) > maximum && /^(?:当然)?我?记得(?:的|呀|啊)*[，,]?/.test(text)) {
    text = text.replace(/^(?:当然)?我?记得(?:的|呀|啊)*[，,]?/, '');
  }
  if (messageLength(text) > maximum) {
    const firstClause = text.split(/\n+|[。！!？?]/)[0].trim();
    if (messageLength(firstClause) >= 2 && messageLength(firstClause) <= maximum) {
      text = firstClause;
    }
  }
  const length = messageLength(text);
  const recent = new Set((recentReplies || []).map(compact));
  if (length >= 2 && length <= maximum && !recent.has(compact(text))) return text;
  return '';
}

function createQualityGateFallback({
  dialogueAct,
  userMessage,
  recentReplies = [],
  candidate = '',
  issues = [],
} = {}) {
  const recovered = recoverCandidate(candidate, issues, recentReplies);
  if (recovered) return recovered;
  const query = String(userMessage || '');
  if (dialogueAct === 'recall') {
    return choose(['等下，我再想想', '你说具体点，我怕记串', '我先想准了再说'], recentReplies);
  }
  if (dialogueAct === 'request' && /叫我|喊我/.test(query)) {
    return choose(['不叫', '你想得美', '少做梦', '才不要'], recentReplies);
  }
  if (dialogueAct === 'emotion') {
    return choose(['怎么啦', '我听着呢', '先抱一下'], recentReplies);
  }
  if (dialogueAct === 'followup') {
    return choose(['我重说下', '就刚说的呀', '等下，我换个说法'], recentReplies);
  }
  if (/养你|照顾你|罩着你/.test(query)) {
    return choose(['真的假的', '那你加油', '看你表现咯', '养得起吗'], recentReplies);
  }
  return choose(['等下，我重说', '我想下怎么说', '嗯，等下'], recentReplies);
}

module.exports = { createQualityGateFallback };
