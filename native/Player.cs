using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Collections.Generic;

// One host per media session. stderr carries control and texture events.
// Only the fallback sends RGBX over stdout. stdin accepts typed controls.
internal static class Player {
    const string Lib = "libmpv-2.dll";
    [DllImport(Lib)] static extern IntPtr mpv_create();
    [DllImport(Lib)] static extern int mpv_initialize(IntPtr m);
    [DllImport(Lib)] static extern int mpv_set_option_string(IntPtr m, string key, string value);
    [DllImport(Lib)] static extern int mpv_set_property_string(IntPtr m, string key, string value);
    [DllImport(Lib)] static extern IntPtr mpv_get_property_string(IntPtr m, string key);
    [DllImport(Lib)] static extern void mpv_free(IntPtr p);
    [DllImport(Lib)] static extern int mpv_command(IntPtr m, IntPtr[] args);
    [DllImport(Lib)] static extern IntPtr mpv_wait_event(IntPtr m, double wait);
    [DllImport(Lib)] static extern int mpv_render_context_create(out IntPtr ctx, IntPtr m, Param[] p);
    [DllImport(Lib)] static extern int mpv_render_context_render(IntPtr ctx, Param[] p);
    [DllImport(Lib)] static extern ulong mpv_render_context_update(IntPtr ctx);
    delegate void Update(IntPtr data);
    [DllImport(Lib)] static extern void mpv_render_context_set_update_callback(IntPtr ctx, Update fn, IntPtr data);
    [StructLayout(LayoutKind.Sequential)]
    struct Param {
        int key;
        IntPtr data;
        public Param(int k, IntPtr v) { key=k; data=v; }
    }
    static readonly AutoResetEvent redraw = new AutoResetEvent(false);
    static readonly Update wake = _ => redraw.Set();
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static IntPtr mpv, render;
    static D3D11 gpu;
    static unsafe void StartRenderer(bool shared) {
        if (shared) {
            IntPtr api=Utf8("d3d11");
            try {
                uint vendor,id;
                uint.TryParse(Environment.GetEnvironmentVariable("TVBOX_ANGLE_VENDOR"),out vendor);
                uint.TryParse(Environment.GetEnvironmentVariable("TVBOX_ANGLE_DEVICE"),out id);
                gpu=new D3D11(vendor,id);
                IntPtr device=gpu.Device;
                var renderer=Utf8("gpu");
                var args=new Param[]{new Param(1,api),new Param(21,(IntPtr)(&device)),new Param(23,renderer),new Param()};
                int result;
                try { result=mpv_render_context_create(out render,mpv,args); }
                finally { Marshal.FreeHGlobal(renderer); }
                if(result<0)throw new Exception("mpv_d3d11 "+result);
                Emit(new {kind="surface",mode="d3d11",adapter=gpu.AdapterName});
                return;
            } catch(Exception e) {
                if(gpu!=null)gpu.Dispose();
                gpu=null;
                Emit(new {kind="surface-warning",reason=e.Message});
            } finally { Marshal.FreeHGlobal(api); }
        }
        IntPtr sw=Utf8("sw");
        try {
            if(mpv_render_context_create(out render,mpv,new Param[]{new Param(1,sw),new Param()})<0)
                throw new Exception("mpv_render_context_create");
        } finally {Marshal.FreeHGlobal(sw);}
        Emit(new {kind="surface",mode="rgbx"});
    }
    static unsafe void RenderTexture(IntPtr tex) {
        // mpv_d3d11_fbo contains a single ID3D11Texture2D*.
        var p=new Param[]{new Param(22,(IntPtr)(&tex)),new Param()};
        if(mpv_render_context_render(render,p)<0)throw new Exception("render d3d11");
    }
    static volatile int outputWidth=1280, outputHeight=720, displayWidth, displayHeight;
    static IntPtr Utf8(string text) {
        var bytes = Encoding.UTF8.GetBytes(text + "\0");
        var ptr = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes,0,ptr,bytes.Length);
        return ptr;
    }
    static string Get(string key) {
        var ptr=mpv_get_property_string(mpv,key);
        if (ptr==IntPtr.Zero) return "";
        try {
            int n=0;
            while(n<4096 && Marshal.ReadByte(ptr,n)!=0) n++;
            var bytes=new byte[n];
            Marshal.Copy(ptr,bytes,0,n);
            return Encoding.UTF8.GetString(bytes);
        } finally { mpv_free(ptr); }
    }
    static double Number(string name) {
        double x;
        return Double.TryParse(Get(name),out x) && !Double.IsNaN(x) && !Double.IsInfinity(x) ? x : 0;
    }
    static void Option(string k,string v) {
        if(mpv_set_option_string(mpv,k,v)<0) throw new Exception(k);
    }
    static void Command(params string[] args) {
        var a=new IntPtr[args.Length+1];
        try {
            for(int i=0;i<args.Length;i++) a[i]=Utf8(args[i]);
            if(mpv_command(mpv,a)<0) throw new Exception(args[0]);
        } finally { foreach(var p in a) if(p!=IntPtr.Zero) Marshal.FreeHGlobal(p); }
    }
    static void Emit(object value) {
        lock(json)Console.Error.WriteLine(json.Serialize(value));
    }
    static int[] Programs(string key) {
        string ids=Get(key+"program-ids");
        if(String.IsNullOrEmpty(ids))return null;
        // The string API returns comma-separated IDs, including "0" for the first program.
        var programs=new List<int>();
        foreach(string part in ids.Trim('[',']').Split(',')) {
            int id;
            if(int.TryParse(part,out id)) programs.Add(id);
        }
        return programs.ToArray();
    }
    static void Tracks(bool hls) {
        var list=new List<object>();
        int count=(int)Math.Min(256,Number("track-list/count"));
        for(int i=0;i<count;i++) {
            var key="track-list/"+i+"/";
            var type=Get(key+"type");
            if(Get(key+"external")=="yes") continue;
            if(type=="video") {
                if(hls && Get(key+"image")!="yes" && Get(key+"albumart")!="yes")
                    list.Add(new { type, id=Number(key+"id"), selected=Get(key+"selected")=="yes",
                        width=Number(key+"demux-w"), height=Number(key+"demux-h"),
                        bitrate=Number(key+"hls-bitrate"), videoCodec=Get(key+"codec"), programs=Programs(key) });
                continue;
            }
            list.Add(new { type, id=Number(key+"id"), codec=Get(key+"codec"),
              programs=hls ? Programs(key) : null,
              lang=Get(key+"lang"), title=Get(key+"title"), selected=Get(key+"selected")=="yes" });
        }
        Emit(new {kind="tracks",tracks=list,container=Get("file-format"),codec=Get("video-format")});
    }
    static string defaultRefill;
    static void Controls() {
        string line;
        while((line=Console.ReadLine())!=null) {
            int split=line.IndexOf(' ');
            if(split<1) continue;
            string key=line.Substring(0,split), value=line.Substring(split+1);
            try {
                switch(key) {
                case "retire": if(gpu!=null)gpu.Retire(int.Parse(value)); break;
                case "width": outputWidth=int.Parse(value); redraw.Set(); break;
                case "height": outputHeight=int.Parse(value); redraw.Set(); break;
                case "refill":
                    if (!String.IsNullOrEmpty(defaultRefill) && (value=="0" || value=="4" || value=="6")) {
                        int result=mpv_set_property_string(mpv,"cache-pause-wait",value=="0"?defaultRefill:value);
                        Emit(new {kind="refill",seconds=Number("cache-pause-wait"),ok=result>=0});
                    }
                    break;
                case "seek": Command("seek",value,"absolute+exact"); break;
                case "sub": Command("sub-add",value,"select"); break;
                case "pause": case "mute": case "volume": case "speed":
                case "vid": case "aid": case "sid": case "audio-delay": case "sub-delay": case "sub-font-size":
                    mpv_set_property_string(mpv,key,value); break;
                }
            } catch { Console.Error.WriteLine("{\"kind\":\"control-error\"}"); }
        }
        Environment.Exit(0);
    }
    // Render on a separate thread. Only the software fallback writes pixels to stdout.
    static unsafe void Draw() {
        var output = Console.OpenStandardOutput();
        var format=gpu==null ? Utf8("rgb0") : IntPtr.Zero;
        byte[] buffer=null;
        int w=0,h=0;
        while(true) {
            redraw.WaitOne();
            bool fresh=(mpv_render_context_update(render)&1)!=0;
            int dw=displayWidth, dh=displayHeight;
            if(dw<=0 || dh<=0) continue;
            double scale=Math.Min(1, Math.Min((double)outputWidth/dw,(double)outputHeight/dh));
            int width=Math.Max(2,(int)Math.Round(dw*scale));
            int height=Math.Max(2,(int)Math.Round(dh*scale));
            if(gpu!=null) {
                if(!fresh && w==width && h==height)continue;
                w=width;h=height;
                try { gpu.Draw(w,h,RenderTexture,Emit); }
                catch(Exception e) { Emit(new {kind="texture-error",reason=e.Message+" device=0x"+gpu.RemovalReason.ToString("X")});return; }
                continue;
            }
            if(w!=width || h!=height) {
                w=width; h=height;
                buffer=new byte[8+w*h*4];
                Buffer.BlockCopy(BitConverter.GetBytes(w),0,buffer,0,4);
                Buffer.BlockCopy(BitConverter.GetBytes(h),0,buffer,4,4);
            } else if(!fresh) continue;
            int[] size={w,h};
            long stride=w*4;
            fixed(int* s=size) fixed(byte* b=buffer) {
                var p=new Param[]{new Param(17,(IntPtr)s),new Param(18,format),
                    new Param(19,(IntPtr)(&stride)),new Param(20,(IntPtr)(b+8)),new Param()};
                if(mpv_render_context_render(render,p)<0) throw new Exception("render");
            }
            output.Write(buffer,0,buffer.Length);
        }
    }
    sealed class Playlist {
        public string url {get;set;}
        public string[] headers {get;set;}
        public string proxy {get;set;}
        public double start {get;set;}
    }
    static void Run(string pipe, bool hls, bool shared) {
        var playlist=hls ? json.Deserialize<Playlist>(Console.ReadLine()) : null;
        mpv=mpv_create();
        if(mpv==IntPtr.Zero) throw new Exception("mpv_create");
        Option("config","no"); Option("terminal","no"); Option("load-scripts","no");
        Option("ytdl","no"); Option("input-default-bindings","no");
        Option("audio-file-auto","no"); Option("sub-auto","no"); Option("access-references",hls?"yes":"no");
        if(hls) {
            // HLS 通常把各档画质分到不同节目中，默认只列出当前节目的轨道。
            Option("flatten-editions","yes");
            Option("demuxer","lavf");
            Option("demuxer-lavf-format","hls");
            if(playlist.start>0) Option("start",playlist.start.ToString("0.###",CultureInfo.InvariantCulture));
            Option("network-timeout","15");
            Option("demuxer-lavf-o","protocol_whitelist=[http,https,tls,tcp,crypto,data]");
            if(!String.IsNullOrEmpty(playlist.proxy)) Option("http-proxy",playlist.proxy);
            if(playlist.headers.Length>0)
                Option("http-header-fields",String.Join(",",Array.ConvertAll(playlist.headers,s=>s.Replace(",","\\,"))));
        }
        // Direct decoder surfaces produced DXGI_ERROR_DRIVER_INTERNAL_ERROR
        // on 4K HEVC. Limit copy-back to decoded YUV in the host. All scaled
        // RGB output, including subtitles, stays on the GPU in D3D11 mode.
        string hw=Environment.GetEnvironmentVariable("TVBOX_HWDEC");
        if (hw!="d3d11va-copy" && hw!="no") hw="auto-copy";
        Option("vo","libmpv"); Option("hwdec",hw); Option("pause","yes");
        // 软解 4K HEVC 时丢迟到帧保流畅/音画同步（自动降级而非实时转码）
        Option("framedrop","decoder+vo"); Option("vd-lavc-threads","0");
        Option("keep-open","yes"); Option("sid","no"); Option("osd-level","0");
        // The forward packet cache absorbs a slow range while the gateway
        // retries. Do not make the player wait for the whole cache to fill.
        Option("cache","yes");
        string budget=Environment.GetEnvironmentVariable("TVBOX_CACHE_MIB");
        if(budget!="64" && budget!="128" && budget!="160" && budget!="256" && budget!="512")
            budget="96";
        Option("demuxer-max-bytes",budget+"MiB");
        if(Environment.GetEnvironmentVariable("TVBOX_PAN_MEDIA")=="1") {
            Option("cache-secs","60");
            // Keep recent demuxer reads for replaying the opening cluster
            // after selecting the preferred embedded audio or subtitle.
            Option("stream-buffer-size","8MiB");
            // This only affects MKV subtitle look-back on Baidu. Keep the
            // exact video/audio seek and mpv's original behavior elsewhere.
            if(Environment.GetEnvironmentVariable("TVBOX_BAIDU_FAST_SEEK")=="1") {
                Option("demuxer-mkv-subtitle-preroll-secs","0");
                Option("demuxer-mkv-subtitle-preroll-secs-index","0");
            }
        }
        Option("demuxer-max-back-bytes","32MiB");
        if(mpv_initialize(mpv)<0) throw new Exception("mpv_initialize");
        defaultRefill=Get("cache-pause-wait");
        MediaReader.Register(mpv,pipe);
        StartRenderer(shared);
        mpv_render_context_set_update_callback(render,wake,IntPtr.Zero);
        new Thread(Draw){IsBackground=true}.Start();
        new Thread(Controls){IsBackground=true}.Start();
        Command("loadfile",hls?playlist.url:"tvboxmedia://current");
        bool loaded=false,ended=false;
        var clock=System.Diagnostics.Stopwatch.StartNew();
        long next=0;
        long nextSample=0;
        double inputBps=0,mediaBps=0;
        bool cacheIdle=false;
        for(;;) {
            int ev=Marshal.ReadInt32(mpv_wait_event(mpv,0.04));
            if(ev==1) return;
            if(ev==7) throw new Exception("end-file");
            if(ev==8) { loaded=true; Tracks(hls); }
            if(!loaded) continue;
            if(ev!=21 && clock.ElapsedMilliseconds<next) continue;
            next=clock.ElapsedMilliseconds+140;
            int w=(int)Number("dwidth"), h=(int)Number("dheight");
            if(w!=displayWidth || h!=displayHeight) {
                displayWidth=w; displayHeight=h; redraw.Set();
            }
            bool eof=Get("eof-reached")=="yes";
            // 只读取本次播放的统计值。cache-speed 是字节/秒，音视频码率是比特/秒。
            if(clock.ElapsedMilliseconds>=nextSample) {
                nextSample=clock.ElapsedMilliseconds+1000;
                inputBps=Number("cache-speed")*8;
                double videoBps=Number("video-bitrate");
                mediaBps=videoBps>0 || w==0 ? videoBps+Number("audio-bitrate") : 0;
                cacheIdle=Get("demuxer-cache-idle")=="yes";
            }
            Emit(new {kind="state",ready=ev==21,time=Number("time-pos"),duration=Number("duration"),
                inputBps,mediaBps,cacheIdle,
                buffered=Number("demuxer-cache-duration"),waiting=Get("paused-for-cache")=="yes",
                frames=Number("estimated-frame-number"),drop=Number("frame-drop-count"),
                transfer=Get("video-params/gamma"),hwdec=Get("hwdec-current"),cacheMiB=Number("demuxer-max-bytes")/1048576,hwRequested=Get("hwdec"),w,h,ended=eof && !ended});
            ended=eof;
        }
    }
    static int Main(string[] args) {
        Thread.CurrentThread.CurrentCulture=CultureInfo.InvariantCulture;
        Console.OutputEncoding=new UTF8Encoding(false);
        Console.InputEncoding=new UTF8Encoding(false);
        try { Run(args[0],Array.IndexOf(args,"hls")>=0,Array.IndexOf(args,"d3d11")>=0); return 0; }
        catch(Exception e) { Emit(new {kind="error",reason=e.Message}); return 1; }
    }
}
