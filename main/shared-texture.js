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

// macOS 对应物：宿主发来 IOSurfaceID（texture 事件 handle 字段），主进程用
// IOSurfaceLookup 还原成本进程的 IOSurfaceRef，再以 8 字节指针 Buffer 的形式
// 交给 Electron importSharedTexture（handle:{ioSurface}，像素格式 bgra，与
// 宿主 Cmpv.h 里创建的表面一致）。导入后立刻 CFRelease 本地引用，与 Windows
// 关掉 DuplicateHandle 副本同理（Electron 导入时已保留自己的引用）。
// ⚠️ 未真机验证：koffi 在 mac 打包里靠 asarUnpack 的 koffi-darwin-*，
//    且表面必须是 global 的才能跨进程按 ID 查到（见 Cmpv.h 注释）。
function openSurfaceSource() {
  const koffi = require('koffi');
  const ioSurface = koffi.load('/System/Library/Frameworks/IOSurface.framework/IOSurface');
  const coreFoundation = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const lookup = ioSurface.func('uintptr_t IOSurfaceLookup(uint32_t id)');
  const release = coreFoundation.func('void CFRelease(uintptr_t ref)');
  return {
    import(id, fn) {
      const surface = lookup(id);
      if (!surface) throw Error('IOSurfaceLookup');
      const buffer = Buffer.alloc(8);
      buffer.writeBigUInt64LE(BigInt(surface));
      try { return fn(buffer); }
      finally { release(surface); }
    },
    close() {}
  };
}

function createTextureSender({sharedTexture, wc, pid, id, retire, fail, openSource, pixelFormat, handleKey}) {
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
      const texture=source.import(handle,localHandle=>sharedTexture.importSharedTexture({
        textureInfo:{pixelFormat, codedSize:{width,height}, handle:{[handleKey]:localHandle},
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

function createSender(options) {
  return createTextureSender({pixelFormat:'rgba',handleKey:'ntHandle',
    openSource:openHandleSource,...options});
}
function createMacSender(options) {
  return createTextureSender({pixelFormat:'bgra',handleKey:'ioSurface',
    openSource:openSurfaceSource,...options});
}
module.exports={createSender,createMacSender};
