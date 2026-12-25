// QTM影视 macOS libmpv 宿主（TVBoxPlayerMac）
//
// 这是 Windows 宿主 native/Player.cs + native/MediaReader.cs + native/D3D11.cs
// 的 macOS 对应实现，协议与 Windows 完全一致，主进程 main/mpv.js 只按平台换
// 可执行文件路径和取流通道，renderer 零改动（画面标签除外）。对应关系：
//
//   Player.cs 的 Main/Run/Controls/Draw/Tracks  -> 本文件 Host 类同名职责
//   MediaReader.cs（命名管道按 offset 取流）     -> 本文件 MediaReader（Unix socket）
//   D3D11.cs（共享纹理池 + fence + retire）      -> 本文件 SurfacePool（IOSurface 池）
//   Player.cs 的 DllImport 声明                  -> native-mac/mpv/Cmpv.h（精简自写声明）
//
// 协议（与 Windows 一字不差，改这里必须同步改 Player.cs 和 main/mpv.js）：
//   启动参数: TVBoxPlayerMac <socket路径> [hls] [iosurface]
//             （Windows 是 <管道名> [hls] [d3d11]）
//   环境变量: TVBOX_CACHE_MIB / TVBOX_HWDEC / TVBOX_PAN_MEDIA / TVBOX_BAIDU_FAST_SEEK
//   stdin : hls 时第一行是 JSON {"url":...,"headers":[...]}；之后一行一条控制命令
//           `key value`（retire/width/height/refill/seek/sub/pause/mute/volume/
//           speed/aid/sid/audio-delay/sub-delay/sub-font-size），EOF 即退出。
//   stderr: 一行一个 JSON 事件（surface/surface-warning/tracks/state/texture/
//           texture-error/refill/control-error/error），字段与 Windows 相同；
//           texture 事件的 handle 在 Windows 是 NT handle 数值，mac 是 IOSurfaceID。
//   stdout: 仅软件渲染兜底时输出像素帧：[u32le 宽][u32le 高][宽*高*4 字节 rgb0] 重复。
//   取流  : 每段读取新建一条 Unix socket 连接，先发 int64le offset，
//           主进程回 int64le 文件总长（0=不可 seek 的直播流），其后是纯媒体字节。
//
// ⚠️ 未验证声明：本文件在 Linux 上编写，无法在此编译 Swift/mac 代码。
//    第一次 GitHub Actions mac 构建（scripts/build-mac-host.cjs）才是真实编译测试；
//    运行时行为（GL 上下文、IOSurface 导入、画面方向、硬解）更需要真机日志迭代。
//    因此主进程有安全开关 TVBOX_MAC_MPV=1 才启用，默认关，mac 仍走 Chromium。

import Foundation
import Darwin
import Cmpv

// MARK: - 小工具

struct HostError: Error { let message: String }

// stderr JSON 事件输出（对应 Player.cs 的 Emit；stdout 被像素帧占用，不能混用）
private let emitLock = NSLock()
func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    emitLock.lock()
    FileHandle.standardError.write(Data(line.utf8))
    emitLock.unlock()
}

// stdin 行读取器：HLS 歌单 JSON 是第一行，之后是控制命令，共用同一个缓冲，
// 不能用两次 readLine 把已缓冲的字节丢掉（对应 Player.cs 共用 Console.ReadLine）。
final class LineReader {
    private var buffer = Data()
    func nextLine() -> String? {
        while true {
            if let idx = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer.subdata(in: buffer.startIndex..<idx)
                buffer.removeSubrange(buffer.startIndex...idx)
                var line = String(data: lineData, encoding: .utf8) ?? ""
                if line.hasSuffix("\r") { line.removeLast() }
                return line
            }
            var chunk = [UInt8](repeating: 0, count: 8192)
            let n = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
            if n <= 0 {
                if buffer.isEmpty { return nil }
                let rest = String(data: buffer, encoding: .utf8) ?? ""
                buffer.removeAll()
                return rest
            }
            buffer.append(contentsOf: chunk[0..<n])
        }
    }
}

