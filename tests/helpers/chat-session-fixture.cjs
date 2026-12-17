const { chatRuntimeStore } = require('../../src/lib/chat-runtime-store.ts');
const { clearCharacterContext } = require('../../src/lib/character-context-cache.ts');
const {
  clearCachedMessages, getCachedMessagesSnapshot, updateCachedMessages, writeCachedMessages,
} = require('../../src/lib/chat-message-cache.ts');

function seedChat(characterId, convId, messages) {
  chatRuntimeStore.setActiveContext(characterId, convId);
  writeCachedMessages(convId, { messages, hasMore: false, oldestSeq: null });
}

function cachedMessages(convId) {
  return getCachedMessagesSnapshot(convId).messages;
}

function resetChat() {
  chatRuntimeStore.reset();
  clearCachedMessages();
  clearCharacterContext();
}

module.exports = { chatRuntimeStore, seedChat, cachedMessages, updateCachedMessages, resetChat };
