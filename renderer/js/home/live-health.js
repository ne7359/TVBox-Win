import { el, toast } from '../ui.js';
import { safeFetchJson } from '../spider.js';

const STATUS_TEXT = { ok: '可用', fail: '失败', unknown: '未测' };
const STATUS_CLASS = { ok: 'ok', fail: 'err', unknown: 'gray' };

function lineDetail(line) {
  if (line.status === 'fail') return line.error || '线路不可用';
  if (line.status === 'unknown') return '尚未体检';
  return [
    Number.isFinite(line.height) ? line.height + 'p' : '',
    Number.isFinite(line.bandwidth) ? Math.round(line.bandwidth / 1000) + ' kbps' : '',
    Number.isFinite(line.ms) ? line.ms + ' ms' : ''
  ].filter(Boolean).join(' · ');
}

export function showLiveHealth({ sourceUrl, group = 'g0' } = {}) {
  if (!sourceUrl) return toast('当前源配置尚未加载', 'err');

  const dialog = el('dialog', { class: 'tv-dialog live-health-dialog', 'aria-label': '直播线路体检' });
  const summary = el('span', { class: 'muted live-health-summary' }, '读取体检结果…');
  const host = el('div', { class: 'live-health-list' });
  const showFailed = el('input', { type: 'checkbox' });
  const probeButton = el('button', { class: 'btn sm primary' }, '重新体检');
  const clearButton = el('button', { class: 'btn sm' }, '清空结果');
  const closeButton = el('button', { class: 'btn sm', onclick: () => dialog.close() }, '关闭');

  let report = null;
  let busy = false;

  const draw = () => {
    probeButton.disabled = busy;
    clearButton.disabled = busy;
    probeButton.textContent = busy ? '体检中…' : '重新体检';
    host.replaceChildren();

    if (!report) {
      summary.textContent = '读取体检结果…';
      host.append(el('div', { class: 'muted' }, '正在读取当前分组…'));
      return;
    }

    const count = report.summary || {};
    summary.textContent = [
      `共 ${count.channels || 0} 个频道`,
      `${count.lines || 0} 条线路`,
      `可用 ${count.ok || 0}`,
      `失败 ${count.fail || 0}`,
      `未测 ${count.unknown || 0}`,
      report.truncated ? `仅显示前 ${count.channels} / ${report.totalChannels} 个频道` : ''
    ].filter(Boolean).join(' · ');

    const groups = report.groups || [];
    for (const groupReport of groups) {
      if (groups.length > 1) {
        host.append(el('div', { class: 'live-health-group-title' }, groupReport.name));
      }
      const channels = (groupReport.channels || []).filter(channel =>
        showFailed.checked || channel.status !== 'fail'
      );
      if (!channels.length) continue;

      for (const channel of channels) {
        const visibleLines = (channel.lines || []).filter(line =>
          showFailed.checked || line.status !== 'fail'
        );
        if (!visibleLines.length) continue;
        const hasOk = visibleLines.some(line => line.status === 'ok');
        const hasFail = visibleLines.some(line => line.status === 'fail');
        const channelText = hasOk && hasFail ? '部分可用' : STATUS_TEXT[channel.status] || '未测';
        const channelClass = hasOk ? 'ok' : STATUS_CLASS[channel.status] || 'gray';
        const row = el('div', { class: 'live-health-row' },
          el('div', { class: 'live-health-head' },
            el('strong', {}, channel.name),
            el('span', { class: `badge ${channelClass}` }, channelText)
          )
        );
        for (const line of visibleLines) {
          row.append(el('div', { class: 'live-health-line' },
            el('span', { class: `badge ${STATUS_CLASS[line.status] || 'gray'}` }, STATUS_TEXT[line.status] || '未测'),
            el('span', { class: 'source' }, line.source || '线路'),
            el('span', { class: 'detail' }, lineDetail(line))
          ));
        }
        host.append(row);
      }
    }
    if (!host.children.length) {
      host.append(el('div', { class: 'muted' },
        showFailed.checked ? '当前分组没有可显示的频道。' : '当前分组没有已确认可用的线路，勾选“显示无可用线路”查看失败详情。'
      ));
    }
  };

  const loadReport = async () => {
    const url = `/api/ext/live/report?src=${encodeURIComponent(sourceUrl)}&group=${encodeURIComponent(group || 'g0')}`;
    report = await safeFetchJson(url, null, 20000);
    draw();
  };

  const probe = async (force = true) => {
    if (busy) return;
    busy = true;
    draw();
    try {
      await safeFetchJson(
        `/api/ext/live/probe?src=${encodeURIComponent(sourceUrl)}`,
        { group: group || 'g0', force },
        35000
      );
      await loadReport();
      if (force) toast('直播线路体检完成', 'ok');
    } catch (error) {
      toast(`直播体检失败：${error.message || error}`, 'err', 4200);
    } finally {
      busy = false;
      draw();
    }
  };

  probeButton.addEventListener('click', () => probe(true));
  clearButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    draw();
    try {
      await safeFetchJson(`/api/ext/live/clear?src=${encodeURIComponent(sourceUrl)}`, {}, 10000);
      await loadReport();
      toast('已清空直播体检结果', 'ok');
    } catch (error) {
      toast(`清空失败：${error.message || error}`, 'err');
    } finally {
      busy = false;
      draw();
    }
  });
  showFailed.addEventListener('change', draw);

  dialog.append(
    el('div', { class: 'view-head' },
      el('h3', {}, '直播线路体检'),
      summary,
      el('span', { class: 'grow' }),
      closeButton
    ),
    el('div', { class: 'live-health-toolbar' },
      probeButton,
      clearButton,
      el('label', {}, showFailed, el('span', {}, '显示无可用线路'))
    ),
    host
  );
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  draw();
  dialog.showModal();
  loadReport().catch((error) => {
    summary.textContent = '读取失败';
    host.replaceChildren(el('div', { class: 'muted' }, error.message || String(error)));
  });
}