// MARK: - 媒体取流（对应 native/MediaReader.cs）
//
// mpv 通过自定义协议 tvboxmedia://current 打开媒体；每次 seek 后下一次 read
// 才真正新建连接按新 offset 取流（demuxer 的探查式 seek 不浪费请求，与 Windows 一致）。
// 主进程侧对应 main/mpv.js 的 feed()/openRange()，字节格式两边必须一致。
final class MediaReader {
    static var socketPath = ""
    private let lock = NSLock()
    private var fd: Int32 = -1
    private var length: Int64 = 0
    private var pos: Int64 = 0
    private var stopped = false

    static func register(_ mpv: OpaquePointer, socketPath: String) throws {
        MediaReader.socketPath = socketPath
        if mpv_stream_cb_add_ro(mpv, "tvboxmedia", nil, mediaOpen) < 0 {
            throw HostError(message: "stream callback")
        }
    }

    func begin(offset: Int64) throws {
        lock.lock(); let isStopped = stopped; lock.unlock()
        if isStopped { throw HostError(message: "stopped") }
        let sock = socket(AF_UNIX, SOCK_STREAM, 0)
        if sock < 0 { throw HostError(message: "socket") }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(MediaReader.socketPath.utf8)
        guard pathBytes.count < 104 else { close(sock); throw HostError(message: "socket path") }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: 104) { dst in
                for i in 0..<pathBytes.count { dst[i] = CChar(bitPattern: pathBytes[i]) }
                dst[pathBytes.count] = 0
            }
        }
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(sock, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        if rc != 0 { close(sock); throw HostError(message: "connect") }
        // 发 offset（int64 小端），收总长（int64 小端，0=直播不可 seek）
        var off = offset.littleEndian
        let sent = withUnsafeBytes(of: &off) { writeAll(sock, $0.baseAddress!, 8) }
        var totalLE: Int64 = 0
        let got = sent && withUnsafeMutableBytes(of: &totalLE) {
            readExactly(sock, $0.baseAddress!, 8)
        }
        let total = Int64(littleEndian: totalLE)
        lock.lock()
        let bad = !got || total < 0 || (length > 0 && total != length) || stopped
        if !bad { fd = sock; length = total; pos = offset }
        lock.unlock()
        if bad { close(sock); throw HostError(message: "range head") }
    }

    private func writeAll(_ sock: Int32, _ base: UnsafeRawPointer, _ count: Int) -> Bool {
        var done = 0
        while done < count {
            let n = Darwin.write(sock, base.advanced(by: done), count - done)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return false }
            done += n
        }
        return true
    }

    private func readExactly(_ sock: Int32, _ base: UnsafeMutableRawPointer, _ count: Int) -> Bool {
        var done = 0
        while done < count {
            let n = Darwin.read(sock, base.advanced(by: done), count - done)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return false }
            done += n
        }
        return true
    }

    func read(into buf: UnsafeMutablePointer<CChar>, count: UInt64) -> Int64 {
        lock.lock()
        let total = length, position = pos
        lock.unlock()
        if total > 0 && position >= total { return 0 }
        lock.lock(); var sock = fd; lock.unlock()
        if sock < 0 {
            do { try begin(offset: position) } catch { return -1 }
            lock.lock(); sock = fd; lock.unlock()
            if sock < 0 { return -1 }
        }
        let want = Int(min(count, 128 * 1024))
        var n = Darwin.read(sock, buf, want)
        while n < 0 && errno == EINTR { n = Darwin.read(sock, buf, want) }
        if n == 0 && total > 0 && position < total { return -1 }
        if n < 0 { return -1 }
        lock.lock(); pos += Int64(n); lock.unlock()
        return Int64(n)
    }

    func seek(to offset: Int64) -> Int64 {
        lock.lock(); defer { lock.unlock() }
        if length <= 0 { return -18 } // MPV_ERROR_UNSUPPORTED，与 Windows 一致
        if offset < 0 || offset > length { return -1 }
        if pos != offset {
            if fd >= 0 { close(fd); fd = -1 } // 下一次 read 才重连（懒 seek）
            pos = offset
        }
        return pos
    }

    func size() -> Int64 {
        lock.lock(); defer { lock.unlock() }
        return length > 0 ? length : -18
    }

    func stop() {
        lock.lock()
        stopped = true
        let sock = fd; fd = -1
        lock.unlock()
        if sock >= 0 { shutdown(sock, SHUT_RDWR); close(sock) }
    }
}

