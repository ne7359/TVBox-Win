# macOS libmpv 原生宿主（骨架，未验证）

目标：与 Windows 宿主（native/Player.cs）同协议的独立进程，
main/mpv.js 只需按平台换 exe 路径，renderer 零改动。

协议（与 Windows 一致）：
- stdin：一行一条控制命令 `key value`（pause/seek/volume/speed/aid/sid/width/height...）
- stdout：JSON 事件行（time-pos/duration/pause/track-list/frame{serial,ioSurfaceId,width,height}）
- 媒体字节：通过 Unix socket 按 offset 请求（复用 main/mpv.js 的 openRange 逻辑）

渲染：mpv render API（OpenGL）渲染到 IOSurface 绑定的 FBO，
把 IOSurfaceID 发给主进程；主进程用 koffi 调 IOSurfaceLookup 拿到
IOSurfaceRef，再走 Electron sharedTexture.importSharedTexture
（handle:{ioSurface}）送到 renderer 的 .mpv-output canvas，
与 Windows 的 NT handle 路径对称（见 main/shared-texture.js）。

构建（仅 macOS CI）：swiftc -O PlayerMac.swift -I deps/include \
  -L tools/mpv-mac/lib -lmpv -o tools/mpv-mac/TVBoxPlayerMac \
  -Xlinker -rpath -Xlinker @executable_path/lib
