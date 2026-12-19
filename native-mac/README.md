# macOS libmpv 原生宿主（完整实现，未真机验证）

与 Windows 宿主（native/Player.cs + MediaReader.cs + D3D11.cs）同协议的独立进程
TVBoxPlayerMac。main/mpv.js 按平台换可执行文件与取流通道，renderer 基本零改动。

## 文件对应关系（学习向）

| mac | Windows | 干什么 |
|---|---|---|
| `PlayerMac.swift` 的 `Host` | `native/Player.cs` | 主流程、控制命令、状态/轨道事件、渲染线程 |
| `PlayerMac.swift` 的 `MediaReader` | `native/MediaReader.cs` | 按 offset 取流（mac 用 Unix socket，Windows 用命名管道） |
| `PlayerMac.swift` 的 `SurfacePool` | `native/D3D11.cs` | 4 槽共享纹理池 + retire 背压（mac IOSurface，Windows NT handle） |
| `mpv/Cmpv.h` + `mpv/module.modulemap` | Player.cs 顶部 DllImport | libmpv C API 精简自写声明 + OpenGL/IOSurface 小帮手 |
| `scripts/build-mac-host.cjs` | `scripts/build-native.cjs` | CI 编译宿主（swiftc，rpath `@executable_path/lib`） |
| `scripts/download-iina-dylibs.cjs` | build-native 里的下载段 | 下载 IINA 预编译 libmpv dylibs |

## 协议（与 Windows 一字不差）

- 启动：`TVBoxPlayerMac <socket路径> [hls] [iosurface]`（Windows 是 `<管道名> [hls] [d3d11]`）
- stdin：hls 时第一行 JSON `{"url":...,"headers":[...]}`；之后一行一条 `key value`
  （retire/width/height/refill/seek/sub/pause/mute/volume/speed/aid/sid/
  audio-delay/sub-delay/sub-font-size），EOF 退出
- stderr：一行一个 JSON 事件（surface/surface-warning/tracks/state/texture/
  texture-error/refill/control-error/error）；texture 的 `handle` 在 mac 是 IOSurfaceID
- stdout：仅软件渲染兜底的像素帧 `[u32le 宽][u32le 高][rgb0 像素]` 重复
- 取流：每段读取新建 Unix socket 连接，发 int64le offset，收 int64le 总长
  （0=直播不可 seek）+ 媒体字节（主进程侧 main/mpv.js 的 feed/openRange）

## 渲染

mpv render API（OpenGL）渲染到 IOSurface 绑定的 FBO，glFinish 后把
IOSurfaceID 发给主进程；主进程 koffi 调 IOSurfaceLookup 还原 IOSurfaceRef，
走 Electron sharedTexture.importSharedTexture（`handle:{ioSurface}`，bgra）
送到 renderer 的 .mpv-output canvas，与 Windows NT handle 路径对称
（main/shared-texture.js 的 createMacSender）。GL 失败时自动降级 rgbx 软件渲染。

## 安全开关（默认关）

`TVBOX_MAC_MPV=1` 才启用：main/main.js 经 additionalArguments 通知 preload
暴露 mpvOpen，main/mpv.js 的 macMpvEnabled 双保险。不设开关时 mac 与从前
完全一样走 Chromium。真机验证通过前不要改默认值。

## 构建（仅 macOS）

```bash
node scripts/download-iina-dylibs.cjs arm64   # 或 x86_64
node scripts/build-mac-host.cjs arm64         # 产物 tools/mpv-mac/TVBoxPlayerMac
```

CI 的 mac 任务已自动做这两步；宿主编译失败不阻断打包，但日志有
`QTM_MAC_HOST_FAILED` / `QTM_MAC_HOST_MISSING` 醒目标记。

## 未验证清单

2026-12-19 真机验证通过：Swift 编译、GL 上下文/IOSurface 绑定、Electron 导入
bgra 表面、videotoolbox-copy 硬解、global IOSurface 跨进程查找。画面上下方向
实测 flip=1 时颠倒，已改 PlayerMac.swift 里 flip=0 待复测确认正向。
