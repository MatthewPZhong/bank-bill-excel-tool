'use strict';

// v3.2.27 AI助手回复的 Markdown 显示（src/assistant/markdown.js；spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
//   解析是纯函数，直接测；建节点用一个最小的假 DOM 测：只允许白名单里的标签、不设任何属性、不碰 innerHTML，
//   流式（每次多几个字再渲染）的结果与一次渲染全文相同，且没变的块原样复用。
//   真实浏览器里的样子由 scripts/renderer-lifecycle/fixtures/assistant-window.js 覆盖。

const test = require('node:test');
const assert = require('node:assert/strict');
const markdown = require('../../../src/assistant/markdown');

const { parseBlocks, parseInline, plainText, render } = markdown;

// ---- 最小假 DOM：只实现 render 用到的部分；用到其他能力（setAttribute、innerHTML 等）就报错 ----

const ALLOWED_TAGS = new Set([
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'span', 'div', 'hr', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td'
]);

class FakeNode {
  constructor(doc, nodeName, text = null) {
    this.ownerDocument = doc;
    this.nodeName = nodeName;
    this.childNodes = [];
    this.parentNode = null;
    this.className = '';
    this.text = text;
  }
  get firstChild() { return this.childNodes[0] || null; }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  insertBefore(node, reference) {
    if (!reference) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.splice(this.childNodes.indexOf(reference), 0, node);
    return node;
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    assert.ok(index >= 0, 'removeChild 的节点应是子节点');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  get textContent() {
    return this.text !== null ? this.text : this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    if (this.text !== null) {
      this.text = String(value);
      return;
    }
    this.childNodes.forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
    if (value !== '') this.appendChild(this.ownerDocument.createTextNode(String(value)));
  }
  set innerHTML(_value) { throw new Error('不应使用 innerHTML'); }
  set outerHTML(_value) { throw new Error('不应使用 outerHTML'); }
}

function createDocument() {
  const doc = {
    created: [],
    createElement(tag) {
      const name = String(tag).toLowerCase();
      doc.created.push(name);
      return new FakeNode(doc, name.toUpperCase());
    },
    createTextNode(text) { return new FakeNode(doc, '#text', String(text)); }
  };
  return doc;
}

// 序列化成简短的 HTML 样子，便于断言（文字原样输出，不转义）
function serialize(node) {
  if (node.nodeName === '#text') return node.text;
  const tag = node.nodeName.toLowerCase();
  const attrs = `${node.className ? ` class="${node.className}"` : ''}${node.start !== undefined ? ` start="${node.start}"` : ''}`;
  if (tag === 'br' || tag === 'hr') return `<${tag}${attrs}>`;
  return `<${tag}${attrs}>${node.childNodes.map(serialize).join('')}</${tag}>`;
}

function renderHtml(text) {
  const doc = createDocument();
  const container = new FakeNode(doc, 'DIV');
  render(container, text);
  return { html: container.childNodes.map(serialize).join(''), doc, container };
}

const strip = (blocks) => blocks.map(({ source: _source, ...rest }) => ({
  ...rest,
  ...(rest.children ? { children: strip(rest.children) } : {}),
  ...(rest.items ? { items: rest.items.map((item) => ({ ...item, children: strip(item.children) })) } : {})
}));

// ---- 块 ----

test('标题与段落：# 到 ######；段落内单个换行保留为换行，空行分段', () => {
  assert.deepEqual(strip(parseBlocks('# 一级\n###### 六级 ##\n####### 不是标题\n\n第一行\n第二行\n\n另一段')), [
    { type: 'heading', level: 1, text: '一级' },
    { type: 'heading', level: 6, text: '六级' },
    { type: 'paragraph', text: '####### 不是标题' },
    { type: 'paragraph', text: '第一行\n第二行' },
    { type: 'paragraph', text: '另一段' }
  ]);
  assert.deepEqual(strip(parseBlocks('#没有空格\r\n\r\n')), [{ type: 'paragraph', text: '#没有空格' }], '# 后必须有空格；\\r\\n 按换行处理');
  assert.deepEqual(parseBlocks(''), []);
  assert.deepEqual(parseBlocks(null), []);
});

test('代码块：``` 与 ~~~；流式中没闭合时按代码显示到末尾；更短或不同的围栏不算结束', () => {
  assert.deepEqual(strip(parseBlocks('```js\nconst a = 1;\n\nconst b = 2;\n```\n后文')), [
    { type: 'code', lang: 'js', text: 'const a = 1;\n\nconst b = 2;', closed: true },
    { type: 'paragraph', text: '后文' }
  ]);
  assert.deepEqual(strip(parseBlocks('说明\n```python\nprint(1)\n# 注释')), [
    { type: 'paragraph', text: '说明' },
    { type: 'code', lang: 'python', text: 'print(1)\n# 注释', closed: false }
  ]);
  assert.deepEqual(strip(parseBlocks('~~~~\n```\n内部\n~~~\n~~~~')), [{ type: 'code', lang: '', text: '```\n内部\n~~~', closed: true }]);
  assert.deepEqual(strip(parseBlocks('  ```\n  缩进\n    更多\n  ```')), [{ type: 'code', lang: '', text: '缩进\n  更多', closed: true }], '按围栏的缩进去掉行首空格');
  assert.deepEqual(strip(parseBlocks('```a`b\n不是代码')), [{ type: 'paragraph', text: '```a`b\n不是代码' }], '``` 后面再有反引号时是行内代码');
});

test('代码块里的制表符原样保留（Makefile 复制出去照样能用）；行首制表符判断缩进时仍按 4 列算', () => {
  assert.deepEqual(strip(parseBlocks('```make\nall:\n\tgcc main.c\n```')), [{ type: 'code', lang: 'make', text: 'all:\n\tgcc main.c', closed: true }]);
  // 列表项、引用里的代码块：只去掉容器的缩进 / 「> 」，之后的制表符照旧
  assert.deepEqual(strip(parseBlocks('- 步骤\n  ```make\n  all:\n  \tgcc main.c\n  ```')), [{ type: 'list', ordered: false, start: 1, items: [{ task: null, children: [
    { type: 'paragraph', text: '步骤' }, { type: 'code', lang: 'make', text: 'all:\n\tgcc main.c', closed: true }
  ] }] }]);
  assert.deepEqual(strip(parseBlocks('> ```\n> \tx\n> ```')), [{ type: 'quote', children: [{ type: 'code', lang: '', text: '\tx', closed: true }] }]);
  // 围栏有缩进时，跨过缩进的制表符只去掉缩进那几列、其余补成空格（与 CommonMark 一致）
  assert.deepEqual(strip(parseBlocks(' ```\n\tx\n ```')), [{ type: 'code', lang: '', text: '   x', closed: true }]);
  assert.deepEqual(strip(parseBlocks('- 项\n\t- 子项')), [{ type: 'list', ordered: false, start: 1, items: [{ task: null, children: [
    { type: 'paragraph', text: '项' }, { type: 'list', ordered: false, start: 1, items: [{ task: null, children: [{ type: 'paragraph', text: '子项' }] }] }
  ] }] }], '制表符缩进的子项照样嵌套');
  // 引用里的列表用制表符缩进代码块：「> 」之后的制表符同样按缩进算，代码不被当成段落续行压掉制表符
  assert.deepEqual(strip(parseBlocks('> - 构建示例\n> \t```make\n> \tall:\n> \t\techo ok\n> \t```')), [{ type: 'quote', children: [
    { type: 'list', ordered: false, start: 1, items: [{ task: null, children: [
      { type: 'paragraph', text: '构建示例' }, { type: 'code', lang: 'make', text: 'all:\n\techo ok', closed: true }
    ] }] }
  ] }]);
  // 列表里的代码块中只有空白的行：只去掉列表的缩进，余下的制表符保留（三引号字符串的值不变）
  assert.deepEqual(strip(parseBlocks('- 代码\n\n  ```python\n  s = """a\n  \t\n  b"""\n  ```')), [{ type: 'list', ordered: false, start: 1, items: [{ task: null, children: [
    { type: 'paragraph', text: '代码' }, { type: 'code', lang: 'python', text: 's = """a\n\t\nb"""', closed: true }
  ] }] }]);
});

test('列表：无序 / 有序 / 起始序号 / 嵌套（含有序列表下两格缩进的子项）/ 任务列表；换符号另起一个列表', () => {
  const blocks = strip(parseBlocks('1. 第一步\n  - 细节甲\n  - 细节乙\n2. 第二步\n\n3) 另起\n\n- [ ] 未完成\n- [x] 已完成\n* 星号另起'));
  assert.equal(blocks.length, 4);
  assert.deepEqual([blocks[0].type, blocks[0].ordered, blocks[0].start, blocks[0].items.length], ['list', true, 1, 2]);
  assert.deepEqual(blocks[0].items[0].children, [
    { type: 'paragraph', text: '第一步' },
    { type: 'list', ordered: false, start: 1, items: [
      { task: null, children: [{ type: 'paragraph', text: '细节甲' }] },
      { task: null, children: [{ type: 'paragraph', text: '细节乙' }] }
    ] }
  ]);
  assert.deepEqual([blocks[1].ordered, blocks[1].start], [true, 3], '「3)」与「1.」不是同一个列表');
  assert.deepEqual(blocks[2].items.map((item) => [item.task, item.children[0].text]), [[false, '未完成'], [true, '已完成']]);
  assert.deepEqual([blocks[3].type, blocks[3].items[0].children[0].text], ['list', '星号另起']);
});

test('列表项的延续：缩进够的段落归本项；没缩进的续行接在段落后；空行后不缩进的内容结束列表', () => {
  const blocks = strip(parseBlocks('- 第一项\n续行\n\n  第一项的第二段\n- 第二项\n\n不属于列表'));
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0].items[0].children, [{ type: 'paragraph', text: '第一项\n续行' }, { type: 'paragraph', text: '第一项的第二段' }]);
  assert.deepEqual(blocks[1], { type: 'paragraph', text: '不属于列表' });
});