// mpv 的 C 回调（cookie 是 MediaReader 的保留引用，close 时释放）
private func mediaOpen(_ user: UnsafeMutableRawPointer?,
                       _ uri: UnsafeMutablePointer<CChar>?,
                       _ info: UnsafeMutablePointer<mpv_stream_cb_info>?) -> Int32 {
    guard let info = info else { return -13 }
    let reader = MediaReader()
    do { try reader.begin(offset: 0) } catch { reader.stop(); return -13 }
    info.pointee.cookie = Unmanaged.passRetained(reader).toOpaque()
    info.pointee.read_fn = mediaRead
    info.pointee.seek_fn = mediaSeek
    info.pointee.size_fn = mediaSize
    info.pointee.close_fn = mediaClose
    info.pointee.cancel_fn = mediaCancel
    return 0
}
private func readerFrom(_ cookie: UnsafeMutableRawPointer?) -> MediaReader? {
    guard let cookie = cookie else { return nil }
    return Unmanaged<MediaReader>.fromOpaque(cookie).takeUnretainedValue()
}
private func mediaRead(_ cookie: UnsafeMutableRawPointer?,
                       _ buf: UnsafeMutablePointer<CChar>?, _ n: UInt64) -> Int64 {
    guard let reader = readerFrom(cookie), let buf = buf else { return -1 }
    return reader.read(into: buf, count: n)
}
private func mediaSeek(_ cookie: UnsafeMutableRawPointer?, _ offset: Int64) -> Int64 {
    readerFrom(cookie)?.seek(to: offset) ?? -1
}
private func mediaSize(_ cookie: UnsafeMutableRawPointer?) -> Int64 {
    readerFrom(cookie)?.size() ?? -18
}
private func mediaCancel(_ cookie: UnsafeMutableRawPointer?) {
    readerFrom(cookie)?.stop()
}
private func mediaClose(_ cookie: UnsafeMutableRawPointer?) {
    guard let cookie = cookie else { return }
    Unmanaged<MediaReader>.fromOpaque(cookie).takeRetainedValue().stop()
}

// MARK: - IOSurface 纹理池（对应 native/D3D11.cs 的 Slot 池）
//
// 4 个槽轮转：渲染线程 Acquire 一个空闲槽 -> mpv 渲染进它的 IOSurface ->
// glFinish 等 GPU 写完 -> 发 texture 事件 -> 主进程导入并送 renderer ->
// GPU 用完后主进程回 retire <serial>，槽才能复用。serial 防迟到确认误放新帧，
// 与 D3D11.cs 的设计完全相同，只是 NT handle 换成 IOSurfaceID。
final class SurfaceSlot {
    var width = 0, height = 0, serial = 0
    var surface: UnsafeMutableRawPointer?
    var surfaceId: UInt32 = 0
    var tex: UInt32 = 0, fbo: UInt32 = 0
    // 须在 GL 上下文 current 的渲染线程调用
    func ensure(width w: Int, height h: Int) throws {
        if surface != nil && width == w && height == h { return }
        clear()
        var surf: UnsafeMutableRawPointer?
        var sid: UInt32 = 0, t: UInt32 = 0, f: UInt32 = 0
        let rc = qtm_surface_fbo_create(Int32(w), Int32(h), &surf, &sid, &t, &f)
        if rc != 0 || surf == nil { throw HostError(message: "iosurface \(rc)") }
        surface = surf; surfaceId = sid; tex = t; fbo = f
        width = w; height = h
    }
    func clear() {
        if surface != nil || tex != 0 || fbo != 0 {
            qtm_surface_release(surface, tex, fbo)
        }
        surface = nil; surfaceId = 0; tex = 0; fbo = 0; width = 0; height = 0
    }
}

final class SurfacePool {
    private let condition = NSCondition()
    private let slots = [SurfaceSlot(), SurfaceSlot(), SurfaceSlot(), SurfaceSlot()]
    private var next = 0, serialCounter = 0
    func retire(_ token: Int) {
        condition.lock()
        for slot in slots where slot.serial == token && token > 0 {
            slot.serial = 0
            condition.signal()
            break
        }
        condition.unlock()
    }
    func acquire() throws -> SurfaceSlot {
        condition.lock(); defer { condition.unlock() }
        let deadline = Date().addingTimeInterval(2.5)
        while true {
            for _ in 0..<slots.count {
                let slot = slots[next]
                next = (next + 1) % slots.count
                if slot.serial == 0 {
                    serialCounter += 1
                    slot.serial = serialCounter
                    return slot
                }
            }
            if !condition.wait(until: deadline) {
                throw HostError(message: "texture backpressure")
            }
        }
    }
}

