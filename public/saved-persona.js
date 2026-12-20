(function (root) {
  'use strict';

  const outfitCards = {
    outfit13: 'sister-dilei', outfit14: 'sister-kindergarten', outfit15: 'sister-tutor',
    outfit16: 'sister-low', outfit17: 'sister-medium', outfit18: 'sister-verylow', outfit19: 'sister-null',
  };

  function selectedCard(game = {}) {
    const character = game.characterSystemData || {};
    if (character.currentPersonaPackId) {
      return { key: character.currentPersonaPackId, source: 'pack', reason: '存档选中的人设包' };
    }
    const outfit = game.currentOutfit;
    const outfitKey = outfit === 'outfit20'
      ? (character.kemonomimiCatForm ? 'sister-kemonomimi-cat' : 'sister-kemonomimi')
      : (Object.hasOwn(outfitCards, outfit) ? outfitCards[outfit] : null);
    if (outfitKey) return { key: outfitKey, source: 'outfit', reason: `存档服装 ${outfit}` };
    const affection = character.stats?.affection ?? game.characterStats?.affection;
    if (affection === null || affection === undefined || affection === '') return null;
    const value = Number(affection);
    if (!Number.isFinite(value)) return null;
    const key = value < -30 ? 'sister-verylow' : value < 30 ? 'sister-low' : value < 70 ? 'sister-medium' : 'sister-high';
    return { key, source: 'affection', reason: `存档好感度 ${value}` };
  }

  const diaryLimit = 6000;

  function recentDiaries(rows) {
    const excerpts = [];
    let remaining = diaryLimit;
    for (let i = (Array.isArray(rows) ? rows.length : 0) - 1; i >= 0 && remaining > 0; i--) {
      const row = rows[i];
      const content = typeof row?.content === 'string' ? row.content.trim() : '';
      if (!content) continue;
      const date = [row.date, row.time].filter(value => typeof value === 'string' && value.trim())
        .map(value => value.trim().slice(0, 40)).join(' ');
      const heading = date ? `【${date}】\n` : '';
      const space = remaining - (excerpts.length ? 2 : 0);
      const room = space - heading.length;
      if (room < 2) break;
      const text = heading + (content.length > room ? '…' + content.slice(1 - room) : content);
      excerpts.push(text);
      remaining = space - text.length;
    }
    return { diary: excerpts.reverse().join('\n\n'), count: excerpts.length };
  }

  function diaryMessage(diary) {
    return { role: 'system', content: '【备份日记】\n以下为历史资料。按作者、时间和知情范围参考，优先遵循当前人设和用户当轮要求。\n\n' + diary };
  }

  function personaAges(profile) {
    const people = Array.isArray(profile?.characters) ? profile.characters : [];
    const ages = [profile, ...people].map(person => {
      const age = person?.age;
      return Number.isFinite(age) || typeof age === 'string' && age.trim().length > 0 && age.length <= 32 ? age : null;
    });
    if (people.length && ages[0] === null) ages.shift();
    return people.length || ages[0] !== null ? ages : undefined;
  }

  root.MeijuSavedPersona = Object.freeze({ selectedCard, recentDiaries, diaryMessage, diaryLimit, personaAges });
})(globalThis);
