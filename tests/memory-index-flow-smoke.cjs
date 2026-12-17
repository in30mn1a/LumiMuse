#!/usr/bin/env node

/**
 * Settings + memory-index smoke test.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { requestJson, withIsolatedNext } = require('./helpers/isolated-next.cjs');
const API_KEY_MASK = '********';

async function runApiSmoke(baseUrl) {
  const initialSettings = await requestJson(baseUrl, '/api/settings');
  assert.equal(initialSettings.status, 200);
  assert.ok(initialSettings.json.memory_engine, 'settings response should include memory_engine');

  const settingsPayload = {
    memory_engine: {
      ...initialSettings.json.memory_engine,
      enabled: false,
      index_enabled: true,
      chat_injection_mode: 'full',
      retrieval_mode: 'local',
      embedding_enabled: false,
      embedding_api_base: 'https://embedding.invalid/v1',
      embedding_api_key: 'embedding-secret-for-smoke',
      embedding_model: 'smoke-embedding-model',
      reranker_enabled: false,
      reranker_api_base: 'https://reranker.invalid/v1',
      reranker_api_key: 'reranker-secret-for-smoke',
      reranker_model: 'smoke-reranker-model',
    },
  };
  const putSettings = await requestJson(baseUrl, '/api/settings', {
    method: 'PUT',
    body: settingsPayload,
  });
  assert.equal(putSettings.status, 200);
  assert.equal(putSettings.json.memory_engine.embedding_api_key, API_KEY_MASK);
  assert.equal(putSettings.json.memory_engine.reranker_api_key, API_KEY_MASK);

  const preservedSettings = await requestJson(baseUrl, '/api/settings', {
    method: 'PUT',
    body: {
      memory_engine: {
        ...putSettings.json.memory_engine,
        embedding_api_key: API_KEY_MASK,
        reranker_api_key: API_KEY_MASK,
        embedding_model: 'smoke-embedding-model-v2',
      },
    },
  });
  assert.equal(preservedSettings.status, 200);
  assert.equal(preservedSettings.json.memory_engine.embedding_api_key, API_KEY_MASK);
  assert.equal(preservedSettings.json.memory_engine.embedding_model, 'smoke-embedding-model-v2');

  const emptyIndex = await requestJson(baseUrl, '/api/memory-index');
  assert.equal(emptyIndex.status, 200);
  assert.equal(emptyIndex.json.ok, true);
  assert.equal(emptyIndex.json.total, 0);

  const character = await requestJson(baseUrl, '/api/characters', {
    method: 'POST',
    body: {
      name: 'Smoke Test Character',
      greeting: 'Hello from smoke test',
    },
  });
  assert.equal(character.status, 201);
  assert.ok(character.json.id);

  const memory = await requestJson(baseUrl, '/api/memories', {
    method: 'POST',
    body: {
      character_id: character.json.id,
      category: '偏好习惯',
      content: '主人喜欢把 memory index smoke test 保持得又轻又准。',
      tags: ['smoke'],
    },
  });
  assert.equal(memory.status, 201);
  assert.ok(memory.json.id);

  const indexAfterMemory = await requestJson(baseUrl, '/api/memory-index');
  assert.equal(indexAfterMemory.status, 200);
  assert.equal(indexAfterMemory.json.ok, true);
  assert.equal(indexAfterMemory.json.total, 1);
  // index_enabled=true 会立刻尝试 drain。无效 embedding URL 下任务可能已从
  // queued 变成 failed/processing，不能把瞬时 queued=1 当作唯一成功信号。
  const indexWork = (indexAfterMemory.json.queued || 0)
    + (indexAfterMemory.json.processing || 0)
    + (indexAfterMemory.json.failed || 0);
  assert.ok(
    indexWork >= 1,
    `creating a memory should leave an index task when index_enabled=true, got ${JSON.stringify(indexAfterMemory.json)}`,
  );

  const rebuildAll = await requestJson(baseUrl, '/api/memory-index', {
    method: 'POST',
    body: { action: 'rebuild' },
  });
  assert.equal(rebuildAll.status, 200);
  assert.equal(rebuildAll.json.ok, true);
  assert.equal(rebuildAll.json.character_id, null);
  assert.equal(
    rebuildAll.json.processing_started,
    true,
    'index_enabled plus embedding base/model should allow drain to start',
  );

  const invalidCharacterId = await requestJson(baseUrl, '/api/memory-index', {
    method: 'POST',
    body: { action: 'rebuild', character_id: 42 },
  });
  assert.equal(invalidCharacterId.status, 400);

  return {
    characterId: character.json.id,
    memoryId: memory.json.id,
  };
}

withIsolatedNext('memory-index-flow-smoke', async (baseUrl, tmpRoot) => {
  const apiResult = await runApiSmoke(baseUrl);
  console.log(JSON.stringify({
    ok: true,
    baseUrl,
    isolatedDataDir: path.join(tmpRoot, 'data'),
    api: apiResult,
  }, null, 2));
}, { port: Number(process.env.SMOKE_PORT) }).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
