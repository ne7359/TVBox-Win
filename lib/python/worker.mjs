import { loadPyodide } from './pyodide.mjs';

// Runs only in a dedicated browser worker. No Node integration, host mounts or app preload.
async function start() {
  const py = await loadPyodide({
    indexURL: new URL('.', location.href).href,
    jsglobals: Object.create(null),
    stdout: () => {}, stderr: () => {}
  });
  py.registerJsModule('tvbox_http', {
    send(payload) {
      const req = new XMLHttpRequest();
      req.open('POST', '/request', false);
      req.send(payload);
      if (req.status !== 200) throw new Error('HTTP bridge unavailable');
      return req.responseText;
    }
  });
  const runtime = await fetch('/spider.py');
  if (!runtime.ok) throw new Error('missing Python bridge');
  py.runPython(await runtime.text());
  return py;
}

const ready = start();
self.onmessage = async ({data}) => {
  let py;
  try {
    py = await ready;
    if (data.source && /\b(?:from|import)\s+Crypto\b/.test(data.source)) {
      await py.loadPackage('pycryptodome', { checkIntegrity: true, messageCallback: () => {} });
    }
  } catch (e) {
    self.postMessage({error:'Python 运行组件加载失败'});
    return;
  }
  try {
    const run = py.globals.get('_tvbox_call');
    try { self.postMessage({json:run(JSON.stringify(data))}); }
    finally { run.destroy(); }
  } catch (e) {
    self.postMessage({error:'Python 规则执行失败'});
  }
};
