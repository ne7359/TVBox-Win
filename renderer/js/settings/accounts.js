import { $, el, toast, openModal, closeModal } from '../ui.js';
import { api, busyAction } from './api.js';

// ===================== 网盘账号 =====================
const PROVIDERS = [
  { id: 'quark', name: '夸克网盘', icon: '🌩️', qr: 'quark', manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }] },
  { id: 'uc', name: 'UC 网盘', icon: '🔵', qr: 'ucCookie', qrAlt: [{ label: 'TV Token 扫码', provider: 'ucToken' }],
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }, { key: 'token', label: 'TV Token', type: 'textarea' }, { key: 'refreshtoken', label: 'Refresh Token', type: 'textarea' }],
    clearAll: { path: '/uc', label: '清除 UC 全部配置' } },
  { id: 'baidu', name: '百度网盘', icon: '🔴', qr: 'baidu', manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }] },
  { id: 'pan115', name: '115 网盘', icon: '🟢', qr: 'pan115', manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea', path: '/pan115/cookie' }] },
  { id: 'pan123', name: '123 网盘', icon: '🟡', account: { path: '/pan123/account', clear: '清除账号和密码' },
    fields: [{ key: 'account', label: '账号' }, { key: 'password', label: '密码', type: 'password' }] },
  { id: 'pan123ziyuan', name: '123 分享社区', icon: '🟤',
    fields: [{ key: 'cookie', label: 'Cookie（pan1.me）', type: 'textarea' }] },
  { id: 'pan189', name: '天翼云盘', icon: '🟠', qr: 'pan189', manual: true, sms: 'pan189', account: { path: '/pan189/account', clear: '清除账号和 Cookie' },
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea', path: '/pan189/cookie' }, { key: 'account', label: '账号' }, { key: 'password', label: '密码', type: 'password' }] },
  { id: 'new139', name: '移动云盘', icon: '🔵', sms: 'new139',
    fields: [{ key: 'session', label: '会话（自动）', type: 'textarea', readonly: true }] },
  { id: 'guangya', name: '光鸭网盘', icon: '🦆', qr: 'guangya', manual: true, sms: 'guangya',
    fields: [{ key: 'token', label: 'Token（JSON）', type: 'textarea', path: '/guangya/token' }] },
  { id: 'thunder', name: '迅雷云盘', icon: '⚡', sms: 'thunder',
    fields: [{ key: 'config', label: 'thunderCfg（JSON）', type: 'textarea', path: '/thunder/config', clearPath: '/thunder' }] },
  { id: 'woniu4k', name: '蜗牛影视', icon: '🐌', verifyLogin: true,
    fields: [{ key: 'account', label: '账号' }, { key: 'password', label: '密码', type: 'password' }, { key: 'cookie', label: 'Cookie', type: 'textarea' }] },
  { id: 'bili', name: '哔哩哔哩', icon: '📺', qr: 'bili', qrDedicated: true, manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea', path: '/bili/cookie' }] }
];

let panStatus = null, panCreds = null;

async function refreshPans() {
  const grid = $('#provGrid');
  grid.innerHTML = '';
  grid.append(el('div', { class: 'muted', style: { gridColumn: '1/-1', padding: '20px', textAlign: 'center' } }, '加载中…'));
  try {
    const [s, c] = await Promise.all([api('/status'), api('/credentials')]);
    panStatus = s.data || {}; panCreds = c.data || {};
  } catch (e) {
    grid.innerHTML = '';
    grid.append(el('div', { class: 'mono-note' }, `后端接口暂不可用：${e.message}\n请确认应用完全启动后重试。`));
    return;
  }
  grid.innerHTML = '';
  for (const p of PROVIDERS) {
    const st = (panStatus.providers && panStatus.providers[p.id]) || {};
    const badge = st.login ? 'ok' : (st.configured ? 'bad' : 'warn');
    grid.append(el('div', { class: 'prov-card', onclick: () => openProvider(p) },
      el('div', { class: 'pc-head' },
        el('span', { style: { fontSize: '22px' } }, p.icon),
        el('span', { class: 'pc-name' }, p.name),
        el('span', { class: `status-badge ${badge}` })),
      el('div', { class: 'pc-state' }, st.state || (st.login ? '已登录' : st.configured ? '已配置但疑似失效' : '未配置'))
    ));
  }
}

function openProvider(p) {
  $('#provTitle').textContent = `${p.icon} ${p.name}`;
  const body = $('#provBody');
  const foot = $('#provFoot');
  body.innerHTML = '';
  foot.innerHTML = '';
  const creds = panCreds[p.id] || {};
  const fieldInputs = {};   // f.key → input 元素（登录按钮必须读当前值，不能按索引/快照取）

  // 二维码登录区
  if (p.qr) {
    const qrBox = el('div', { class: 'qr-box hidden', id: 'qrBox' });
    body.append(el('div', { class: 'row', style: { marginBottom: '10px' } },
      el('button', { class: 'btn primary', onclick: busyAction(() => startQr(p, p.qr)) }, '扫码登录'),
      ...(p.qrAlt || []).map(a => el('button', { class: 'btn', onclick: busyAction(() => startQr(p, a.provider)) }, a.label)),
      p.manual ? el('span', { class: 'muted', style: { fontSize: '12px' } }, '（扫码后需手动确认）') : null
    ));
    body.append(qrBox);
  }

  // 字段表单
  for (const f of p.fields) {
    const val = creds[f.key] || '';
    const input = el(f.type === 'textarea' ? 'textarea' : 'input', {
      class: 'input grow',
      rows: f.type === 'textarea' ? 3 : null,
      type: f.type === 'password' ? 'password' : 'text',
      value: f.type === 'textarea' ? undefined : val,
      placeholder: f.readonly ? '由登录流程自动写入' : `输入${f.label}`
    });
    if (f.type === 'textarea') input.value = val;
    if (f.readonly) input.readOnly = true;
    fieldInputs[f.key] = input;
    const row = el('div', { class: 'pv-form-row' }, el('label', {}, f.label), input);
    body.append(row);
    // 123、天翼的账密必须成对提交。移动云盘的会话由短信登录创建。
    if (f.readonly || (p.account && (f.key === 'account' || f.key === 'password'))) continue;
    const path = f.path || `/credential/${p.id}/${f.key}`;
    row.append(
      el('button', { class: 'btn sm', onclick: busyAction(async () => {
        if (!input.value.trim()) return toast(`请输入${f.label}，或点击清除`, 'warn');
        try {
          await api(path, 'PUT', { value: input.value });
          toast(`已保存 ${f.label}`, 'ok');
          await refreshPans();
        } catch (e) { toast(`保存失败：${e.message}`, 'err'); }
      }) }, '保存'),
      el('button', { class: 'btn sm danger', onclick: busyAction(async () => {
        if (p.id === 'thunder' && !confirm('确定清除迅雷登录？')) return;
        try {
          await api(f.clearPath || path, 'DELETE');
          input.value = '';
          toast(`已清除 ${f.label}`, 'ok');
          await refreshPans();
        } catch (e) { toast(`清除失败：${e.message}`, 'err'); }
      }) }, '清除')
    );
  }

  // 账号密码登录（带验证码：蜗牛）
  if (p.account || p.verifyLogin) {
    const row = el('div', { class: 'row', style: { marginTop: '10px' } });
    if (p.verifyLogin) {
      const capImg = el('img', { style: { height: '36px', borderRadius: '6px', display: 'none' } });
      const capInput = el('input', { class: 'input', placeholder: '验证码', style: { width: '110px' } });
      const taskIdHolder = { v: '' };
      row.append(
        el('button', { class: 'btn', onclick: busyAction(async () => {
          try {
            const r = await api('/woniu4k/verify');
            taskIdHolder.v = r.data.taskId;
            capImg.src = r.data.image;
            capImg.style.display = 'block';
          } catch (e) { toast(`获取验证码失败：${e.message}`, 'err'); }
        }) }, '获取验证码'),
        capImg, capInput,
        el('button', { class: 'btn primary', onclick: busyAction(async () => {
          try {
            await api('/woniu4k/login', 'PUT', {
              account: fieldInputs.account.value,
              password: fieldInputs.password.value,
              verify: capInput.value, taskId: taskIdHolder.v
            });
            toast('蜗牛登录成功', 'ok'); closeModal($('#provOverlay')); refreshPans();
          } catch (e) { toast(`登录失败：${e.message}`, 'err'); }
        }) }, '登录')
      );
      body.append(el('div', { class: 'pv-form-row' }, el('label', {}, '验证码登录'), row));
    } else {
      row.append(el('button', { class: 'btn primary', onclick: busyAction(async () => {
        const account = fieldInputs.account.value.trim(), password = fieldInputs.password.value.trim();
        if (!account || !password) return toast('请输入账号和密码', 'warn');
        try {
          const r = await api(p.account.path, 'PUT', { account, password });
          if (r && r.sms) { toast('需要短信验证，请在短信登录区完成', 'warn', 4000); }
          else { toast('已保存并登录', 'ok'); closeModal($('#provOverlay')); await refreshPans(); }
        } catch (e) { toast(`失败：${e.message}`, 'err'); }
      }) }, '保存并登录'),
      el('button', { class: 'btn danger', onclick: busyAction(async () => {
        if (!confirm(`确定要${p.account.clear}吗？`)) return;
        try {
          await api(p.account.path, 'DELETE');
          for (const input of Object.values(fieldInputs)) input.value = '';
          toast('已清除', 'ok');
          await refreshPans();
        } catch (e) { toast(`清除失败：${e.message}`, 'err'); }
      }) }, p.account.clear));
      body.append(el('div', { class: 'pv-form-row' }, el('label', {}, '账密登录'), row));
    }
  }

  // 短信登录区
  if (p.sms) {
    body.append(buildSmsFlow(p, fieldInputs));
  }

  // 清除全部
  if (p.clearAll) {
    foot.append(el('button', { class: 'btn danger', onclick: busyAction(async () => {
      if (!confirm(`确定${p.clearAll.label}？`)) return;
      try { await api(p.clearAll.path, 'DELETE'); toast('已清除', 'ok'); closeModal($('#provOverlay')); refreshPans(); }
      catch (e) { toast(`失败：${e.message}`, 'err'); }
    }) }, p.clearAll.label));
  }
  foot.append(el('button', { class: 'btn primary', onclick: () => { closeModal($('#provOverlay')); refreshPans(); } }, '完成'));
  openModal($('#provOverlay'));
}
$('#btnProvClose').addEventListener('click', () => { closeModal($('#provOverlay')); refreshPans(); });

// ---- 扫码 ----
let qrTimer = 0;
async function startQr(p, provider) {
  clearTimeout(qrTimer);
  const box = $('#qrBox');
  if (!box) return;
  box.classList.remove('hidden');
  box.innerHTML = '';
  box.append(el('div', { class: 'spinner' }), el('div', { class: 'qr-tip' }, '正在获取二维码…'));
  try {
    const r = p.qrDedicated
      ? await api('/bili/login/start', 'POST', {})
      : await api('/login/start', 'POST', { provider });
    if (!r || (!r.qrImage && !r.qrUrl)) throw new Error(r && r.msg || '未返回二维码');
    box.innerHTML = '';
    if (r.qrImage) box.append(el('img', { src: r.qrImage }));
    box.append(el('div', { class: 'qr-tip' }, p.manual
      ? '请用对应 App 扫码，并在手机上确认后，点击下方按钮'
      : '请用对应 App 扫码，确认后自动完成…'));
    const taskId = r.taskId;
    if (p.manual) {
      box.append(el('button', { class: 'btn primary', onclick: busyAction(() => pollQr(p, provider, taskId, true)) }, '我已扫码确认'));
    } else {
      pollQrLoop(p, provider, taskId);
    }
  } catch (e) {
    box.innerHTML = '';
    box.append(el('div', { class: 'qr-tip' }, `获取二维码失败：${e.message}`));
  }
}

function pollQrLoop(p, provider, taskId, attempt = 0) {
  // 弹窗已关闭：停止轮询（否则后台空转最长 5 分钟，重开后还会对着已重建的 DOM 继续跑）
  const overlayOpen = () => { const o = $('#provOverlay'); return !!o && o.classList.contains('open'); };
  if (!overlayOpen()) return;
  if (attempt > 200) {   // 约 5 分钟后停止轮询
    const box = $('#qrBox');
    if (box) {
      box.innerHTML = '';
      box.append(el('div', { class: 'qr-tip', style: { color: 'var(--warn)' } }, '轮询超时，请重新获取二维码'));
    }
    return;
  }
  qrTimer = setTimeout(async () => {
    if (!overlayOpen()) return;
    const done = await pollQr(p, provider, taskId, false);
    if (!done) pollQrLoop(p, provider, taskId, attempt + 1);
  }, 1500);
}

async function pollQr(p, provider, taskId, manual) {
  const box = $('#qrBox');
  try {
    const r = p.qrDedicated
      ? await api('/bili/login/poll', 'POST', { taskId })
      : await api('/login/poll', 'POST', { provider, taskId });
    const status = r && r.status;
    if (status === 'success') {
      box.innerHTML = '';
      box.append(el('div', { class: 'qr-tip', style: { color: 'var(--ok)' } }, '登录成功！凭证已保存'));
      toast(`${p.name} 扫码登录成功`, 'ok');
      refreshPans();
      return true;
    }
    if (status === 'expired' || status === 'error') {
      box.innerHTML = '';
      box.append(el('div', { class: 'qr-tip', style: { color: 'var(--err)' } }, (r && r.msg) || '二维码已过期，请重新获取'));
      return true;
    }
    if (manual) {
      // 手动确认模式：单次查询
      const tip = box.querySelector('.qr-tip');
      if (tip) tip.textContent = r && r.msg ? `状态：${r.msg}` : '尚未确认，请扫码后在手机上确认…';
      return false;
    }
    return false;
  } catch (e) {
    if (manual) { toast(`查询失败：${e.message}`, 'err'); return true; }
    return false;
  }
}

// ---- 短信流程 ----
function buildSmsFlow(p, fieldInputs) {
  const wrap = el('div', { style: { marginTop: '14px', borderTop: '1px solid var(--line)', paddingTop: '14px' } });
  wrap.append(el('div', { class: 'muted', style: { fontSize: '12px', marginBottom: '10px' } }, '📱 短信登录'));
  const code = el('input', { class: 'input', placeholder: '验证码', style: { width: '110px' } });
  if (p.sms === 'pan189') {
    // 天翼由账号登录触发短信，没有单独的发送接口。
    wrap.append(el('div', { class: 'row' }, code,
      el('button', { class: 'btn primary', onclick: busyAction(async () => {
        if (!code.value.trim()) return toast('请先使用账号登录，再输入短信验证码', 'warn');
        try {
          await api('/pan189/sms/login', 'POST', { code: code.value.trim() });
          toast('登录成功', 'ok');
          closeModal($('#provOverlay'));
          await refreshPans();
        } catch (e) { toast(`登录失败：${e.message}`, 'err'); }
      }) }, '验证短信')));
    return wrap;
  }
  const phone = el('input', { class: 'input', placeholder: '手机号', style: { width: '160px' } });
  const row = el('div', { class: 'row wrap' }, phone);
  const extra = el('div', {});
  let loginHeaders = null, taskId = '';

  row.append(el('button', { class: 'btn', onclick: busyAction(async () => {
    try {
      extra.innerHTML = '';
      if (p.sms === 'new139') {
        const r = await api('/new139/sms/send', 'POST', { phone: phone.value });
        loginHeaders = r.loginHeaders || null;
        if (r.captchaUrl) {
          const frame = el('iframe', { src: r.captchaUrl, style: { width: '100%', height: '260px', border: 'none', borderRadius: '10px', background: '#fff' } });
          extra.append(el('div', { class: 'muted', style: { fontSize: '12px', margin: '8px 0' } }, '检测到滑块验证，请在下方完成后再输入短信验证码：'), frame);
        }
      } else if (p.sms === 'guangya') {
        const r = await api('/guangya/sms/send', 'POST', { phone: phone.value });
        taskId = r.taskId;
      } else {
        await api('/thunder/sms/send', 'POST', { mobile: phone.value });
      }
      toast('验证码已发送', 'ok');
    } catch (e) { toast(`发送失败：${e.message}`, 'err'); }
  }) }, '发送验证码'));
  row.append(code);
  row.append(el('button', { class: 'btn primary', onclick: busyAction(async () => {
    try {
      if (p.sms === 'new139') {
        await api('/new139/login', 'POST', { phone: phone.value, code: code.value, headers: loginHeaders });
      } else if (p.sms === 'guangya') {
        if (!taskId) return toast('请先发送验证码', 'warn');
        await api('/guangya/sms/login', 'POST', { taskId, code: code.value });
      } else {
        await api('/thunder/sms/login', 'POST', { code: code.value });
      }
      toast('登录成功', 'ok');
      closeModal($('#provOverlay'));
      await refreshPans();
    } catch (e) { toast(`登录失败：${e.message}`, 'err'); }
  }) }, '登录'));

  if (p.sms === 'new139') {
    row.append(el('button', { class: 'btn', onclick: busyAction(async () => {
      try { await api('/new139/refresh', 'POST', {}); toast('已刷新登录态', 'ok'); } catch (e) { toast(`失败：${e.message}`, 'err'); }
    }) }, '刷新登录'));
    row.append(el('button', { class: 'btn', onclick: busyAction(async () => {
      try { await api('/new139/device/reset', 'POST', {}); toast('设备信息已重建', 'ok'); } catch (e) { toast(`失败：${e.message}`, 'err'); }
    }) }, '重建设备'));
    row.append(el('button', { class: 'btn danger', onclick: busyAction(async () => {
      if (!confirm('确定清除移动云盘会话？')) return;
      try {
        await api('/new139/session', 'DELETE');
        fieldInputs.session.value = '';
        toast('已清除', 'ok');
        await refreshPans();
      } catch (e) { toast(`失败：${e.message}`, 'err'); }
    }) }, '清除会话'));
  }
  wrap.append(row, extra);
  return wrap;
}

export { refreshPans };
