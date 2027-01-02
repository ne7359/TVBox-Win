const test = require('node:test');
const assert = require('node:assert/strict');

test('设置请求覆盖响应体读取，超时和异常均解除操作锁', async t => {
  const { api, busyAction } = await import('../renderer/js/settings/api.js');
  const abort = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 60000);
    return abort.signal;
  });
  let requests = 0;
  t.mock.method(global, 'fetch', async (_, { signal }) => {
    requests++;
    assert.equal(signal, abort.signal);
    return { ok: true, status: 200, json() {
      abort.abort();
      throw signal.reason;
    } };
  });
  const attrs = new Map();
  const control = {
    classList: { add() {}, remove() {} },
    getAttribute: key => attrs.get(key),
    setAttribute: (key, value) => attrs.set(key, value),
    removeAttribute: key => attrs.delete(key)
  };
  const event = { currentTarget: control };
  const save = busyAction(() => api('/sites', 'PUT', { list: [] }));
  const pending = save(event);
  assert.equal(control.disabled, true);
  assert.equal(attrs.get('aria-busy'), 'true');
  await save(event);
  await assert.rejects(pending, /请求超时/);
  assert.equal(requests, 1);
  assert.equal(control.disabled, false);
  assert.equal(attrs.has('aria-busy'), false);
  await assert.rejects(busyAction(() => { throw Error('失败'); })(event), /失败/);
  assert.equal(control.disabled, false);
  assert.equal(await busyAction(async () => '完成')(event), '完成');
});