test('段落里的「2024. 年」这类数字不会被当成列表；但以 1. 开头的列表可以打断段落', () => {
  assert.deepEqual(strip(parseBlocks('今年是\n2024. 年的总结')), [{ type: 'paragraph', text: '今年是\n2024. 年的总结' }]);
  const blocks = strip(parseBlocks('步骤如下：\n1. 打开\n2. 关闭'));
  assert.deepEqual(blocks.map((block) => block.type), ['paragraph', 'list']);
});

test('引用：可嵌套，里面可以有列表；分隔线三种写法；「- - -」是分隔线不是列表', () => {
  const item = { task: null, children: [{ type: 'paragraph', text: '项' }] };
  assert.deepEqual(strip(parseBlocks('> 引用一\n> > 嵌套\n> - 项')), [{
    type: 'quote',
    children: [
      { type: 'paragraph', text: '引用一' },
      { type: 'quote', children: [{ type: 'paragraph', text: '嵌套' }] },
      { type: 'list', ordered: false, start: 1, items: [item] }
    ]
  }]);
  assert.deepEqual(strip(parseBlocks('---\n***\n_ _ _\n- - -\n--')).map((block) => block.type), ['hr', 'hr', 'hr', 'hr', 'paragraph']);
});

test('表格：表头 + 分隔行，支持对齐；单元格里的 \\| 是字符；少的补空、多的丢掉；表格可以紧跟在段落后', () => {
  const blocks = strip(parseBlocks('说明\n| 名称 | 金额 | 备注 |\n|:---|---:|:-:|\n| a \\| b | 1 |\n| c | 2 | x | 多余 |\n\n后文'));
  assert.deepEqual(blocks, [
    { type: 'paragraph', text: '说明' },
    { type: 'table', header: ['名称', '金额', '备注'], align: ['left', 'right', 'center'], rows: [['a | b', '1', ''], ['c', '2', 'x']] },
    { type: 'paragraph', text: '后文' }
  ]);
  assert.equal(parseBlocks('| a | b |\n|---|')[0].type, 'paragraph', '列数对不上不是表格');
  assert.equal(parseBlocks('| a | b |')[0].type, 'paragraph', '只有表头（流式中分隔行还没到）先按段落显示');
});

