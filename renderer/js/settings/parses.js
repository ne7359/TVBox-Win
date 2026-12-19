import { $, el, toast } from '../ui.js';
import * as store from '../store.js';
import { safeFetchJson } from '../spider.js';

let initialized = false;
let items = [];
let sampleTarget = 'https://v.qq.com/x/cover/mzc00200mp8vo9b.html';
let loading = false;

function activeSourceUrl() {
  const sources = store.getSources();
  const index = store.getActiveSourceIdx();
  return sources[index]?.url || '';
}

function endpoint(action) {
  const src = activeSourceUrl();
  return `/api/ext/parse/${action}${src ? `?src=${encodeURIComponent(src)}` : ''}`;
}

function typeLabel(type) {
  if (type === 0) return '浏览器嗅探';
  if (type === 2) return 'HTTP 解析（兼容）';
  if (type === 1) return 'HTTP 解析';
  return `类型 ${type}`;
}

function statView(stat) {
  const ok = Number(stat?.ok) || 0;
  const fail = Number(stat?.fail) || 0;
  const total = ok + fail;
  if (!total) return { text: '尚无战绩', cls: 'gray' };
  const rate = Math.round(ok * 100 / total);
  return {
    text: `成功 ${rate}% · ${ok}/${total} · 最近 ${Math.max(0, Number(stat.lastMs) || 0)} ms`,
    cls: rate >= 70 ? 'ok' : rate >= 40 ? 'warn' : 'err'
  };
}

function applyData(data) {
  items = Array.isArray(data?.parses) ? data.parses : [];
  if (data?.sampleTarget) {
    sampleTarget = data.sampleTarget;
    const input = $('#parseTestTarget');
    if (input && !input.value.trim()) input.value = sampleTarget;
  }
  render();
}

function render() {
  const host = $('#parseList');
  if (!host) return;
  const source = activeSourceUrl();
  const configured = items.filter(item => item.origin === 'config').length;
  const custom = items.filter(item => item.origin === 'custom').length;
  $('#parseCount').textContent = source
    ? `${items.length} 条 · 订阅 ${configured} · 自定义 ${custom}`
    : '未选择源配置';
  $('#parseCustomCount').textContent = `已添加 ${custom} / 50`;

  host.replaceChildren();
  if (!source) {
    host.append(el('div', { class: 'muted tip' }, '请先在「应用设置」中添加并启用一个源配置。'));
    return;
  }
  if (!items.length) {
    host.append(el('div', { class: 'muted tip' }, '当前订阅没有解析接口。播放页无法直接提取地址时，会在下面添加的接口中按战绩依次尝试。'));
    return;
  }

  for (const item of items) {
    const stat = statView(item.stat);
    const flags = Array.isArray(item.flags) ? item.flags : [];
    const row = el('div', { class: 'parse-row' },
      el('div', { class: 'parse-main' },
        el('div', { class: 'parse-title' },
          el('strong', {}, item.name || item.url),
          el('span', { class: `badge ${item.origin === 'custom' ? 'acc' : 'gray'}` },
            item.origin === 'custom' ? '自定义' : '订阅'),
          el('span', { class: 'badge gray' }, typeLabel(item.type)),
          el('span', { class: `badge ${stat.cls}` }, stat.text)
        ),
        el('div', { class: 'parse-url muted ellipsis', title: item.url }, item.url),
        flags.length ? el('div', { class: 'parse-flags' },
          ...flags.map(flag => el('span', { class: 'badge acc' }, `线路 · ${flag}`))
        ) : el('div', { class: 'parse-flags muted' }, '通配解析'),
        item.stat?.lastError ? el('div', {
          class: 'parse-error muted',
          title: item.stat.lastError
        }, `最近错误：${item.stat.lastError}`) : null
      ),
      el('div', { class: 'parse-actions' },
        el('button', {
          class: 'btn sm',
          onclick: (event) => testItem(item, event.currentTarget)
        }, '测试'),
        item.origin === 'custom' ? el('button', {
          class: 'btn sm danger',
          onclick: () => removeItem(item)
        }, '删除') : null
      )
    );
    host.append(row);
  }
}

async function refreshParses() {
  if (loading) return;
  loading = true;
  try {
    const data = await safeFetchJson(endpoint('list'), null, 15000);
    applyData(data);
  } catch (error) {
    const host = $('#parseList');
    if (host) host.replaceChildren(el('div', { class: 'muted tip' }, `读取解析接口失败：${error.message || error}`));
    $('#parseCount').textContent = '读取失败';
  } finally {
    loading = false;
  }
}

async function testItem(item, button) {
  if (!button || button.disabled) return;
  const input = $('#parseTestTarget');
  const target = input?.value.trim() || sampleTarget;
  if (!/^https?:\/\//i.test(target)) {
    return toast('测试目标需要是 http(s):// 播放页地址', 'err');
  }
  button.disabled = true;
  button.textContent = '测试中…';
  try {
    const result = await safeFetchJson(endpoint('test'), { url: item.url, target }, 30000);
    if (result.ok) toast(`「${item.name || item.url}」测试成功 · ${result.ms} ms`, 'ok');
    else toast(`「${item.name || item.url}」测试失败：${result.error || '没有拿到播放地址'}`, 'err', 5200);
    await refreshParses();
  } catch (error) {
    toast(`测试失败：${error.message || error}`, 'err', 4800);
  } finally {
    button.disabled = false;
    button.textContent = '测试';
  }
}

async function removeItem(item) {
  if (!confirm(`删除自定义解析接口「${item.name || item.url}」？`)) return;
  try {
    const data = await safeFetchJson(endpoint('remove'), { url: item.url }, 15000);
    applyData(data);
    toast('已删除自定义解析接口', 'ok');
  } catch (error) {
    toast(`删除失败：${error.message || error}`, 'err');
  }
}

async function addItem() {
  const name = $('#parseName').value.trim();
  const url = $('#parseUrl').value.trim();
  const type = Number($('#parseType').value) || 1;
  const flags = $('#parseFlags').value
    .split(/[,，|]/)
    .map(value => value.trim())
    .filter(Boolean);
  if (!url) return toast('请填写解析接口地址', 'err');
  if (!/^https?:\/\//i.test(url)) return toast('解析接口地址需要以 http(s):// 开头', 'err');
  const button = $('#btnParseAdd');
  button.disabled = true;
  button.textContent = '添加中…';
  try {
    const data = await safeFetchJson(endpoint('add'), { name, url, type, flags }, 15000);
    applyData(data);
    $('#parseName').value = '';
    $('#parseUrl').value = '';
    $('#parseFlags').value = '';
    toast('已添加自定义解析接口', 'ok');
  } catch (error) {
    toast(`添加失败：${error.message || error}`, 'err', 4200);
  } finally {
    button.disabled = false;
    button.textContent = '添加';
  }
}

export function initParseSettings() {
  if (initialized) return;
  initialized = true;
  $('#btnParseRefresh').addEventListener('click', refreshParses);
  $('#btnParseAdd').addEventListener('click', addItem);
  $('#btnParseReset').addEventListener('click', async () => {
    if (!confirm('重置所有解析接口的成功率与延迟战绩？')) return;
    try {
      await safeFetchJson(endpoint('reset-stats'), {}, 15000);
      await refreshParses();
      toast('解析战绩已重置', 'ok');
    } catch (error) {
      toast(`重置失败：${error.message || error}`, 'err');
    }
  });
  $('#parseUrl').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') addItem();
  });
  $('#parseFlags').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') addItem();
  });
}

export { refreshParses };
