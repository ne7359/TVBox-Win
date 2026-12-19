// Cmpv.h — QTM影视 macOS 宿主用到的 libmpv C API 精简声明（自写，非 mpv 官方头文件复制）
//
// 为什么不整份复制 mpv 官方 client.h/render.h/render_gl.h：
//   1. 官方头文件合计数千行，本宿主只用其中约 15 个函数；精简声明更容易学习和审查。
//   2. 这里写的只是 ABI 事实（函数签名、结构体布局、枚举数值），与 Windows 宿主
//      native/Player.cs 里手写的 P/Invoke 声明是同一做法（那边同样没有引用官方头文件）。
//   3. libmpv 本体是 LGPL-2.1+（IINA 预编译包为 GPL-3.0 构建），许可证文本在
//      tools/mpv-mac/ 下随包分发；本文件不包含 mpv 源码。
// 数值来源：mpv render.h 的 mpv_render_param_type 枚举（API_TYPE=1、
// OPENGL_INIT_PARAMS=2、OPENGL_FBO=3、FLIP_Y=4、SW_SIZE=17、SW_FORMAT=18、
// SW_STRIDE=19、SW_POINTER=20），与 Player.cs 里写死的数字一致，可互相印证。
//
// 本文件后半部分是 OpenGL/IOSurface 的 static inline 小帮手：把 Swift 互操作最容易
// 出错的 CGL/IOSurface 细节收在 C 里，Swift 只拿 void* 和整数。对应 Windows 的
// native/D3D11.cs（那边是 COM 方法表手写调用，这边是 CGL/IOSurface 系统 API）。
#ifndef QTM_CMPV_H
#define QTM_CMPV_H

#include <stddef.h>
#include <stdint.h>

// ---- libmpv 核心（对应 Player.cs 顶部的 DllImport 列表）----
typedef struct mpv_handle mpv_handle;
typedef struct mpv_render_context mpv_render_context;

mpv_handle *mpv_create(void);
int mpv_initialize(mpv_handle *ctx);
int mpv_set_option_string(mpv_handle *ctx, const char *name, const char *data);
int mpv_set_property_string(mpv_handle *ctx, const char *name, const char *data);
char *mpv_get_property_string(mpv_handle *ctx, const char *name);
void mpv_free(void *data);
int mpv_command(mpv_handle *ctx, const char **args);

// mpv_wait_event 返回的事件结构体：本宿主只读第一个字段 event_id
// （1=shutdown，7=end-file，8=file-loaded，21=playback-restart，与 Player.cs 一致）。
typedef struct mpv_event {
    int event_id;
    int error;
    uint64_t reply_userdata;
    void *data;
} mpv_event;
mpv_event *mpv_wait_event(mpv_handle *ctx, double timeout);

// ---- libmpv 渲染 API（render.h / render_gl.h 的精简版）----
typedef struct mpv_render_param {
    int type;
    void *data;
} mpv_render_param;

typedef struct mpv_opengl_init_params {
    void *(*get_proc_address)(void *ctx, const char *name);
    void *get_proc_address_ctx;
    const char *extra_exts;
} mpv_opengl_init_params;

typedef struct mpv_opengl_fbo {
    int fbo;
    int w;
    int h;
    int internal_format;
} mpv_opengl_fbo;

int mpv_render_context_create(mpv_render_context **res, mpv_handle *mpv,
                              mpv_render_param *params);
int mpv_render_context_render(mpv_render_context *ctx, mpv_render_param *params);
uint64_t mpv_render_context_update(mpv_render_context *ctx);
void mpv_render_context_set_update_callback(mpv_render_context *ctx,
                                            void (*callback)(void *cb_ctx),
                                            void *callback_ctx);
void mpv_render_context_free(mpv_render_context *ctx);

