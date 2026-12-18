// 绑定在操作按钮（或文件选择框）上，锁定整个流程，包括确认、读文件和连续请求。
export function busyAction(handler) {
  return async function (event) {
    const control = event.currentTarget;
    if (control.disabled || control.getAttribute('aria-busy') === 'true') return;
    control.disabled = true;
    control.setAttribute('aria-busy', 'true');
    control.classList.add('loading');
    try {
      return await handler.call(this, event);
    } finally {
      control.classList.remove('loading');
      control.removeAttribute('aria-busy');
      control.disabled = false;
    }
  };
}

// ===================== API 封装 =====================
export async function api(path, method = 'GET', body = null) {
  const signal = AbortSignal.timeout(60000);
  const opts = { method, headers: {}, signal };
  if (body != null) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  try {
    const res = await fetch(`/website/api${path}`, opts);
    let data = null;
    if (res.status !== 204) {
      try { data = await res.json(); }
      catch (err) { if (res.ok) throw err; }
    }
    if (!res.ok || (data && data.code && data.code !== 0 && data.code !== 200)) {
      throw new Error((data && (data.msg || data.message)) || `HTTP ${res.status}`);
    }
    return data;
  } catch (err) {
    if (signal.aborted) throw new Error('请求超时，请先确认操作结果再重试');
    throw err;
  }
}