test('表格：紧跟的列表项、引用、标题等新块结束表格，含 | 的列表项不被吞成表格行', () => {
  assert.deepEqual(strip(parseBlocks('| 名称 |\n| --- |\n| a |\n- 使用 `foo | bar`')), [
    { type: 'table', header: ['名称'], align: [''], rows: [['a']] },
    { type: 'list', ordered: false, start: 1, items: [{ task: null, children: [{ type: 'paragraph', text: '使用 `foo | bar`' }] }] }
  ]);
  assert.deepEqual(parseBlocks('| a |\n|---|\n| 1 |\n1. 第一步 | 说明\n> 引用 | x\n# 标题 | y').map((block) => block.type), ['table', 'list', 'quote', 'heading']);
  // 表格不是段落：不从 1 开始的有序列表也能紧跟着开始，命令里的 | 不会把后半句切掉
  assert.deepEqual(strip(parseBlocks('| 步骤 |\n| --- |\n| 准备 |\n2. 执行 `foo | bar` 并检查结果')), [
    { type: 'table', header: ['步骤'], align: [''], rows: [['准备']] },
    { type: 'list', ordered: true, start: 2, items: [{ task: null, children: [{ type: 'paragraph', text: '执行 `foo | bar` 并检查结果' }] }] }
  ]);
  // 以 | 开头的行照旧是表格行
  assert.deepEqual(parseBlocks('| a |\n|---|\n| 2. 第二步 |')[0].rows, [['2. 第二步']]);
});