// MARK: - 宿主主体（对应 native/Player.cs）

final class Host {
    let socketPath: String
    let hls: Bool
    let shared: Bool
    private let lines = LineReader()
    private var mpv: OpaquePointer!
    private var render: OpaquePointer?
    private var glContext: UnsafeMutableRawPointer?
    private var useSurface = false
    private let pool = SurfacePool()
    private let redraw = DispatchSemaphore(value: 0)
    private let rendererReady = DispatchSemaphore(value: 0)
    private var rendererError: String?
    private var defaultRefill: String?
    // 输出尺寸由 renderer 的 resize 控制命令更新（对应 Player.cs 的 volatile 字段）
    private let sizeLock = NSLock()
    private var outputWidth = 1280, outputHeight = 720
    private var displayWidth = 0, displayHeight = 0

    init(socketPath: String, hls: Bool, shared: Bool) {
        self.socketPath = socketPath
        self.hls = hls
        self.shared = shared
    }

    // ---- libmpv 小封装（对应 Player.cs 的 Get/Number/Option/Command）----
    private func get(_ key: String) -> String {
        guard let ptr = mpv_get_property_string(mpv, key) else { return "" }
        defer { mpv_free(ptr) }
        return String(cString: ptr)
    }
    private func number(_ key: String) -> Double {
        let v = Double(get(key)) ?? 0
        return v.isFinite ? v : 0
    }
    private func option(_ key: String, _ value: String) throws {
        if mpv_set_option_string(mpv, key, value) < 0 {
            throw HostError(message: key)
        }
    }
    private func command(_ args: [String]) throws {
        var cArgs: [UnsafePointer<CChar>?] = args.map { UnsafePointer(strdup($0)) }
        cArgs.append(nil)
        defer { for p in cArgs { if let p = p { free(UnsafeMutablePointer(mutating: p)) } } }
        let rc = cArgs.withUnsafeMutableBufferPointer { mpv_command(mpv, $0.baseAddress) }
        if rc < 0 { throw HostError(message: args.first ?? "command") }
    }

    private func tracks() {
        var list: [[String: Any]] = []
        let count = Int(min(256, number("track-list/count")))
        for i in 0..<max(0, count) {
            let key = "track-list/\(i)/"
            let type = get(key + "type")
            if type == "video" || get(key + "external") == "yes" { continue }
            list.append([
                "type": type, "id": number(key + "id"), "codec": get(key + "codec"),
                "lang": get(key + "lang"), "title": get(key + "title"),
                "selected": get(key + "selected") == "yes",
            ])
        }
        emit(["kind": "tracks", "tracks": list,
              "container": get("file-format"), "codec": get("video-format")])
    }

    // ---- 渲染器创建（对应 Player.cs 的 StartRenderer）----
    // 必须在渲染线程执行：GL 上下文要在该线程 current，mpv_render_* 也都在该线程。
    private func startRenderer() {
        if shared {
            do {
                guard let ctx = qtm_cgl_create() else {
                    throw HostError(message: "cgl context")
                }
                glContext = ctx
                var initParams = mpv_opengl_init_params(
                    get_proc_address: qtm_get_proc_address,
                    get_proc_address_ctx: nil, extra_exts: nil)
                let api = strdup("opengl")!
                defer { free(api) }
                var created: OpaquePointer?
                let rc = withUnsafeMutablePointer(to: &initParams) { initPtr in
                    var params = [
                        mpv_render_param(type: 1, data: UnsafeMutableRawPointer(api)),
                        mpv_render_param(type: 2, data: UnsafeMutableRawPointer(initPtr)),
                        mpv_render_param(type: 0, data: nil),
                    ]
                    return mpv_render_context_create(&created, mpv, &params)
                }
                if rc < 0 || created == nil { throw HostError(message: "mpv_opengl \(rc)") }
                render = created
                useSurface = true
                emit(["kind": "surface", "mode": "iosurface",
                      "adapter": String(cString: qtm_gl_renderer())])
                return
            } catch let e as HostError {
                emit(["kind": "surface-warning", "reason": e.message])
                if let ctx = glContext { qtm_cgl_destroy(ctx); glContext = nil }
            } catch {
                emit(["kind": "surface-warning", "reason": "\(error)"])
                if let ctx = glContext { qtm_cgl_destroy(ctx); glContext = nil }
            }
        }
        // 软件渲染兜底（与 Windows rgbx 完全相同，像素走 stdout）
        let api = strdup("sw")!
        defer { free(api) }
        var created: OpaquePointer?
        var params = [
            mpv_render_param(type: 1, data: UnsafeMutableRawPointer(api)),
            mpv_render_param(type: 0, data: nil),
        ]
        if mpv_render_context_create(&created, mpv, &params) < 0 || created == nil {
            rendererError = "mpv_render_context_create"
            return
        }
        render = created
        useSurface = false
        emit(["kind": "surface", "mode": "rgbx"])
    }

