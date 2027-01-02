const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { cleanup, render } = require('@testing-library/react');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const root = path.resolve(__dirname, '..');
const originalLoad = Module._load;
const CRASH = '解析爆栈的正文';
let MessageBubble;

test.before(async () => {
  // react-markdown / remark-gfm 只有 ESM 版本，Node 20.18 不能 require，先动态导入再交给转译后的模块
  const reactMarkdown = await import('react-markdown');
  const esm = {
    'react-markdown': {
      ...reactMarkdown,
      default: props => {
        if (props.children === CRASH) throw new RangeError('Maximum call stack size exceeded');
        return React.createElement(reactMarkdown.default, props);
      },
    },
    'remark-gfm': await import('remark-gfm'),
  };
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (esm[request]) return { __esModule: true, ...esm[request] };
    if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t: key => key }) };
    if (request === '@/components/ui/icons') return new Proxy({}, { get: () => () => null });
    if (request.startsWith('@/components/chat/') && !request.endsWith('MessageMarkdown')) {
      return { __esModule: true, default: () => null };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    MessageBubble = require('../src/components/chat/MessageBubble.tsx').default;
  } finally {
    Module._load = originalLoad;
  }
});

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

/** 渲染真实气泡，只取正文容器里的 HTML */
function bodyHtml(content, { role = 'assistant', ...props } = {}) {
  const html = renderToStaticMarkup(React.createElement(MessageBubble, {
    message: { id: 'm1', conversation_id: 'c1', role, content, token_count: 1, created_at: '', metadata: {} },
    characterName: 'Alice',
    avatarUrl: null,
    renderMarkdown: true,
    ...props,
  }));
  const open = 'overflow-wrap:anywhere">';
  const start = html.indexOf(open);
  assert.notEqual(start, -1, 'message body container must be rendered');
  // 正文容器之后依次闭合：正文、气泡、行、最外层
  return html.slice(start + open.length).replace(/(<\/div>){4}$/, '');
}

const markdown = (content, props) => bodyHtml(content, props)
  .replace(/^<div class="message-markdown">/, '')
  .replace(/<\/div>$/, '')
  .replace(/\n/g, '');

const textOf = html => html
  .replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');

const range = (source, text) => {
  const start = source.indexOf(text);
  assert.notEqual(start, -1);
  return { start, end: start + text.length, text };
};

test('bubbles show the raw text when the setting is off', () => {
  const content = '*轻轻靠近* **主人**\n# 标题\n- 一';
  assert.equal(bodyHtml(content, { renderMarkdown: false }), content);
  assert.equal(bodyHtml(content, { renderMarkdown: undefined }), content);
  assert.equal(
    bodyHtml('**主人**', { renderMarkdown: false, highlightRanges: [range('**主人**', '主人')] }),
    '**<mark class="search-hit">主人</mark>**',
  );
});

test('assistant and user bubbles render markdown when the setting is on', () => {
  for (const role of ['assistant', 'user']) {
    const html = markdown('# 标题\n\n*动作* **强调** ~~删除~~ `代码`\n\n> 引用\n\n- 一\n- 二', { role });
    assert.equal(
      html,
      '<h1>标题</h1><p><em>动作</em> <strong>强调</strong> <del>删除</del> <code>代码</code></p>'
      + '<blockquote><p>引用</p></blockquote><ul><li>一</li><li>二</li></ul>',
    );
  }
  assert.match(markdown('|a|b|\n|-|-|\n|1|2|'), /^<table><thead>.*<td>1<\/td><td>2<\/td>.*<\/table>$/);
  assert.equal(markdown('```js\nlet a;\nlet b;\n```'), '<pre><code class="language-js">let a;let b;</code></pre>');
  assert.equal(markdown('- [x] 起床'), '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" disabled="" checked=""/> 起床</li></ul>');
});

test('single line breaks stay visible everywhere text can appear', () => {
  assert.equal(markdown('第一行\n第二行\n\n第三行'), '<p>第一行<br/>第二行</p><p>第三行</p>');
  assert.equal(markdown('*动作*\n*动作*'), '<p><em>动作</em><br/><em>动作</em></p>');
  assert.equal(markdown('*动作一\n动作二*'), '<p><em>动作一<br/>动作二</em></p>');
  assert.equal(markdown('- 一\n  续行\n- 二'), '<ul><li>一<br/>续行</li><li>二</li></ul>');
  assert.equal(markdown('> 一\n> 二'), '<blockquote><p>一<br/>二</p></blockquote>');
  assert.equal(markdown('行尾两个空格  \n不会多出空行'), '<p>行尾两个空格<br/>不会多出空行</p>');
  assert.equal(bodyHtml('```\na\nb\n```').includes('a\nb'), true, 'code keeps its own newlines');
});

