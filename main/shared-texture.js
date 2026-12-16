'use strict';

// Copy a handle from the one player process we spawned. The renderer never
// sees an OS handle. Electron 45 duplicates the local NT handle on import,
// so our copy can be closed immediately, including on a rejected import.
function openHandleSource(pid) {
  const kernel = require('koffi').load('kernel32.dll');
  const open = kernel.func('uintptr_t OpenProcess(uint32_t access, int inherit, uint32_t pid)');
  const current = kernel.func('uintptr_t GetCurrentProcess()')();
  const duplicate = kernel.func('int DuplicateHandle(uintptr_t sourceProcess, uintptr_t source, uintptr_t targetProcess, void *target, uint32_t access, int inherit, uint32_t flags)');
  const close = kernel.func('int CloseHandle(uintptr_t handle)');
  const source = open(0x40, 0, pid); // PROCESS_DUP_HANDLE
  if (!source) throw Error('OpenProcess');
  return {
    import(handle, fn) {
      const copy = Buffer.alloc(8);
      if (!duplicate(source, handle, current, copy, 0, 0, 2)) throw Error('DuplicateHandle');
      try { return fn(copy); }
      finally { close(copy.readBigUInt64LE()); }
    },
    close() { close(source); }
  };
}

function createSender({sharedTexture, wc, pid, id, retire, fail, openSource = openHandleSource}) {
  let source, closed=false;
  const pending = new Set();
  function close() {
    if (closed) return;
    closed=true;
    source?.close();
    pending.clear();
  }
  async function send({serial,handle,width,height}) {
    if (closed || wc.isDestroyed()) return;
    try {
      if (![serial,handle,width,height].every(x=>Number.isSafeInteger(x) && x>0) ||
          width>3840 || height>2160 || pending.size>=4 || pending.has(serial)) throw Error('invalid frame');
      source ||= openSource(pid);
      pending.add(serial);
      const texture=source.import(handle,ntHandle=>sharedTexture.importSharedTexture({
        textureInfo:{pixelFormat:'rgba', codedSize:{width,height}, handle:{ntHandle},
          timestamp:Math.floor(performance.now()*1000)},
        // sendSharedTexture completes at transfer, before GPU consumption.
        // Wait for the release fence to let libmpv reuse this pool slot.
        allReferencesReleased:()=>{
          if (!closed && pending.delete(serial)) retire(serial);
        }
      }));
      try {
        await sharedTexture.sendSharedTexture({frame:wc.mainFrame,importedSharedTexture:texture},id,serial);
      } finally { texture.release(); }
    } catch (e) {
      if (!closed) {
        close();
        fail(e.message);
      }
    }
  }
  return {send,close};
}
module.exports={createSender};
