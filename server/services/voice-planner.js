function createVoicePlanner({
  readMeta = () => ({}),
  getMood = () => 'gentle',
  normalizePunctuation = value => value,
  compactFastText = value => value,
  random = Math.random,
} = {}) {
  function detectMood(text, slug) {
    const value = String(text || '');
    if (/我服了|无语|又来|你整天|烦死|别闹|够了/.test(value)) return 'annoyed';
    if (/想得美|逗你|骗你的|才不要|偏不|就不告诉你/.test(value)) return 'playful';
    if (/累死|好累|困死|好困|瘫着|刚下班|没力气/.test(value)) return 'tired';
    if (/感动|谢谢|心软|抱抱|记住|珍惜/.test(value)) return 'moved';
    if (/委屈|难过|伤心|哭|心疼|不开心|不要丢下/.test(value)) return 'sad';
    if (/害羞|脸红|讨厌啦|别看|不好意思/.test(value)) return 'shy';
    if (/生气|哼|烦|讨厌你|不理你/.test(value)) return 'angry';
    if (/哈哈|嘿嘿|开心|好呀|喜欢|宝宝|想你|爱你/.test(value)) return 'coquettish';
    if (/真的吗|真的假的|啊\?|啊？|怎么会|为什么呀/.test(value)) return 'surprised';
    try {
      return slug && getMood(slug) || 'gentle';
    } catch (error) {
      return 'gentle';
    }
  }

  function addNaturalPauses(text, mood, slug) {
    let next = String(text || '').replace(/\s+/g, ' ').trim();
    if (!next) return next;
    const meta = readMeta(slug);
    const subtle = meta.voice_profile?.pause_style === 'subtle';
    next = next
      .replace(/([。！？!?])(?=\S)/g, '$1 ')
      .replace(/，/g, random() < (subtle ? 0.22 : 0.45) ? '， ' : '，');
    if (!subtle && /^(sad|worried|moved)$/.test(mood) && !/^(嗯|唔|那个|就是)/.test(next)) {
      next = (mood === 'moved' ? '嗯……' : '唔……') + next;
    } else if (!subtle && mood === 'shy' && random() < 0.55 && !/^嗯/.test(next)) {
      next = '嗯……' + next;
    } else if (!subtle && !meta.strict_grounding && mood === 'coquettish' && random() < 0.45 && !/^宝宝/.test(next)) {
      next = '宝宝，' + next;
    }
    if (!subtle && /^(sad|worried|moved|shy)$/.test(mood)) {
      next = next.replace(/。/g, random() < 0.5 ? '…' : '。');
    }
    return normalizePunctuation(next);
  }

  function build(text, slug) {
    const mood = detectMood(text, slug);
    const meta = readMeta(slug);
    const baseInstruct = meta.voice_profile?.base_instruct
      || '保持参考音频中的自然声线，像真实聊天一样表达，避免播音腔';
    const instructions = {
      happy: '开心、轻快、带笑意，语速略快，句尾自然上扬',
      excited: '兴奋、明亮、活泼，保留自然停顿',
      playful: '调皮一点，像故意逗熟人，短句有轻微得意感',
      coquettish: '亲近、柔和、带一点撒娇感，声音稍软',
      shy: '害羞、轻声、略带停顿，亲近但不夸张',
      tender: '温柔、耐心，像在认真照顾熟悉的人',
      moved: '感动、柔和、稍微慢一点，中间有轻微停顿',
      sad: '低落、慢一点，停顿更多但不夸张',
      worried: '担心、轻声、语速略慢，像认真关心对方',
      tired: '有一点疲惫和松弛，像刚忙完随口回复',
      annoyed: '轻微不耐烦，短促一点，带一点嘴硬，不要真凶',
      angry: '生气、不耐烦，短句更明显，但不要表演化',
      embarrassed: '有点尴尬和躲闪，轻声，停顿短',
      confused: '带一点疑惑和自然反问，句尾轻微上扬',
      surprised: '起音稍亮，有一下真实的惊讶，随后放松',
      relieved: '像松了一口气，语气轻松、柔和',
      relaxed: '放松、慵懒一点，像闲聊时随口说',
      gentle: '自然、温和，像真人聊天',
    };
    return {
      mood,
      text: slug === 'guabao'
        ? addNaturalPauses(text, mood, slug).replace(/[。.]$/u, '').replace(/\s*\n+\s*/g, '，')
        : addNaturalPauses(text, mood, slug),
      instruct: `${baseInstruct}；${instructions[mood] || instructions.gentle}`,
    };
  }

  function buildFast(text, slug) {
    const mood = detectMood(text, slug);
    let spoken = compactFastText(text);
    if (slug === 'guabao') spoken = spoken.replace(/[。.]$/u, '').replace(/\s*\n+\s*/g, '，');
    const meta = readMeta(slug);
    return {
      mood,
      text: spoken,
      instruct: meta.voice_profile?.fast_instruct
        || '保持参考音频中的自然声线，短促自然地回应，避免播音腔',
    };
  }

  return { detectMood, addNaturalPauses, build, buildFast };
}

module.exports = { createVoicePlanner };
