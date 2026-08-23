function normalize(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, '');
}

function queryTerms(query) {
  const clean = normalize(query);
  const terms = new Set(clean.match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2,6}/g) || []);
  for (let size = 2; size <= Math.min(4, clean.length); size++) {
    for (let index = 0; index <= clean.length - size; index++) {
      const term = clean.slice(index, index + size);
      if (/^[\u4e00-\u9fff]+$/.test(term)) terms.add(term);
    }
  }
  return [...terms].slice(0, 40);
}

function scoreText(text, terms) {
  const value = normalize(text);
  return terms.reduce((score, term) => score + (value.includes(term) ? Math.min(8, term.length * 2) : 0), 0);
}

function isNicknameHistoryQuery(query) {
  const text = normalize(query);
  return /以前|之前|过去|曾经|上次|当时|叫过|喊过|怎么叫|都叫|哪些称呼|什么称呼/.test(text);
}

function isLiveNicknameRequest(query) {
  const text = normalize(query);
  return /(?:听你|想听你|让你|要你|可以|能不能|能否|以后|现在|这次).{0,5}(?:叫我|喊我)|^(?:叫我|喊我).+/.test(text)
    && !isNicknameHistoryQuery(text);
}

function isHistoricalQuery(query, plan = {}) {
  if (plan.dialogueAct === 'recall') return true;
  const text = normalize(query);
  return /记得|回忆|以前|之前|过去|曾经|上次|当时|说过|答应过|叫过|喊过/.test(text);
}

function topicMatches(card, plan = {}) {
  const topics = Array.isArray(card.topics) ? card.topics.map(String) : [];
  const topic = String(plan.topic || 'casual');
  return topics.length === 0 || topic === 'casual' || topics.includes(topic);
}

function topicScore(card, plan = {}) {
  const topics = Array.isArray(card.topics) ? card.topics.map(String) : [];
  const topic = String(plan.topic || 'casual');
  return topic !== 'casual' && topics.includes(topic) ? 4 : 0;
}

function createLangGraphMemoryAdapter({ repository, maxCards = 3, maxHistoryItems = 8 } = {}) {
  if (!repository) throw new Error('memory repository is required');

  function retrieve(characterId, query, plan = {}) {
    if (!plan.required) return [];
    const terms = queryTerms(query);
    const evidence = [];

    const cards = repository.loadMemoryCards(characterId)
      .map(card => {
        if (card.retrieval_scope === 'historical_query' && !isHistoricalQuery(query, plan)) {
          return { card, score: 0 };
        }
        if (!topicMatches(card, plan)) return { card, score: 0 };
        if (card.requires_intent === true) {
          if ((card.id === 'user_names_for_guabao' || card.id === 'guabao_names_for_user')
              && (isLiveNicknameRequest(query) || !isNicknameHistoryQuery(query))) {
            return { card, score: 0 };
          }
          const intentMatched = (Array.isArray(card.intent_patterns) ? card.intent_patterns : []).some(pattern => {
            try { return new RegExp(pattern, 'i').test(String(query || '')); } catch (error) { return false; }
          });
          if (!intentMatched) return { card, score: 0 };
        }
        const searchable = [card.id, card.summary, card.fact, card.text, ...(card.aliases || [])].filter(Boolean).join(' ');
        return { card, score: scoreText(searchable, terms) + topicScore(card, plan) };
      })
      .filter(item => item.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, maxCards);

    for (const { card, score } of cards) {
      evidence.push({
        characterId,
        sourceType: 'memory_card',
        sourceId: String(card.id || `card-${evidence.length + 1}`),
        score,
        summary: String(card.summary || card.fact || card.text || '').slice(0, 240),
        facts: (Array.isArray(card.facts) && card.facts.length ? card.facts : card.evidence || [])
          .map(item => String(item).slice(0, 200))
          .slice(0, 8),
        direction: String(card.direction || '').slice(0, 160),
        responseConstraints: (Array.isArray(card.response_constraints)
          ? card.response_constraints
          : card.answer_guidance ? [card.answer_guidance] : [])
          .map(item => String(item).slice(0, 200))
          .slice(0, 6),
        requiredGroups: (Array.isArray(card.required_groups) ? card.required_groups : [])
          .map(group => Array.isArray(group) ? group.map(String).slice(0, 10) : [])
          .filter(group => group.length),
        rejectPatterns: (Array.isArray(card.reject_patterns) ? card.reject_patterns : []).map(String).slice(0, 10),
      });
    }

    if (plan.includeRawEvidence) {
      const history = repository.loadImportedHistory(characterId)
        .map((message, index) => ({
          index,
          role: message?.role === 'assistant' ? 'assistant' : 'user',
          content: String(message?.content || ''),
          timestamp: Number(message?.timestamp || 0),
          score: scoreText(message?.content, terms),
        }))
        .filter(item => item.content && item.score > 0)
        .sort((left, right) => right.score - left.score || right.index - left.index)
        .slice(0, maxHistoryItems);

      for (const item of history) {
        evidence.push({
          characterId,
          sourceType: 'imported_history',
          sourceId: `history-${item.index}`,
          score: item.score,
          role: item.role,
          timestamp: item.timestamp || null,
          summary: item.content.slice(0, 160),
          facts: [item.content.slice(0, 160)],
          direction: '',
          responseConstraints: [],
          requiredGroups: [],
          rejectPatterns: [],
        });
      }
    }

    return evidence;
  }

  return { retrieve, queryTerms };
}

module.exports = { createLangGraphMemoryAdapter };