test('emphasis works next to CJK and ASCII punctuation', () => {
  assert.equal(markdown('他说**“你好”**然后'), '<p>他说<strong>“你好”</strong>然后</p>');
  assert.equal(markdown('*（轻轻靠近）*你来啦'), '<p><em>（轻轻靠近）</em>你来啦</p>');
  assert.equal(markdown('嗯。*点头。*好呀！*笑…*走吧'), '<p>嗯。<em>点头。</em>好呀！<em>笑…</em>走吧</p>');
  assert.equal(markdown('*"Hi!"*她说'), '<p><em>&quot;Hi!&quot;</em>她说</p>');
  // 标准规则在这里会错配成「把普通文字加粗」
  assert.equal(
    markdown('你把**“背景”**那一段给我，改成**更硬版**。'),
    '<p>你把<strong>“背景”</strong>那一段给我，改成<strong>更硬版</strong>。</p>',
  );
});

test('chat text that looks like document syntax is shown as written', () => {
  for (const content of [
    '[旁白]: 她走了过来',
    '[^1]: 这不是脚注',
    '    缩进的台词',
    '<status>\n好感 +1\n</status>',
    '<b>不解析标签</b>',
    '好呀~你来啦~',
    'snake_case_name',
  ]) {
    const html = markdown(content);
    assert.equal(
      textOf(html.replace(/<br\/>/g, '\n')),
      content.trim(),
      `nothing may be swallowed or restyled: ${content}`,
    );
    assert.doesNotMatch(html, /<(?!\/?p>|br\/>)/, `plain paragraph expected: ${content}`);
  }
  const comment = '看 <!-- 备注\n两行 --> 这里';
  assert.equal(
    markdown(comment, { highlightRanges: [range(comment, '备注')] }),
    '<p>看 &lt;!-- <mark class="search-hit">备注</mark><br/>两行 --&gt; 这里</p>',
    'inline tags are ordinary text: line breaks and search hits inside them must survive',
  );
  assert.equal(markdown('台词\n---\n下一段'), '<p>台词</p><hr/><p>下一段</p>', '--- is a divider, never a heading underline');
});

test('links open in a new tab, unsafe links are dropped, and images are never auto-loaded', () => {
  assert.equal(
    markdown('[站点](https://example.com/)'),
    '<p><a href="https://example.com/" target="_blank" rel="noopener noreferrer">站点</a></p>',
  );
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.example/x']) {
    assert.equal(markdown(`[x](${url})`), `<p>[x](${url})</p>`, 'anything but a web address is plain text, never a link');
  }
  const image = markdown('![封面](https://evil.example/a.png?leak=1)');
  assert.doesNotMatch(image, /<img/);
  assert.match(image, /<a href="https:\/\/evil\.example\/a\.png\?leak=1"[^>]*>封面<\/a>/);
  assert.match(markdown('![](https://a.example/b.png)'), />https:\/\/a\.example\/b\.png<\/a>/, 'an image without a label shows its address');
  assert.equal(
    markdown('[![图](https://a.example/b.png)](https://c.example/)'),
    '<p><a href="https://c.example/" target="_blank" rel="noopener noreferrer">图</a></p>',
    'links must not be nested',
  );
  assert.match(markdown('![![甲](乙)](https://a.example/b.png)'), />!\[甲\]\(乙\)<\/a>/, 'nested image syntax in a label is kept');
  const labelled = '![封面\n说明](https://a.example/b.png)';
  assert.match(
    markdown(labelled, { highlightRanges: [range(labelled, '说明')] }),
    />封面<br\/><mark class="search-hit">说明<\/mark><\/a>/,
  );
  assert.equal(markdown('[<https://b.example>](https://c.example)').match(/<a /g).length, 1);
  assert.match(markdown('[站](https://example.com "她说")'), /title="她说"/);
});