// ---- 自定义协议回调（对应 native/MediaReader.cs 的 mpv_stream_cb_add_ro）----
// mpv 打开 tvboxmedia://current 时回调 open_fn，我们把一组读写函数填进 info。
typedef struct mpv_stream_cb_info {
    void *cookie;
    int64_t (*read_fn)(void *cookie, char *buf, uint64_t nbytes);
    int64_t (*seek_fn)(void *cookie, int64_t offset);
    int64_t (*size_fn)(void *cookie);
    void (*close_fn)(void *cookie);
    void (*cancel_fn)(void *cookie);
} mpv_stream_cb_info;

int mpv_stream_cb_add_ro(mpv_handle *ctx, const char *protocol, void *user_data,
                         int (*open_fn)(void *user_data, char *uri,
                                        mpv_stream_cb_info *info));

#ifdef __APPLE__
// ---- OpenGL / IOSurface 帮手（对应 native/D3D11.cs 的职责）----
#include <CoreFoundation/CoreFoundation.h>
#include <IOSurface/IOSurface.h>
#define GL_SILENCE_DEPRECATION 1
#include <OpenGL/OpenGL.h>
#include <OpenGL/gl3.h>
#include <OpenGL/CGLIOSurface.h>
#include <string.h>

// 给 mpv 的 get_proc_address：从系统 OpenGL 框架里按名字查函数指针
// （mpv 官方 macOS 示例就是这个做法）。
static inline void *qtm_get_proc_address(void *ctx, const char *name) {
    (void)ctx;
    static CFBundleRef bundle = NULL;
    if (!bundle)
        bundle = CFBundleGetBundleWithIdentifier(CFSTR("com.apple.opengl"));
    if (!bundle) return NULL;
    CFStringRef key = CFStringCreateWithCString(kCFAllocatorDefault, name,
                                                kCFStringEncodingASCII);
    if (!key) return NULL;
    void *fn = CFBundleGetFunctionPointerForName(bundle, key);
    CFRelease(key);
    return fn;
}

// 创建离屏 CGL 上下文（无窗口，FBO 渲染专用）并设为当前线程的当前上下文。
// mpv 的 OpenGL 后端要求：所有 mpv_render_* 调用时，同一个 GL 上下文必须是 current。
// 返回 CGLContextObj（以 void* 交给 Swift），失败返回 NULL。
static inline void *qtm_cgl_create(void) {
    CGLPixelFormatAttribute attrs[] = {
        kCGLPFAOpenGLProfile, (CGLPixelFormatAttribute)kCGLOGLPVersion_3_2_Core,
        kCGLPFAAccelerated,
        kCGLPFAColorSize, (CGLPixelFormatAttribute)24,
        kCGLPFAAlphaSize, (CGLPixelFormatAttribute)8,
        (CGLPixelFormatAttribute)0
    };
    CGLPixelFormatObj pix = NULL;
    GLint count = 0;
    if (CGLChoosePixelFormat(attrs, &pix, &count) != kCGLNoError || !pix)
        return NULL;
    CGLContextObj ctx = NULL;
    CGLError err = CGLCreateContext(pix, NULL, &ctx);
    CGLDestroyPixelFormat(pix);
    if (err != kCGLNoError || !ctx) return NULL;
    if (CGLSetCurrentContext(ctx) != kCGLNoError) {
        CGLDestroyContext(ctx);
        return NULL;
    }
    return (void *)ctx;
}

static inline int qtm_cgl_make_current(void *ctx) {
    return CGLSetCurrentContext((CGLContextObj)ctx) == kCGLNoError ? 0 : -1;
}

static inline void qtm_cgl_destroy(void *ctx) {
    if (!ctx) return;
    CGLSetCurrentContext(NULL);
    CGLDestroyContext((CGLContextObj)ctx);
}

static inline const char *qtm_gl_renderer(void) {
    const GLubyte *s = glGetString(GL_RENDERER);
    return s ? (const char *)s : "";
}