    // ---- 渲染线程（对应 Player.cs 的 Draw）----
    private func drawLoop() {
        startRenderer()
        if let render = render {
            mpv_render_context_set_update_callback(render, renderUpdateCallback, nil)
        }
        rendererReady.signal()
        if rendererError != nil { return }
        var buffer = Data()
        var lastW = 0, lastH = 0
        while true {
            redraw.wait()
            guard let render = render else { return }
            let fresh = (mpv_render_context_update(render) & 1) != 0
            sizeLock.lock()
            let dw = displayWidth, dh = displayHeight
            let ow = outputWidth, oh = outputHeight
            sizeLock.unlock()
            if dw <= 0 || dh <= 0 { continue }
            let scale = min(1.0, min(Double(ow) / Double(dw), Double(oh) / Double(dh)))
            let width = max(2, Int((Double(dw) * scale).rounded()))
            let height = max(2, Int((Double(dh) * scale).rounded()))
            if useSurface {
                if !fresh && lastW == width && lastH == height { continue }
                lastW = width; lastH = height
                do {
                    let slot = try pool.acquire()
                    try slot.ensure(width: width, height: height)
                    var fbo = mpv_opengl_fbo(fbo: Int32(slot.fbo), w: Int32(width),
                                             h: Int32(height), internal_format: 0)
                    // 真机验证（2026-12-19）：flip=1 时画面上下颠倒，
                    // 说明 mpv 渲染到 IOSurface FBO 后 Electron 按左上原点
                    // 采样已是正向，再翻转反而倒置，故 flip=0。
                    var flip: Int32 = 0
                    let rc = withUnsafeMutablePointer(to: &fbo) { fboPtr in
                        withUnsafeMutablePointer(to: &flip) { flipPtr in
                            var params = [
                                mpv_render_param(type: 3, data: UnsafeMutableRawPointer(fboPtr)),
                                mpv_render_param(type: 4, data: UnsafeMutableRawPointer(flipPtr)),
                                mpv_render_param(type: 0, data: nil),
                            ]
                            return mpv_render_context_render(render, &params)
                        }
                    }
                    if rc < 0 { throw HostError(message: "render opengl \(rc)") }
                    qtm_gl_finish()
                    emit(["kind": "texture", "serial": slot.serial,
                          "handle": Int(slot.surfaceId),
                          "width": width, "height": height])
                } catch let e as HostError {
                    emit(["kind": "texture-error", "reason": e.message])
                    return
                } catch {
                    emit(["kind": "texture-error", "reason": "\(error)"])
                    return
                }
                continue
            }
            // rgbx 兜底：[u32le 宽][u32le 高][像素] 写 stdout（与 Windows 相同）
            if lastW != width || lastH != height {
                lastW = width; lastH = height
                buffer = Data(count: 8 + width * height * 4)
                buffer.withUnsafeMutableBytes { raw in
                    raw.storeBytes(of: UInt32(width).littleEndian, toByteOffset: 0, as: UInt32.self)
                    raw.storeBytes(of: UInt32(height).littleEndian, toByteOffset: 4, as: UInt32.self)
                }
            } else if !fresh { continue }
            var size: [Int32] = [Int32(width), Int32(height)]
            var stride = Int64(width * 4)
            let format = strdup("rgb0")!
            let rc = buffer.withUnsafeMutableBytes { raw -> Int32 in
                let pixels = raw.baseAddress!.advanced(by: 8)
                return size.withUnsafeMutableBufferPointer { sizePtr in
                    withUnsafeMutablePointer(to: &stride) { stridePtr in
                        var params = [
                            mpv_render_param(type: 17, data: UnsafeMutableRawPointer(sizePtr.baseAddress)),
                            mpv_render_param(type: 18, data: UnsafeMutableRawPointer(format)),
                            mpv_render_param(type: 19, data: UnsafeMutableRawPointer(stridePtr)),
                            mpv_render_param(type: 20, data: pixels),
                            mpv_render_param(type: 0, data: nil),
                        ]
                        return mpv_render_context_render(render, &params)
                    }
                }
            }
            free(format)
            if rc < 0 {
                emit(["kind": "texture-error", "reason": "render sw \(rc)"])
                return
            }
            FileHandle.standardOutput.write(buffer)
        }
    }