test('link syntax around ordinary words keeps every word', () => {
  assert.equal(markdown('[旁白](她走了过来)'), '<p>[旁白](她走了过来)</p>');
  assert.equal(markdown('他[**微笑**](小声)说'), '<p>他[<strong>微笑</strong>](小声)说</p>');
  assert.equal(markdown('![表情](开心)'), '<p>![表情](开心)</p>');
  assert.equal(markdown('[](开心)'), '<p>[](开心)</p>');
  assert.equal(markdown('<status:好感+1>'), '<p>&lt;status:好感+1&gt;</p>');
  assert.match(markdown('[](https://example.com/a)'), />https:\/\/example\.com\/a<\/a>/, 'an empty link must stay visible');
  const hidden = '[旁白](她走了过来)';
  assert.equal(
    markdown(hidden, { highlightRanges: [range(hidden, '走了')] }),
    '<p>[旁白](她<mark class="search-hit">走了</mark>过来)</p>',
  );
});

test('bare addresses stop at Chinese punctuation', () => {
  const link = url => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  assert.equal(markdown('https://example.com。你去看看，好吗'), `<p>${link('https://example.com')}。你去看看，好吗</p>`);
  assert.equal(
    markdown('看 https://zh.wikipedia.org/wiki/银杏 吧').replace(/href="[^"]+"/, ''),
    '<p>看 <a  target="_blank" rel="noopener noreferrer">https://zh.wikipedia.org/wiki/银杏</a> 吧</p>',
  );
  assert.equal(markdown('www.example.com，走').replace(/<a [^>]+>/, '<a>'), '<p><a>www.example.com</a>，走</p>');
  assert.match(markdown('www.example.com，走'), /href="http:\/\/www\.example\.com"/);
  assert.equal(markdown('**https://example.com**，后面'), `<p>**${link('https://example.com')}**，后面</p>`);
  assert.equal(markdown('(见https://example.com)，然后'), `<p>(见${link('https://example.com')})，然后</p>`);
  assert.equal(markdown('https://example.com/a_(b)。好'), `<p>${link('https://example.com/a_(b)')}。好</p>`);
  assert.match(markdown('[甲，乙](https://example.com)'), /<a href="https:\/\/example\.com"[^>]*>甲，乙<\/a><\/p>$/, 'labels are not cut');
  assert.match(markdown('写信到 a@example.com 吧'), /<a href="mailto:a@example\.com"/);
  assert.equal(markdown('官网：www.example.com\n*她笑了笑*'), '<p>官网：www.example.com<br/><em>她笑了笑</em></p>');
  const [target, hit] = ['https://example.com。你去看看', '你去'];
  assert.equal(
    markdown(target, { highlightRanges: [range(target, hit)] }),
    `<p>${link('https://example.com')}。<mark class="search-hit">你去</mark>看看</p>`,
  );
});

test('tables, fences, lists and backticks never drop or renumber text', () => {
  const table = markdown('|属性|值|\n|-|-|\n|好感|80|\n她说：要|不要|走');
  assert.match(table, /<tr><td>她说：要<\/td><td>不要\|走<\/td><\/tr>/, 'cells beyond the header must stay visible');
  assert.doesNotMatch(table, /<th><\/th>|<td><\/td>/, 'one wide row must not pad every other row');
  assert.equal(bodyHtml('```状态栏 好感80\nHP: 10\n```').includes('<pre><code>状态栏 好感80\nHP: 10\n</code></pre>'), true);
  assert.equal(bodyHtml('```js title\nlet a;\n```').includes('<pre><code>js title\nlet a;\n</code></pre>'), true);
  assert.equal(
    bodyHtml('```好感 80\n```', { highlightRanges: [range('```好感 80\n```', '好感')] }).includes('<pre><code><mark class="search-hit">好感</mark> 80\n</code></pre>'),
    true,
    'a fence without a body keeps its first line searchable and adds no blank line',
  );
  assert.equal(markdown('```c++\nint a;\n```'), '<pre><code class="language-c++">int a;</code></pre>');
  assert.equal(markdown('(´・ω・`)\n你好呀\n(´・ω・`)'), '<p>(´・ω・`)<br/>你好呀<br/>(´・ω・`)</p>');
  assert.equal(markdown('前`\n你好\n`后'), '<p>前`<br/>你好<br/>`后</p>');
  assert.equal(markdown('> 前`你\n> 好`后'), '<blockquote><p>前`你<br/>好`后</p></blockquote>');
  assert.equal(markdown('3. 三\n2. 二\n1. 一'), '<ol start="3"><li value="3">三</li><li value="2">二</li><li value="1">一</li></ol>');
  assert.equal(markdown('1. 一\n5. 五'), '<ol><li value="1">一</li><li value="5">五</li></ol>');
  assert.equal(
    markdown('2024. 那一年'),
    '<ol start="2024" style="padding-left:6ch"><li value="2024">那一年</li></ol>',
    'wide numbers need wider padding or they are painted outside the bubble',
  );
  assert.equal(markdown('一\r二\r\n三'), '<p>一<br/>二<br/>三</p>');
});

