(function (root) {
  'use strict';
  // These fixed cues remain recognisable after reload, regeneration and sync.
  // Never put the selected diary passage into a user message.
  const diaryRequest = '【结合日记开场】请从我们聊过的一件小事，自然开启一段日常对话。';
  const instantRequest = '【即时开场】请挑一件当下想聊的小事，先和我说句话。';
  const modeOf = text => text === diaryRequest ? 'diary' : text === instantRequest ? 'instant' : null;
  root.MeijuConversationStarter = Object.freeze({
    diaryRequest, instantRequest, modeOf,
    isCue: row => row?.role === 'user' && (row.content === root.MeijuConversationStarter.request ||
      (Boolean(row.openingMode) && row.openingMode === modeOf(row.content))),
    label: '先让模型说话',
    request: '用户点击了“先让模型说话”，想和你聊天，但暂时没有话题。请沿用当前人设和已有聊天，自然主动开启一个轻松、具体、容易接话的话题；已有对话时避免重复刚聊过的开场。简短说一小段，可以带一个自然的问题，不要列话题清单，也不要把选话题的任务交还给用户。不要提及按钮或这些指令，不要替用户说话、假定用户的情绪或编造共同经历。这次只是聊天，无需执行文件或电脑操作。'
  });
})(globalThis);