    func wakeRenderer() { redraw.signal() }

    // ---- 控制命令线程（对应 Player.cs 的 Controls）----
    private func controlsLoop() {
        while let line = lines.nextLine() {
            guard let split = line.firstIndex(of: " ") else { continue }
            let key = String(line[line.startIndex..<split])
            let value = String(line[line.index(after: split)...])
            if key.isEmpty { continue }
            do {
                switch key {
                case "retire":
                    if let token = Int(value) { pool.retire(token) }
                case "width":
                    if let v = Int(value) {
                        sizeLock.lock(); outputWidth = v; sizeLock.unlock()
                        redraw.signal()
                    }
                case "height":
                    if let v = Int(value) {
                        sizeLock.lock(); outputHeight = v; sizeLock.unlock()
                        redraw.signal()
                    }
                case "refill":
                    if let fallback = defaultRefill, ["0", "4", "6"].contains(value) {
                        let rc = mpv_set_property_string(
                            mpv, "cache-pause-wait", value == "0" ? fallback : value)
                        emit(["kind": "refill", "seconds": number("cache-pause-wait"),
                              "ok": rc >= 0])
                    }
                case "seek":
                    try command(["seek", value, "absolute+exact"])
                case "sub":
                    try command(["sub-add", value, "select"])
                case "pause", "mute", "volume", "speed", "aid", "sid",
                     "audio-delay", "sub-delay", "sub-font-size":
                    mpv_set_property_string(mpv, key, value)
                default:
                    break
                }
            } catch {
                emit(["kind": "control-error"])
            }
        }
        Darwin.exit(0) // stdin 关闭 = 主进程结束会话（与 Windows 一致）
    }