// 创建一块 IOSurface（BGRA）并把它绑成 GL 纹理 + FBO，mpv 直接渲染进这块表面。
// Electron 主进程拿到 IOSurfaceID 后用 IOSurfaceLookup 还原成 IOSurfaceRef 再导入
// sharedTexture —— 这要求表面是 global 的（kIOSurfaceIsGlobal），否则跨进程按 ID
// 查不到。这是已知的旧式做法（系统已标记 deprecated 但仍可用），与骨架设计一致；
// 若未来 macOS 移除，需要改走 Mach port 传递，届时主进程也要有原生代码。
// 成功返回 0，并填 out_surface(IOSurfaceRef)/out_id/out_tex/out_fbo。
static inline int qtm_surface_fbo_create(int w, int h, void **out_surface,
                                         uint32_t *out_id,
                                         unsigned int *out_tex,
                                         unsigned int *out_fbo) {
    *out_surface = NULL; *out_id = 0; *out_tex = 0; *out_fbo = 0;
    int32_t width = w, height = h, bytes_per_element = 4;
    uint32_t pixel_format = 'BGRA'; // kCVPixelFormatType_32BGRA
    CFNumberRef w_num = CFNumberCreate(NULL, kCFNumberSInt32Type, &width);
    CFNumberRef h_num = CFNumberCreate(NULL, kCFNumberSInt32Type, &height);
    CFNumberRef bpe_num = CFNumberCreate(NULL, kCFNumberSInt32Type, &bytes_per_element);
    CFNumberRef pf_num = CFNumberCreate(NULL, kCFNumberSInt32Type, &pixel_format);
    const void *keys[] = {kIOSurfaceWidth, kIOSurfaceHeight,
                          kIOSurfaceBytesPerElement, kIOSurfacePixelFormat,
                          kIOSurfaceIsGlobal};
    const void *values[] = {w_num, h_num, bpe_num, pf_num, kCFBooleanTrue};
    CFDictionaryRef props = CFDictionaryCreate(
        NULL, keys, values, 5, &kCFTypeDictionaryKeyCallBacks,
        &kCFTypeDictionaryValueCallBacks);
    if (w_num) CFRelease(w_num);
    if (h_num) CFRelease(h_num);
    if (bpe_num) CFRelease(bpe_num);
    if (pf_num) CFRelease(pf_num);
    if (!props) return -1;
    IOSurfaceRef surface = IOSurfaceCreate(props);
    CFRelease(props);
    if (!surface) return -2;

    GLuint tex = 0, fbo = 0;
    glGenTextures(1, &tex);
    glBindTexture(GL_TEXTURE_RECTANGLE, tex);
    // IOSurface 内存布局是 BGRA，GL 纹理内部格式用 RGBA，两者靠 format/type 对应。
    CGLError err = CGLTexImageIOSurface2D(
        CGLGetCurrentContext(), GL_TEXTURE_RECTANGLE, GL_RGBA, w, h,
        GL_BGRA, GL_UNSIGNED_INT_8_8_8_8_REV, surface, 0);
    if (err != kCGLNoError) {
        glDeleteTextures(1, &tex);
        CFRelease(surface);
        return -3;
    }
    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                           GL_TEXTURE_RECTANGLE, tex, 0);
    if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        glDeleteFramebuffers(1, &fbo);
        glDeleteTextures(1, &tex);
        CFRelease(surface);
        return -4;
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    *out_surface = (void *)surface;
    *out_id = (uint32_t)IOSurfaceGetID(surface);
    *out_tex = (unsigned int)tex;
    *out_fbo = (unsigned int)fbo;
    return 0;
}

// 释放一块表面（须在 GL 上下文 current 的渲染线程调用，与创建同线程）。
static inline void qtm_surface_release(void *surface, unsigned int tex,
                                       unsigned int fbo) {
    if (fbo) { GLuint f = (GLuint)fbo; glDeleteFramebuffers(1, &f); }
    if (tex) { GLuint t = (GLuint)tex; glDeleteTextures(1, &t); }
    if (surface) CFRelease((CFTypeRef)surface);
}

// 等 GPU 把这一帧真正写完再通知主进程（对应 D3D11.cs 里等 EVENT query 的 fence）。
static inline void qtm_gl_finish(void) { glFinish(); }

#endif // __APPLE__
#endif // QTM_CMPV_H