test('表格：补出的空格不超过表格原文的字数——表头很宽、各行几乎为空时不会把单元格放大成「列数 × 行数」', () => {
  // 正常表格照常补齐
  assert.deepEqual(parseBlocks('| a | b | c |\n|---|---|---|\n| 1 |')[0].rows, [['1', '', '']]);
  const columns = 2000;
  const text = `|${'a|'.repeat(columns)}\n|${'-|'.repeat(columns)}\n${'|\n'.repeat(3000)}`;
  const [table] = parseBlocks(text);
  assert.equal(table.header.length, columns);
  assert.equal(table.rows.length, 3000);
  const cells = table.rows.reduce((sum, row) => sum + row.length, 0);
  // 每行原有 1 格，其余都是补出来的
  assert.ok(cells - table.rows.length <= text.length, `补出 ${cells - table.rows.length} 格，原文 ${text.length} 字`);
  assert.ok(cells < columns * 3000 / 100, '远小于列数 × 行数');
  assert.ok(table.rows.at(-1).length < columns, '预算用完后的行不再补齐');
  const started = Date.now();
  const { html } = renderHtml(text);
  assert.ok(Date.now() - started < 3000);
  assert.equal(html.split('<td').length - 1, cells);
});

// ---- 行内 ----

test('行内：代码里不再解析；粗体、斜体、删除线可嵌套；***x*** 是粗斜体', () => {
  assert.deepEqual(parseInline('用 `a*b*c` 和 `` x ` y ``'), [
    { type: 'text', text: '用 ' }, { type: 'code', text: 'a*b*c' }, { type: 'text', text: ' 和 ' }, { type: 'code', text: 'x ` y' }
  ]);
  assert.deepEqual(parseInline('*a **b** c*'), [{ type: 'em', children: [{ type: 'text', text: 'a ' }, { type: 'strong', children: [{ type: 'text', text: 'b' }] }, { type: 'text', text: ' c' }] }]);
  assert.deepEqual(parseInline('***都有*** ~~删~~ __粗__ _斜_'), [
    { type: 'strong', children: [{ type: 'em', children: [{ type: 'text', text: '都有' }] }] },
    { type: 'text', text: ' ' }, { type: 'del', children: [{ type: 'text', text: '删' }] },
    { type: 'text', text: ' ' }, { type: 'strong', children: [{ type: 'text', text: '粗' }] },
    { type: 'text', text: ' ' }, { type: 'em', children: [{ type: 'text', text: '斜' }] }
  ]);
});

test('行内：内外层共用结束符时（**粗体 *斜体*** 、*斜体 **粗体***），靠前的符号给内层、最后的给外层', () => {
  assert.deepEqual(parseInline('**粗体 *斜体***'), [{ type: 'strong', children: [{ type: 'text', text: '粗体 ' }, { type: 'em', children: [{ type: 'text', text: '斜体' }] }] }]);
  assert.deepEqual(parseInline('*斜体 **粗体***'), [{ type: 'em', children: [{ type: 'text', text: '斜体 ' }, { type: 'strong', children: [{ type: 'text', text: '粗体' }] }] }]);
  assert.deepEqual(parseInline('__粗 _斜___'), [{ type: 'strong', children: [{ type: 'text', text: '粗 ' }, { type: 'em', children: [{ type: 'text', text: '斜' }] }] }]);
  // 里面没有没闭合的开头时，多出来的符号仍留在外面
  assert.deepEqual(parseInline('**a***'), [{ type: 'strong', children: [{ type: 'text', text: 'a' }] }, { type: 'text', text: '*' }]);
  assert.deepEqual(parseInline('**a *b* c***'), [
    { type: 'strong', children: [{ type: 'text', text: 'a ' }, { type: 'em', children: [{ type: 'text', text: 'b' }] }, { type: 'text', text: ' c' }] },
    { type: 'text', text: '*' }
  ]);
  // 共用的那段符号不会被重复显示
  assert.equal(plainText(parseInline('**a *b*c***')), 'a bc*');
  // 内外层共用开始符：***重点** 后续说明* 是斜体套粗体，***重点* 后续说明** 是粗体套斜体
  assert.deepEqual(parseInline('***重点** 后续说明*'), [{ type: 'em', children: [{ type: 'strong', children: [{ type: 'text', text: '重点' }] }, { type: 'text', text: ' 后续说明' }] }]);
  assert.deepEqual(parseInline('***重点* 后续说明**'), [{ type: 'strong', children: [{ type: 'em', children: [{ type: 'text', text: '重点' }] }, { type: 'text', text: ' 后续说明' }] }]);
  assert.deepEqual(parseInline('___重点__ 后续说明_'), [{ type: 'em', children: [{ type: 'strong', children: [{ type: 'text', text: '重点' }] }, { type: 'text', text: ' 后续说明' }] }]);
  // 中间还有同种符号时不猜外层，照旧按粗体
  assert.deepEqual(parseInline('***a** b *c*'), [
    { type: 'strong', children: [{ type: 'text', text: '*a' }] }, { type: 'text', text: ' b ' }, { type: 'em', children: [{ type: 'text', text: 'c' }] }
  ]);
});