    // ---- 主流程（对应 Player.cs 的 Run）----
    func run() throws {
        var playlistURL: String?
        var playlistHeaders: [String] = []
        var playlistProxy: String?
        if hls {
            guard let line = lines.nextLine(),
                  let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)),
                  let dict = obj as? [String: Any],
                  let url = dict["url"] as? String else {
                throw HostError(message: "playlist")
            }
            playlistURL = url
            playlistHeaders = (dict["headers"] as? [String]) ?? []
            playlistProxy = dict["proxy"] as? String
        }
        guard let created = mpv_create() else { throw HostError(message: "mpv_create") }
        mpv = created
        try option("config", "no"); try option("terminal", "no")
        try option("load-scripts", "no"); try option("ytdl", "no")
        try option("input-default-bindings", "no")
        try option("audio-file-auto", "no"); try option("sub-auto", "no")
        try option("access-references", hls ? "yes" : "no")
        if hls {
            try option("demuxer", "lavf")
            try option("demuxer-lavf-format", "hls")
            try option("network-timeout", "15")
            try option("demuxer-lavf-o",
                       "protocol_whitelist=[http,https,tls,tcp,crypto,data]")
            if let proxy = playlistProxy, !proxy.isEmpty {
                try option("http-proxy", proxy)
            }
            if !playlistHeaders.isEmpty {
                let joined = playlistHeaders
                    .map { $0.replacingOccurrences(of: ",", with: "\\,") }
                    .joined(separator: ",")
                try option("http-header-fields", joined)
            }
        }
        // 硬解映射：主进程传的是 Windows 语义（auto-copy/d3d11va-copy/no），
        // mac 对应 VideoToolbox 的 copy-back 模式（与 Windows auto-copy 同理，
        // 避免解码表面直通 GL 的兼容问题）；⚠️ 未真机验证。
        let hwEnv = ProcessInfo.processInfo.environment["TVBOX_HWDEC"] ?? ""
        try option("vo", "libmpv")
        try option("hwdec", hwEnv == "no" ? "no" : "videotoolbox-copy")
        try option("pause", "yes"); try option("keep-open", "yes")
        // 软解 4K HEVC 时丢迟到帧保流畅/音画同步（自动降级而非实时转码）
        try option("framedrop", "decoder+vo"); try option("vd-lavc-threads", "0")
        try option("sid", "no"); try option("osd-level", "0")
        try option("cache", "yes")
        var budget = ProcessInfo.processInfo.environment["TVBOX_CACHE_MIB"] ?? ""
        if !["64", "128", "160", "256", "512"].contains(budget) { budget = "96" }
        try option("demuxer-max-bytes", budget + "MiB")
        if ProcessInfo.processInfo.environment["TVBOX_PAN_MEDIA"] == "1" {
            try option("cache-secs", "60")
            try option("stream-buffer-size", "8MiB")
            if ProcessInfo.processInfo.environment["TVBOX_BAIDU_FAST_SEEK"] == "1" {
                try option("demuxer-mkv-subtitle-preroll-secs", "0")
                try option("demuxer-mkv-subtitle-preroll-secs-index", "0")
            }
        }
        try option("demuxer-max-back-bytes", "32MiB")
        if mpv_initialize(mpv) < 0 { throw HostError(message: "mpv_initialize") }
        defaultRefill = get("cache-pause-wait")
        try MediaReader.register(mpv, socketPath: socketPath)

        let drawThread = Thread { [weak self] in self?.drawLoop() }
        drawThread.start()
        rendererReady.wait()
        if let message = rendererError { throw HostError(message: message) }
        let controlsThread = Thread { [weak self] in self?.controlsLoop() }
        controlsThread.start()

        try command(["loadfile", hls ? (playlistURL ?? "") : "tvboxmedia://current"])
        var loaded = false, ended = false
        var nextState = Date.distantPast
        while true {
            guard let event = mpv_wait_event(mpv, 0.04) else { continue }
            let ev = event.pointee.event_id
            if ev == 1 { return }                       // shutdown
            if ev == 7 { throw HostError(message: "end-file") }
            if ev == 8 { loaded = true; tracks() }      // file-loaded
            if !loaded { continue }
            if ev != 21 && Date() < nextState { continue }
            nextState = Date().addingTimeInterval(0.14)
            let w = Int(number("dwidth")), h = Int(number("dheight"))
            sizeLock.lock()
            let sizeChanged = w != displayWidth || h != displayHeight
            if sizeChanged { displayWidth = w; displayHeight = h }
            sizeLock.unlock()
            if sizeChanged { redraw.signal() }
            let eof = get("eof-reached") == "yes"
            emit([
                "kind": "state", "ready": ev == 21,
                "time": number("time-pos"), "duration": number("duration"),
                "buffered": number("demuxer-cache-duration"),
                "waiting": get("paused-for-cache") == "yes",
                "frames": number("estimated-frame-number"),
                "drop": number("frame-drop-count"),
                "transfer": get("video-params/gamma"),
                "hwdec": get("hwdec-current"),
                "cacheMiB": number("demuxer-max-bytes") / 1048576,
                "hwRequested": get("hwdec"),
                "w": w, "h": h, "ended": eof && !ended,
            ])
            ended = eof
        }
    }
}

// mpv 渲染更新回调（任意线程调用，只发信号，绝不在回调里调 mpv_render_*）
private var currentHost: Host?
private func renderUpdateCallback(_ ctx: UnsafeMutableRawPointer?) {
    currentHost?.wakeRenderer()
}

// MARK: - 入口（对应 Player.cs 的 Main）

signal(SIGPIPE, SIG_IGN)
let args = CommandLine.arguments
guard args.count >= 2 else {
    emit(["kind": "error", "reason": "usage: TVBoxPlayerMac <socket> [hls] [iosurface]"])
    Darwin.exit(1)
}
let host = Host(socketPath: args[1],
                hls: args.contains("hls"),
                shared: args.contains("iosurface"))
currentHost = host
do {
    try host.run()
    Darwin.exit(0)
} catch let e as HostError {
    emit(["kind": "error", "reason": e.message])
    Darwin.exit(1)
} catch {
    emit(["kind": "error", "reason": "\(error)"])
    Darwin.exit(1)
}