test('kaomoji, LaTeX and arithmetic keep their backslashes and asterisks', () => {
  for (const content of ['\\(^o^)/ 耶', '¯\\_(ツ)_/¯', '\\[x\\] 和 \\(y\\)', '5*3=15，所以4*2=8', '2*(3+4)*5']) {
    assert.equal(markdown(content), `<p>${content}</p>`);
  }
  assert.equal(markdown('\\*不是斜体\\* 和 \\~\\~不删\\~\\~'), '<p>*不是斜体* 和 ~~不删~~</p>');
  assert.equal(markdown('A*强调*B，第3*重点*章，*3只猫*来了'), '<p>A<em>强调</em>B，第3<em>重点</em>章，<em>3只猫</em>来了</p>');
  assert.equal(markdown('\\(^o^)\\\n好耶'), '<p>\\(^o^)\\<br/>好耶</p>');
  assert.equal(markdown('\uFEFF[旁白](她走了过来)'), '<p>[旁白](她走了过来)</p>', 'a BOM must not shift restored text');
  assert.equal(markdown('AT&amp;T &nbsp;'), '<p>AT&amp;amp;T &amp;nbsp;</p>', 'entities are shown as written');
});

test('a message that crashes the parser falls back to its raw text', t => {
  t.mock.method(console, 'error', () => {});
  const bubble = content => React.createElement(MessageBubble, {
    message: { id: 'm1', conversation_id: 'c1', role: 'assistant', content, token_count: 1, created_at: '', metadata: {} },
    characterName: 'Alice',
    avatarUrl: null,
    renderMarkdown: true,
  });
  const view = render(bubble(CRASH));
  assert.ok(view.getByText(CRASH));
  assert.equal(view.container.querySelectorAll('.message-markdown').length, 0);

  view.rerender(bubble('**好了**'));
  assert.equal(view.container.querySelector('.message-markdown strong')?.textContent, '好了', 'editing or switching versions recovers');
  view.rerender(bubble(CRASH));
  view.rerender(bubble(''));
  assert.equal(view.queryByText('errorBoundary.title'), null, 'an empty body must not show the error panel');
});

test('the last known setting is cached per device and storage failures are harmless', t => {
  const { readRenderMarkdownCache, writeRenderMarkdownCache } = require('../src/lib/message-markdown.ts');
  const original = Object.getOwnPropertyDescriptor(global, 'localStorage');
  const use = value => Object.defineProperty(global, 'localStorage', { configurable: true, writable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(global, 'localStorage', original);
    else delete global.localStorage;
  });

  const store = new Map();
  use({ getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) });
  assert.equal(readRenderMarkdownCache(), false, 'off until a value has been saved');
  writeRenderMarkdownCache(true);
  assert.equal(readRenderMarkdownCache(), true);
  assert.deepEqual([...store], [['lumimuse_render_markdown', '1']]);
  writeRenderMarkdownCache(false);
  assert.equal(readRenderMarkdownCache(), false);

  const fail = () => { throw new Error('denied'); };
  use({ getItem: fail, setItem: fail });
  assert.doesNotThrow(() => writeRenderMarkdownCache(true));
  assert.equal(readRenderMarkdownCache(), false);
});