test('行内：中文标点紧贴的粗体照常识别；词中的下划线、配不上的符号、单个 ~ 原样保留', () => {
  assert.deepEqual(parseInline('**注意：**这里'), [{ type: 'strong', children: [{ type: 'text', text: '注意：' }] }, { type: 'text', text: '这里' }]);
  for (const text of ['snake_case_name', '**没闭合', '2 * 3 * 4', '~单个~', 'a ** b **', '`没闭合']) {
    assert.deepEqual(parseInline(text), [{ type: 'text', text }], text);
  }
  assert.deepEqual(parseInline('\\*不是斜体\\* \\a'), [{ type: 'text', text: '*不是斜体* \\a' }], '反斜杠只转义标点');
});

test('行内：链接（含标题、尖括号地址、地址里的括号）、图片、尖括号自动链接；<br> 换行，其他 HTML 原样当文字', () => {
  assert.deepEqual(parseInline('[文档](https://a.example/x "标题") [维基](https://w.example/A_(b)) [空格](<a b>)'), [
    { type: 'link', href: 'https://a.example/x', children: [{ type: 'text', text: '文档' }] },
    { type: 'text', text: ' ' },
    { type: 'link', href: 'https://w.example/A_(b)', children: [{ type: 'text', text: '维基' }] },
    { type: 'text', text: ' ' },
    { type: 'link', href: 'a b', children: [{ type: 'text', text: '空格' }] }
  ]);
  assert.deepEqual(parseInline('![示意图](u.png) <https://x.example>'), [
    { type: 'image', alt: '示意图', href: 'u.png' },
    { type: 'text', text: ' ' },
    { type: 'link', href: 'https://x.example', children: [{ type: 'text', text: 'https://x.example' }] }
  ]);
  assert.deepEqual(parseInline('一<br>二<BR />三<b>粗</b>'), [
    { type: 'text', text: '一' }, { type: 'br' }, { type: 'text', text: '二' }, { type: 'br' }, { type: 'text', text: '三<b>粗</b>' }
  ]);
  assert.deepEqual(parseInline('[没有地址] [x]'), [{ type: 'text', text: '[没有地址] [x]' }]);
  assert.equal(plainText(parseInline('**a** `b` [c](d) ![e](f)')), 'a b c e');
});

test('行内：图片地址超长（如内嵌的 data: 图片）或还没写完时，照样只显示替代文字，地址不当正文显示', () => {
  const longHref = `data:image/png;base64,${'A'.repeat(3000)}`;
  assert.deepEqual(parseInline(`见![结构图](${longHref})后文`), [
    { type: 'text', text: '见' }, { type: 'image', alt: '结构图', href: '' }, { type: 'text', text: '后文' }
  ]);
  // 流式出字：替代文字完整、地址开始了但右括号还没到
  for (const partial of ['看图：![结构图](', '看图：![结构图](https://example.com/a', `看图：![结构图](${longHref}`]) {
    assert.deepEqual(parseInline(partial), [{ type: 'text', text: '看图：' }, { type: 'image', alt: '结构图', href: '' }], partial.slice(0, 40));
  }
  // 地址里有空白（不是合法地址）、替代文字没写完：照旧当文字
  for (const text of ['![图](a b) 后', '![结构']) assert.deepEqual(parseInline(text), [{ type: 'text', text }], text);
  // 链接不变：超长地址仍按文字显示（链接本来就显示地址）
  assert.equal(parseInline(`[文档](${longHref})`)[0].type, 'text');
  // 大量没写完的图片不会卡住
  const started = Date.now();
  parseInline('![a]('.repeat(50000));
  parseInline(`![a](${'x'.repeat(100000)}`.repeat(3));
  assert.ok(Date.now() - started < 3000);
});

// release/v3.2.27 集成审查第 2 轮 P2：地址写完了、可选的标题或右括号还没到（流式出字）时同样只显示替代文字
test('行内：图片地址写完、标题还没写完或右括号还没到时，同样只显示替代文字', () => {
  for (const partial of [
    '看图：![结构图](https://example.org/chart ', '看图：![结构图](https://example.org/chart "图',
    '看图：![结构图](https://example.org/chart "图表"', "看图：![结构图](https://example.org/chart '图",
    '看图：![结构图](https://example.org/chart (图', '看图：![结构图](<https://example.org/chart> "图',
    '看图：![结构图](<https://example.org/chart> "图表" '
  ]) {
    assert.deepEqual(parseInline(partial), [{ type: 'text', text: '看图：' }, { type: 'image', alt: '结构图', href: '' }], partial);
  }
  // 写完整的照常带地址识别；地址后面不是标题的照旧当文字
  assert.deepEqual(parseInline('![结构图](https://example.org/chart "图表")'), [{ type: 'image', alt: '结构图', href: 'https://example.org/chart' }]);
  for (const text of ['![图](a b) 后', '![图](a "t" b) 后']) assert.deepEqual(parseInline(text), [{ type: 'text', text }], text);
  const started = Date.now();
  parseInline('![a](b "'.repeat(50000));
  parseInline('![a](b (x '.repeat(50000));
  parseInline(`![a](<b> "${'x'.repeat(100000)}`.repeat(3));
  assert.ok(Date.now() - started < 3000);
});

