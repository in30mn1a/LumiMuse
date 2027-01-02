const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const API_DIR = path.join(ROOT, 'src', 'app', 'api');
const HAN = /\p{Script=Han}/u;
// 给程序判断的错误码，例如 no_active_memories
const ERROR_CODE = /^[a-z]+(?:_[a-z]+)+$/;

/** 取出表达式里会直接成为文案的字面量；拼接算作一整句。 */
function literalTexts(node) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  // 只看固定部分，${} 里的内容可能来自别处
  if (ts.isTemplateExpression(node)) {
    return [node.head.text + node.templateSpans.map(span => '…' + span.literal.text).join('')];
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return literalTexts(node.expression);
  if (ts.isConditionalExpression(node)) return [...literalTexts(node.whenTrue), ...literalTexts(node.whenFalse)];
  if (ts.isBinaryExpression(node)) {
    const texts = [...literalTexts(node.left), ...literalTexts(node.right)];
    return node.operatorToken.kind === ts.SyntaxKind.PlusToken && texts.length ? [texts.join('')] : texts;
  }
  // publicErrorMessage(err, '兜底文案')
  if (ts.isCallExpression(node)) return node.arguments.flatMap(literalTexts);
  return [];
}

function findEnglishErrors(fileName, source) {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = node => {
    if (ts.isPropertyAssignment(node) && node.name.getText().replace(/['"]/g, '') === 'error') {
      for (const text of literalTexts(node.initializer)) {
        if (!/[A-Za-z]/.test(text) || HAN.test(text) || ERROR_CODE.test(text)) continue;
        const { line } = file.getLineAndCharacterOfPosition(node.getStart());
        found.push(`${fileName}:${line + 1} ${text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test('API 返回的 error 文案必须是中文', () => {
  const files = fs.readdirSync(API_DIR, { recursive: true })
    .filter(name => /\.tsx?$/.test(name))
    .map(name => path.join(API_DIR, name));
  assert.ok(files.length > 0, '没有扫描到任何接口文件');
  files.push(path.join(ROOT, 'src', 'lib', 'request-json.ts'));

  const found = files.flatMap(file =>
    findEnglishErrors(path.relative(ROOT, file).replace(/\\/g, '/'), fs.readFileSync(file, 'utf8')));
  assert.ok(found.length === 0, `以下 error 文案不含中文：\n${found.join('\n')}`);
});

test('扫描能识别各种写法，并放过错误码', () => {
  const source = [
    "a({ error: 'Not found' });",
    "a({ error: ok ? '对话不存在' : 'Bad input' });",
    "a({ error: 'At most ' + MAX + ' images' });",
    "a({ error: `LLM call failed: ${publicErrorMessage(err, '调用失败')}` });",
    "a({ error: publicErrorMessage(err, 'Request failed') });",
    "a({ error: 'no_active_memories' });",
    "a({ error: '最多 ' + MAX + ' images' });",
    "a({ error: null, detail: 'internal error' });",
  ].join('\n');
  assert.deepEqual(findEnglishErrors('x.ts', source), [
    'x.ts:1 Not found',
    'x.ts:2 Bad input',
    'x.ts:3 At most  images',
    'x.ts:4 LLM call failed: …',
    'x.ts:5 Request failed',
  ]);
});
