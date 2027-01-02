'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const zlib = require('node:zlib');
const { parseHtml, nodeText, pdfh, pdfa } = require('../lib/ext-dom');
const { decodeBody } = require('../lib/response-body');
const { httpRequest } = require('../lib/sources/http');

test('解析源站标签时保留播放地址、CDATA、属性与普通文本，跳过注释', () => {
  const url = '第一集$https://example.test/video?a=1&b=2#第二集$https://example.test/next';
  const xml = '<video><!--ignored--><name>甲 &amp; 乙</name><dd><![CDATA[' + url + ']]></dd></video>';
  assert.equal(nodeText(parseHtml(xml)), '甲 & 乙' + url);
  const html = '<div><a href="/v?id=1&amp;x=2">A</a><br/><a>B</a></div>';
  assert.equal(pdfh(html, 'div&&a&&href'), '/v?id=1&x=2');
  assert.equal(pdfa(html, 'div&&a').length, 2);
  assert.equal(pdfa('<script>let s="<a>1</a>"</script><a>2</a>', 'a').length, 1);
  assert.equal(nodeText(parseHtml('甲 < 乙 <b>丙</b> <')), '甲 < 乙 丙 <');
});

test('源站返回残缺文本时按原文保留，焦点位清洗限制输入长度', async () => {
  const { clean } = await import('../renderer/js/home/showcase.js');
  assert.equal(clean('  文案&nbsp;<b>片名</b> '), '文案 片名');
  const start = performance.now();
  for (const marker of ['<', '<a', '</a', '<!--', '<![CDATA[']) {
    const input = marker.repeat(Math.floor(80000 / marker.length));
    assert.equal(nodeText(parseHtml(input)), input);
    assert(clean(input).length <= 2000);
  }
  assert(performance.now() - start < 1500, '处理残缺标签不应长时间阻塞主线程');
});

test('源站与字幕异步解压按解压后字节数限制，允许边界值并保留误标的明文', async () => {
  const text = Buffer.from('中文字幕 / example');
  for (const [enc, compress] of [['gzip', zlib.gzipSync], ['x-gzip', zlib.gzipSync],
    ['deflate', zlib.deflateSync], ['br', zlib.brotliCompressSync]]) {
    const data = compress(text);
    assert.deepEqual(await decodeBody(data, enc, text.length), text);
    await assert.rejects(decodeBody(data, enc, text.length - 1), /响应过大/);
  }
  assert.equal(await decodeBody(text, 'gzip'), text);
  assert.equal(await decodeBody(text), text);
});

test('订阅 HTTP 路径异步解压普通响应', async t => {
  const original = '{"sites":[{"key":"示例"}]}';
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Encoding': 'gzip' });
    res.end(zlib.gzipSync(original));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const res = await httpRequest('http://127.0.0.1:' + server.address().port + '/config');
  assert.equal(res.body.toString(), original);
});