test('search hits stay highlighted after markdown removes markers', () => {
  const marked = (source, ...texts) => markdown(source, { highlightRanges: texts.map(text => range(source, text)) });

  assert.equal(marked('前面**重点**后面', '重点'), '<p>前面<strong><mark class="search-hit">重点</mark></strong>后面</p>');
  assert.equal(
    marked('甲乙**丙丁**', '乙**丙'),
    '<p>甲<mark class="search-hit">乙</mark><strong><mark class="search-hit">丙</mark>丁</strong></p>',
    'a hit spanning markers highlights the visible parts',
  );
  assert.equal(marked('一\\*二\\*三四', '三'), '<p>一*二*<mark class="search-hit">三</mark>四</p>');
  assert.equal(marked('> 一行\n> 二行', '二行'), '<blockquote><p>一行<br/><mark class="search-hit">二行</mark></p></blockquote>');
  assert.equal(
    marked('```python\nprint(1)\n```', 'print'),
    '<pre><code class="language-python"><mark class="search-hit">print</mark>(1)</code></pre>',
    'the language name must not shift the mapping',
  );
  assert.equal(
    bodyHtml('```\n甜甜\n甜甜', { highlightRanges: [range('```\n甜甜\n甜甜', '甜甜')] }).includes('<mark class="search-hit">甜甜</mark>\n甜甜\n'),
    true,
    'an unclosed fence must highlight the first hit, not the second',
  );
  assert.equal(marked('苹果 &lt; 香蕉', '苹果'), '<p><mark class="search-hit">苹果</mark> &amp;lt; 香蕉</p>');
  assert.equal(
    marked('- [ ] 吃早餐', '] 吃'),
    '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" disabled=""/> <mark class="search-hit">吃</mark>早餐</li></ul>',
  );
  assert.equal(
    marked('1. 甜（www.a.com）\n2. 甜（x', '2. 甜'),
    '<ol><li value="1">甜（www.a.com）</li><li value="2"><mark class="search-hit">甜</mark>（x</li></ol>',
  );
  assert.equal(marked('用 `npm test` 跑', 'test'), '<p>用 <code>npm <mark class="search-hit">test</mark></code> 跑</p>');
  assert.equal(
    marked('甜甜的，很甜', '甜甜', '很甜'),
    '<p><mark class="search-hit">甜甜</mark>的，<mark class="search-hit">很甜</mark></p>',
  );
});

test('highlight coordinates that no longer match the edited text are ignored', () => {
  assert.equal(markdown('编辑后的正文', { highlightRanges: [{ start: 0, end: 2, text: '旧文' }] }), '<p>编辑后的正文</p>');
});

test('streaming bubbles render partial markdown with the caret and no search highlight', () => {
  const content = '*动作*\n**还没写';
  assert.equal(
    markdown(content, { isStreaming: true, highlightRanges: [range(content, '动作')] }),
    '<p><em>动作</em><br/>**还没写▍</p>',
  );
  assert.equal(markdown('*（靠近）*', { isStreaming: true }), '<p><em>（靠近）</em>▍</p>');
});

test('the setting is off by default and only accepts booleans', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { settingsUpdateSchema } = require('../src/lib/schemas.ts');
  assert.equal(DEFAULT_SETTINGS.render_markdown, false);
  assert.equal(settingsUpdateSchema.safeParse({ render_markdown: true }).success, true);
  assert.equal(settingsUpdateSchema.safeParse({ render_markdown: 'yes' }).success, false);
});

test('only unordered task lists hide their markers', () => {
  const css = fs.readFileSync(path.join(root, 'src/app/globals.css'), 'utf8');
  assert.match(css, /\.message-markdown ul\.contains-task-list \{/);
  assert.doesNotMatch(css, /\.message-markdown \.contains-task-list/, 'ordered task lists must keep their numbers');
});

test('the chat view applies the setting to both saved and streaming bubbles', () => {
  const read = file => fs.readFileSync(path.join(root, 'src/components/chat', file), 'utf8');
  const chatView = read('ChatView.tsx');
  const messageList = read('ChatMessageList.tsx');
  const streamingBubble = read('StreamingMessageBubble.tsx');
  assert.match(chatView, /useState\(readRenderMarkdownCache\)/);
  assert.match(chatView, /setRenderMarkdown\(s\.render_markdown \?\? false\);\s*writeRenderMarkdownCache\(s\.render_markdown \?\? false\);/);
  assert.match(
    chatView,
    /<ChatMessageList[\s\S]*?renderMarkdown=\{renderMarkdown\}/,
    'ChatView must pass renderMarkdown to ChatMessageList',
  );
  assert.match(
    messageList,
    /<StreamingMessageBubble[\s\S]*?renderMarkdown=\{renderMarkdown\}/,
    'ChatMessageList must pass renderMarkdown to StreamingMessageBubble so text does not re-flow when a reply finishes',
  );
  assert.match(messageList, /<MessageBubble[\s\S]*?renderMarkdown=\{renderMarkdown\}/);
  assert.match(streamingBubble, /<MessageBubble[\s\S]*?renderMarkdown=\{renderMarkdown\}/);
});
