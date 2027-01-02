import { el, toast } from './ui.js';

function field(label, control, hint = '') {
  return el('label', { class: 'pan-source-field' },
    el('span', { class: 'pan-source-label' }, label),
    control,
    hint ? el('span', { class: 'pan-source-hint' }, hint) : null);
}

export function openPanSourceDialog({ onSave } = {}) {
  if (!window.tvboxNative?.createPanSource) {
    toast('请在 TVBox Win 应用内配置网盘资源', 'err');
    return;
  }

  const nameInput = el('input', { id: 'panSourceName', class: 'input', maxlength: 80, placeholder: '留空则使用接口域名' });
  const baseInput = el('input', {
    id: 'panSourceBase', class: 'input', type: 'url', required: true,
    placeholder: 'https://your-api.example'
  });
  const searchPathInput = el('input', {
    id: 'panSourceSearchPath', class: 'input', required: true,
    placeholder: '/search?q={q}&page={page}&pageSize={pageSize}'
  });
  const detailPathInput = el('input', {
    id: 'panSourceDetailPath', class: 'input', placeholder: '/detail/{id}（可选）'
  });
  const linkPathInput = el('input', {
    id: 'panSourceLinkPath', class: 'input', required: true, placeholder: '/link'
  });
  const searchMethod = el('select', { id: 'panSourceSearchMethod', class: 'input' },
    el('option', { value: 'GET' }, 'GET'),
    el('option', { value: 'POST' }, 'POST'));
  const linkMethod = el('select', { id: 'panSourceLinkMethod', class: 'input' },
    el('option', { value: 'POST' }, 'POST'),
    el('option', { value: 'GET' }, 'GET'));
  const searchBody = el('textarea', {
    id: 'panSourceSearchBody', class: 'input', rows: 3,
    placeholder: '{"q":"{q}","page":"{page}","pageSize":"{pageSize}"}'
  });
  searchBody.value = '{"q":"{q}","page":"{page}","pageSize":"{pageSize}","pan":"{pan}","exact":"{exact}"}';
  const linkBody = el('textarea', { id: 'panSourceLinkBody', class: 'input', rows: 2, placeholder: '{"id":"{id}"}' });
  linkBody.value = '{"id":"{id}"}';
  const searchBodyField = field('搜索请求体', searchBody, 'POST 时发送，可使用 {q}、{page} 等占位符');
  const linkBodyField = field('取链请求体', linkBody, 'POST 时发送，可使用 {id} 占位符');
  const pageSizeInput = el('input', { id: 'panSourcePageSize', class: 'input', type: 'number', min: 1, max: 50, value: 10 });
  const panInput = el('input', { id: 'panSourcePan', class: 'input', value: 'all', placeholder: 'all' });
  const exactInput = el('input', { id: 'panSourceExact', type: 'checkbox', checked: true });
  const headersInput = el('textarea', {
    id: 'panSourceHeaders', class: 'input', rows: 3, placeholder: '{"Authorization":"Bearer ..."}'
  });

  const syncBodies = () => {
    searchBodyField.classList.toggle('hidden', searchMethod.value !== 'POST');
    linkBodyField.classList.toggle('hidden', linkMethod.value !== 'POST');
  };
  searchMethod.addEventListener('change', syncBodies);
  linkMethod.addEventListener('change', syncBodies);

  const error = el('div', { class: 'pan-source-error', role: 'alert' });
  const save = el('button', { id: 'btnPanSourceSave', class: 'btn primary' }, '添加并启用');
  const cancel = el('button', { id: 'btnPanSourceCancel', class: 'btn' }, '取消');
  const dialog = el('dialog', {
    id: 'panSourceDialog', class: 'modal pan-source-dialog', 'aria-labelledby': 'panSourceTitle'
  },
    el('div', { class: 'modal-head' }, el('span', { id: 'panSourceTitle' }, '配置网盘资源搜索')),
    el('div', { class: 'modal-body pan-source-body' },
      el('div', { class: 'pan-source-note' },
        '接口由你自行提供并确认有权使用。应用不内置第三方地址；未配置时不会发起网盘搜索请求。'),
      el('div', { class: 'pan-source-grid' },
        field('配置名称', nameInput),
        field('接口基础地址', baseInput, '支持 HTTP(S)，填写你自己的 API 根地址')),
      field('搜索接口', searchPathInput,
        '支持 {q}、{page}、{pageSize}、{pan}、{exact} 占位符，相对地址会拼接基础地址'),
      el('div', { class: 'pan-source-grid' },
        field('搜索方式', searchMethod),
        field('资源详情接口', detailPathInput, '可选，支持 {id}')),
      el('div', { class: 'pan-source-grid' },
        field('取链接口', linkPathInput, '支持 {id}'),
        field('取链方式', linkMethod)),
      searchBodyField,
      linkBodyField,
      el('details', { class: 'pan-source-advanced' },
        el('summary', {}, '高级设置'),
        el('div', { class: 'pan-source-grid' },
          field('每页条数', pageSizeInput, '1 至 50'),
          field('默认网盘筛选', panInput, '使用 {pan} 时发送'),
          field('精确匹配', exactInput, '使用 {exact} 时发送')),
        field('自定义请求头', headersInput, 'JSON 对象，包含请求所需认证信息；会随本地配置备份保存')),
      error),
    el('div', { class: 'modal-foot' }, cancel, save));

  const close = () => dialog.close();
  cancel.onclick = close;
  dialog.addEventListener('click', e => { if (e.target === dialog) close(); });
  dialog.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  save.onclick = async () => {
    if (save.disabled) return;
    error.textContent = '';
    save.disabled = true;
    save.textContent = '正在保存…';
    try {
      const result = await window.tvboxNative.createPanSource({
        name: nameInput.value.trim(),
        baseUrl: baseInput.value.trim(),
        searchPath: searchPathInput.value.trim(),
        detailPath: detailPathInput.value.trim(),
        linkPath: linkPathInput.value.trim(),
        searchMethod: searchMethod.value,
        searchBody: searchMethod.value === 'POST' ? searchBody.value : '',
        linkMethod: linkMethod.value,
        linkBody: linkMethod.value === 'POST' ? linkBody.value : '',
        pageSize: Number(pageSizeInput.value) || 10,
        pan: panInput.value.trim() || 'all',
        exact: exactInput.checked,
        headers: headersInput.value.trim() || '{}'
      });
      if (result?.error) throw Error(result.error);
      await onSave?.(result.source || result);
      dialog.close();
    } catch (e) {
      error.textContent = String(e?.message || e);
    } finally {
      save.disabled = false;
      save.textContent = '添加并启用';
    }
  };

  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  syncBodies();
  dialog.showModal();
  baseInput.focus();
}