// release/v3.2.27 集成审查第 1 轮 P2：尖括号写法的图片地址 ![图](<地址>) 同样只显示替代文字
test('行内：尖括号写法的图片地址超长或还没写完时，同样只显示替代文字', () => {
  const longHref = `data:image/png;base64,${'A'.repeat(3000)}`;
  assert.deepEqual(parseInline(`见![结构图](<${longHref}>)后文`), [
    { type: 'text', text: '见' }, { type: 'image', alt: '结构图', href: '' }, { type: 'text', text: '后文' }
  ]);
  // 流式出字：右尖括号还没到；右尖括号到了、右括号还没到
  for (const partial of ['看图：![结构图](<', '看图：![结构图](<https://example.com/a', `看图：![结构图](<${longHref}`,
    '看图：![结构图](<https://example.com/a>']) {
    assert.deepEqual(parseInline(partial), [{ type: 'text', text: '看图：' }, { type: 'image', alt: '结构图', href: '' }], partial.slice(0, 40));
  }
  // 完整的照常识别；尖括号里换行、又出现 < 的不是合法地址，照旧当文字
  assert.deepEqual(parseInline('![图](<https://example.org/a>)'), [{ type: 'image', alt: '图', href: 'https://example.org/a' }]);
  assert.deepEqual(parseInline('![图](<a<b>) 后'), [{ type: 'text', text: '![图](<a<b>) 后' }]);
  assert.equal(parseInline('![图](<a\nb>) 后').some((token) => token.type === 'image'), false);
  const started = Date.now();
  parseInline('![a](<'.repeat(50000));
  parseInline(`![a](<${'x'.repeat(100000)}`.repeat(3));
  assert.ok(Date.now() - started < 3000);
});

// release/v3.2.27 集成审查第 3 轮 P2 / P3：标题里有转义的引号、超长地址后面带标题、尖括号地址在扫描上限前后——写完整的与
//   流式出字的每个前缀都只显示替代文字，地址不当正文显示；图片之后的正文照常
test('行内：图片标题含转义引号、超长地址带标题、尖括号地址在长度上限前后，都只显示替代文字', () => {
  const leaked = (tokens, needle) => tokens.some((token) => token.type !== 'image' && JSON.stringify(token).includes(needle));
  const escaped = '看图：![图](https://example.org/p.png "名称含\\"引号\\"")';
  assert.deepEqual(parseInline(escaped), [{ type: 'text', text: '看图：' }, { type: 'image', alt: '图', href: 'https://example.org/p.png' }]);
  for (let length = '看图：![图]('.length; length <= escaped.length; length += 1) {
    assert.equal(leaked(parseInline(escaped.slice(0, length)), 'example.org'), false, escaped.slice(0, length));
  }
  // 链接的标题同样认转义的引号
  assert.deepEqual(parseInline('[文档](https://a.example/x "名\\"称")'), [
    { type: 'link', href: 'https://a.example/x', children: [{ type: 'text', text: '文档' }] }
  ]);
  // 超长地址后面带标题：标题与右括号一并略过；标题之后不是右括号时图片停在地址之后
  const longHref = `data:image/png;base64,${'A'.repeat(3000)}`;
  for (const title of [' "说明"', " '说明'", ' (说明)', '\n"说明" ']) {
    for (const href of [longHref, `<${longHref}>`]) {
      assert.deepEqual(parseInline(`见![结构图](${href}${title})后文`), [
        { type: 'text', text: '见' }, { type: 'image', alt: '结构图', href: '' }, { type: 'text', text: '后文' }
      ], `${href.slice(0, 6)}${JSON.stringify(title)}`);
    }
  }
  assert.deepEqual(parseInline(`见![结构图](${longHref} "说明" x)`), [
    { type: 'text', text: '见' }, { type: 'image', alt: '结构图', href: '' }, { type: 'text', text: '"说明" x)' }
  ]);
  // 地址在扫描上限前、上限处、上限后（尖括号与普通写法同一口径，按地址内容计长）
  for (const size of [2000, 2047, 2048, 2049, 3000]) {
    const href = 'h'.repeat(size);
    for (const text of [`见![图](<${href}>)后文`, `见![图](${href})后文`]) {
      const tokens = parseInline(text);
      assert.deepEqual(tokens.map((token) => token.type), ['text', 'image', 'text'], `${size} ${text.slice(0, 7)}`);
      assert.equal(plainText(tokens), '见图后文');
    }
  }
  const started = Date.now();
  parseInline(`![a](${'x'.repeat(3000)} "`.repeat(200));
  parseInline('![a](<b> "c\\"'.repeat(50000));
  assert.ok(Date.now() - started < 3000);
});

