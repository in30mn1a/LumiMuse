const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const {
  contentSimilarity,
  contentSimilarityFromPrepared,
  prepareTextBigrams,
  supersedeTextSimilarity,
  supersedeTextSimilarityFromPrepared,
} = require('../src/lib/text-similarity');

function referenceContentSimilarity(a, b) {
  const left = a.replace(/\s+/g, '').toLowerCase();
  const right = b.replace(/\s+/g, '').toLowerCase();
  if (!left || !right) return 0;

  const bigramsA = new Set();
  const bigramsB = new Set();
  for (let i = 0; i < left.length - 1; i += 1) bigramsA.add(left[i] + left[i + 1]);
  for (let i = 0; i < right.length - 1; i += 1) bigramsB.add(right[i] + right[i + 1]);

  const intersectionSize = [...bigramsA].filter(item => bigramsB.has(item)).length;
  const unionSize = new Set([...bigramsA, ...bigramsB]).size;
  return unionSize === 0 ? 0 : intersectionSize / unionSize;
}

function referenceSupersedeTextSimilarity(a, b) {
  const left = a.replace(/\s+/g, '').toLowerCase();
  const right = b.replace(/\s+/g, '').toLowerCase();
  if (left.length < 2 || right.length < 2) return referenceContentSimilarity(a, b);
  const shorterLength = Math.min(left.length, right.length);

  const bigramsA = new Set();
  const bigramsB = new Set();
  for (let i = 0; i < left.length - 1; i += 1) bigramsA.add(left[i] + left[i + 1]);
  for (let i = 0; i < right.length - 1; i += 1) bigramsB.add(right[i] + right[i + 1]);

  const intersectionSize = [...bigramsA].filter(item => bigramsB.has(item)).length;
  const smallerSize = Math.min(bigramsA.size, bigramsB.size);
  const containmentSimilarity = smallerSize === 0 || shorterLength < 20 ? 0 : intersectionSize / smallerSize;
  return Math.max(referenceContentSimilarity(a, b), containmentSimilarity);
}

test('contentSimilarity: identical strings → 1', () => {
  assert.equal(contentSimilarity('喜欢吃苹果', '喜欢吃苹果'), 1);
});

test('contentSimilarity: empty → 0', () => {
  assert.equal(contentSimilarity('', 'abc'), 0);
  assert.equal(contentSimilarity('abc', ''), 0);
});

test('contentSimilarity: unrelated short strings stay low', () => {
  const score = contentSimilarity('喜欢猫', '讨厌狗');
  assert.ok(score < 0.5, `expected low similarity, got ${score}`);
});

test('supersedeTextSimilarity: containment of longer similar text is high', () => {
  // 较短方须 ≥20 字才会启用包含度；构造高度前缀重叠的一对
  const short = '用户非常喜欢在周末的时候去附近的公园散步放松心情';
  const long = '用户非常喜欢在周末的时候去附近的公园散步放松心情并且有时会带上相机拍照记录';
  const score = supersedeTextSimilarity(short, long);
  assert.ok(score >= 0.72, `expected high containment similarity, got ${score}`);
});

test('supersedeTextSimilarity: short texts do not get containment boost below 20 chars', () => {
  // 短串 bigram 重叠可能偏高，但包含度在 shorterLength < 20 时应关闭
  const a = '喜欢猫';
  const b = '喜欢猫粮';
  const jaccard = contentSimilarity(a, b);
  const supersede = supersedeTextSimilarity(a, b);
  assert.equal(supersede, jaccard);
});

test('prepared helpers: empty, whitespace-only, and single-character strings return 0', () => {
  const edgeCases = ['', '   \t\n ', 'a', ' 猫 ', 'ab', '喜欢猫'];
  for (const a of edgeCases) {
    for (const b of edgeCases) {
      const preparedA = prepareTextBigrams(a);
      const preparedB = prepareTextBigrams(b);
      assert.equal(contentSimilarityFromPrepared(preparedA, preparedB), referenceContentSimilarity(a, b));
      assert.equal(contentSimilarity(a, b), referenceContentSimilarity(a, b));
      assert.equal(supersedeTextSimilarityFromPrepared(preparedA, preparedB), referenceSupersedeTextSimilarity(a, b));
      assert.equal(supersedeTextSimilarity(a, b), referenceSupersedeTextSimilarity(a, b));
    }
  }
  assert.equal(contentSimilarity('a', 'a'), 0);
  assert.equal(contentSimilarity('a', 'ab'), 0);
  assert.equal(supersedeTextSimilarity('a', 'a'), 0);
  assert.equal(supersedeTextSimilarity('   ', '   '), 0);
});

test('prepared helpers: exact equivalence across < 20 vs >= 20 normalized-character containment boundary', () => {
  // 19 normalized chars (with whitespace making raw length >= 20) must NOT enable containment boost
  const len19WithSpaces = '一 二 三 四 五 六 七 八 九 十 甲 乙 丙 丁 戊 己 庚 辛 壬';
  assert.equal(prepareTextBigrams(len19WithSpaces).normalizedLength, 19);
  // 20 normalized chars enables containment boost
  const len20 = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸';
  assert.equal(prepareTextBigrams(len20).normalizedLength, 20);
  const extended = `${len20}子丑寅卯辰巳午未申酉戌亥附加说明文本`;

  // 19 chars: containment disabled -> equals Jaccard
  assert.equal(
    supersedeTextSimilarity(len19WithSpaces, extended),
    contentSimilarity(len19WithSpaces, extended),
  );
  assert.equal(
    supersedeTextSimilarityFromPrepared(prepareTextBigrams(len19WithSpaces), prepareTextBigrams(extended)),
    referenceSupersedeTextSimilarity(len19WithSpaces, extended),
  );

  // 20 chars: containment enabled -> strictly greater than Jaccard
  const jaccard20 = contentSimilarity(len20, extended);
  const supersede20 = supersedeTextSimilarity(len20, extended);
  assert.ok(supersede20 > jaccard20, `expected containment boost at 20 chars: ${supersede20} > ${jaccard20}`);
  assert.equal(
    supersedeTextSimilarityFromPrepared(prepareTextBigrams(len20), prepareTextBigrams(extended)),
    referenceSupersedeTextSimilarity(len20, extended),
  );
});

test('prepared helpers: exact numerical equivalence across diverse string pairs', () => {
  const samples = [
    '',
    '  ',
    'x',
    'Hello World',
    'hello  world',
    'HELLO world!',
    '喜欢喝美式咖啡',
    '喜欢喝冰美式咖啡和拿铁',
    '用户非常喜欢在周末的时候去附近的公园散步放松心情',
    '用户非常喜欢在周末的时候去附近的公园散步放松心情并且有时会带上相机拍照记录',
    '完全不相关的另一段较长记忆内容用于验证零交集与低重叠场景',
  ];
  const prepared = samples.map(prepareTextBigrams);
  for (let i = 0; i < samples.length; i += 1) {
    for (let j = 0; j < samples.length; j += 1) {
      assert.equal(
        contentSimilarityFromPrepared(prepared[i], prepared[j]),
        referenceContentSimilarity(samples[i], samples[j]),
        `contentSimilarity mismatch for [${i}, ${j}]`,
      );
      assert.equal(
        supersedeTextSimilarityFromPrepared(prepared[i], prepared[j]),
        referenceSupersedeTextSimilarity(samples[i], samples[j]),
        `supersedeTextSimilarity mismatch for [${i}, ${j}]`,
      );
    }
  }
});