// release/v3.2.27 集成审查第 4 轮 P3：短地址带超长标题、地址里的括号恰在扫描上限处——写完整的同样只显示替代文字，图片之后的正文
//   照常；标题的收尾井号、不同长度的未配对反引号都是线性的
test('行内：短地址带超长标题、地址里的括号恰在扫描上限处，只显示替代文字；标题收尾井号与行内代码的解析是线性的', () => {
  const image = [{ type: 'text', text: '见' }, { type: 'image', alt: '图', href: '' }, { type: 'text', text: '后文' }];
  const leaked = (tokens) => tokens.some((token) => token.type !== 'image' && /pic|tttt/.test(JSON.stringify(token)));
  const longTitle = `见![图](pic "${'t'.repeat(2048)}")后文`;
  assert.deepEqual(parseInline(longTitle), image);
  for (let length = '见![图]('.length; length < longTitle.length; length += 97) {
    assert.equal(leaked(parseInline(longTitle.slice(0, length))), false, String(length));
  }
  assert.deepEqual(parseInline(`见![图]((${'h'.repeat(2047)})ABC)后文`), image);
  let started = Date.now();
  assert.equal(parseBlocks(`# 标题${' '.repeat(100000)}文字`)[0].text, `标题${' '.repeat(100000)}文字`);
  assert.ok(Date.now() - started < 1000);
  // 收尾井号照常去掉：前面是空白或就是整段时才算
  assert.deepEqual(['# 标题 ##', '# 标题#', '# ###', '## a \t##  '].map((line) => parseBlocks(line)[0].text), ['标题', '标题#', '', 'a']);
  const runs = Array.from({ length: 2500 }, (_, index) => `${'`'.repeat(index + 1)}x`).join(' ');
  started = Date.now();
  assert.equal(plainText(parseInline(runs)), runs);
  assert.ok(Date.now() - started < 1000);
});

// release/v3.2.27 集成审查第 5 轮 P2：图片地址在左括号的下一行、标题与右括号再各自另起一行（CommonMark 允许段内换行）：与写在
//   同一行时一样只显示替代文字，流式出字的每个前缀都不露出地址。P3：链接文字里很多没闭合的 *word、只在段尾有一个结束符时，
//   强调的结束符只在链接文字里找，不每次扫到段尾
test('行内：左括号后换行的图片地址只显示替代文字；链接文字里没闭合的强调不扫到段尾', () => {
  const multiLine = '见![图](\nhttps://example.com/pic.png\n"说明"\n)后文';
  assert.deepEqual(parseInline(multiLine), parseInline('见![图](https://example.com/pic.png "说明")后文'));
  for (let length = '见![图]('.length; length < multiLine.length; length += 1) {
    const tokens = parseInline(multiLine.slice(0, length));
    assert.equal(tokens.some((token) => token.type !== 'image' && JSON.stringify(token).includes('example')), false, String(length));
  }
  assert.deepEqual(parseInline('[文字](\n  https://example.com/a\n)').map((token) => [token.type, token.href]), [['link', 'https://example.com/a']]);
  const links = `${Array.from({ length: 14000 }, () => '[a *w](u)').join(' ')} x*`;
  const started = Date.now();
  const tokens = parseInline(links);
  assert.ok(Date.now() - started < 1000);
  assert.equal(tokens.length, 28000);
  assert.deepEqual(tokens[0], { type: 'link', href: 'u', children: [{ type: 'text', text: 'a *w' }] });
});

// release/v3.2.27 集成审查第 6 轮 P3：内外层共用末尾 *** 时，内层的强调结束符只算范围内的符号——越过范围末尾的结束符不按找到算，
//   未找到的记录生效，整体线性；解析结果不变（粗体里套着末尾的斜体）
test('行内：内外层共用末尾 *** 时强调结束符只算范围内的符号，解析是线性的', () => {
  const text = `**a ${'**w '.repeat(16000)}*x***`;
  const started = Date.now();
  const tokens = parseInline(text);
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(tokens.map((token) => token.type), ['strong']);
  assert.deepEqual(tokens[0].children.map((token) => token.type), ['text', 'em']);
  assert.equal(plainText(tokens), `a ${'**w '.repeat(16000)}x`);
});

// ---- 建节点 ----

test('渲染：段落换行用 <br>；链接只显示文字与浅色地址、不可点击；图片只显示替代文字；不建白名单外的标签', () => {
  const { html, doc } = renderHtml('第一行\n第二行 [文档](https://a.example) <https://b.example> ![图](https://c.example/x.png)');
  assert.equal(html, '<p>第一行<br>第二行 <span class="md-link">文档</span><span class="md-url">（https://a.example）</span> '
    + '<span class="md-link">https://b.example</span> <span class="md-image">[图片：图]</span></p>');
  assert.deepEqual([...new Set(doc.created)].filter((tag) => !ALLOWED_TAGS.has(tag)), []);
});

test('渲染：回复里的 HTML、脚本与 javascript: 链接都只是文字，不产生 a / img / script 等元素', () => {
  const hostile = '<script>alert(1)</script>\n\n<img src=x onerror="alert(2)">\n\n[点我](javascript:alert(3))\n\n<a href="https://evil.example">x</a>\n\n<iframe src="https://evil.example"></iframe>';
  const { html, doc, container } = renderHtml(hostile);
  assert.deepEqual([...new Set(doc.created)].filter((tag) => !ALLOWED_TAGS.has(tag)), []);
  for (const raw of ['<script>alert(1)</script>', '<img src=x onerror="alert(2)">', '<a href="https://evil.example">x</a>', '<iframe src="https://evil.example"></iframe>']) {
    assert.ok(container.textContent.includes(raw), `应原样显示：${raw}`);
  }
  assert.ok(html.includes('<span class="md-link">点我</span><span class="md-url">（javascript:alert(3)）</span>'));
});

test('渲染：列表（起始序号、任务框与文字同一行）、代码块、引用、表格与对齐', () => {
  assert.equal(renderHtml('3. 甲\n4. 乙').html, '<ol start="3"><li><p>甲</p></li><li><p>乙</p></li></ol>');
  assert.equal(renderHtml('- [x] 完成\n- [ ] 未完成').html,
    '<ul><li class="md-task"><p><span class="md-task-box">☑ </span>完成</p></li><li class="md-task"><p><span class="md-task-box">☐ </span>未完成</p></li></ul>');
  assert.equal(renderHtml('```\n<b>原样</b>\n```').html, '<pre class="md-pre"><code><b>原样</b></code></pre>');
  assert.equal(renderHtml('> 引用').html, '<blockquote><p>引用</p></blockquote>');
  assert.equal(renderHtml('| A | B |\n|:-|-:|\n| `1` | 2 |').html,
    '<div class="md-table-wrap"><table><thead><tr><th class="md-align-left">A</th><th class="md-align-right">B</th></tr></thead>'
    + '<tbody><tr><td class="md-align-left"><code class="md-code">1</code></td><td class="md-align-right">2</td></tr></tbody></table></div>');
});

test('流式渲染：每次多几个字再渲染，最终结果与一次渲染全文相同；没变的块原样复用', () => {
  const full = '# 标题\n\n第一段**粗体**与`代码`。\n\n- 项一\n- 项二\n  1. 子项\n\n```js\nconst a = 1;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> 引用结尾';
  const doc = createDocument();
  const container = new FakeNode(doc, 'DIV');
  let cache = null;
  let reused = 0;
  for (let length = 1; length <= full.length; length += 3) {
    const before = cache ? cache.nodes.slice() : [];
    cache = render(container, full.slice(0, length), cache);
    reused += cache.nodes.filter((node, index) => node === before[index]).length;
  }
  cache = render(container, full, cache);
  assert.equal(container.childNodes.map(serialize).join(''), renderHtml(full).html);
  assert.ok(reused > 0, '已经完成的块不重建');
  // 前面的块不变时节点原样保留
  const firstHeading = container.childNodes[0];
  cache = render(container, `${full}\n\n追加一段`, cache);
  assert.equal(container.childNodes[0], firstHeading);
  // 换成完全不同的内容：旧节点全部移除
  render(container, '全新', cache);
  assert.equal(container.childNodes.map(serialize).join(''), '<p>全新</p>');
  // 别的容器的缓存不用：整块重建
  const other = new FakeNode(doc, 'DIV');
  other.appendChild(doc.createTextNode('残留'));
  render(other, '内容', cache);
  assert.equal(other.childNodes.map(serialize).join(''), '<p>内容</p>');
});

test('病态输入不会卡住：大量未配对的符号、方括号、反引号、深层嵌套都在可接受的时间内解析完', () => {
  const cases = {
    stars: '*a '.repeat(33000),
    underscores: '_a '.repeat(33000),
    brackets: '['.repeat(100000),
    bracketText: '[a '.repeat(33000),
    backticks: '` '.repeat(50000),
    angles: '<a '.repeat(33000),
    tildes: '~~a '.repeat(25000),
    quotes: `${'> '.repeat(5000)}x`,
    lists: Array.from({ length: 1000 }, (_, index) => `${' '.repeat(index * 2)}- x`).join('\n')
  };
  for (const [name, text] of Object.entries(cases)) {
    const started = Date.now();
    const blocks = parseBlocks(text);
    for (const block of blocks) if (typeof block.text === 'string') parseInline(block.text);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `${name} 用时 ${elapsed}ms`);
  }
});
