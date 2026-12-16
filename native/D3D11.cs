using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

// Windows x64, D3D11.1. Slot numbers below are the COM method offsets from
// d3d11.h and dxgi1_2.h, including the inherited IUnknown/IDXGIObject methods.
// No staging texture, Map or pixel buffer is involved in this path.
internal sealed class D3D11 : IDisposable {
    [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid,out IntPtr factory);
    delegate int EnumAdapter(IntPtr factory,uint index,out IntPtr adapter);
    delegate int GetDesc(IntPtr adapter,IntPtr desc);
    delegate int GetRemovalReason(IntPtr device);
    public string AdapterName { get; private set; }
    public int RemovalReason { get {return Method<GetRemovalReason>(device,39)(device);} }
    // Shared NT textures must be opened by Chromium on the same physical GPU.
    // Use the active ANGLE adapter, not the first GPU in the Windows device list.
    IntPtr Adapter(uint vendor,uint id) {
        var iid=new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factory;
        Check(CreateDXGIFactory1(ref iid,out factory));
        var desc=Marshal.AllocHGlobal(320); // DXGI_ADAPTER_DESC1, x64
        try {
            var enumerate=Method<EnumAdapter>(factory,12);
            for(uint i=0;i<64;i++) {
                IntPtr adapter;
                if(enumerate(factory,i,out adapter)<0)break;
                try {
                    Check(Method<GetDesc>(adapter,10)(adapter,desc));
                    if(vendor!=0 && (Marshal.ReadInt32(desc,256)!=vendor ||
                       Marshal.ReadInt32(desc,260)!=id))continue;
                    AdapterName=Marshal.PtrToStringUni(desc)+" (#"+i+")";
                    var selected=adapter;
                    adapter=IntPtr.Zero;
                    return selected;
                } finally {Release(ref adapter);}
            }
            throw new Exception("ANGLE adapter unavailable");
        } finally {Marshal.FreeHGlobal(desc);Release(ref factory);}
    }
    [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(
        IntPtr adapter, uint driver, IntPtr software, uint flags, IntPtr levels,
        uint levelCount, uint sdk, out IntPtr device, out uint level, out IntPtr context);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [StructLayout(LayoutKind.Sequential)]
    struct TextureDesc {
        public uint Width,Height,MipLevels,ArraySize,Format,SampleCount,SampleQuality,
            Usage,BindFlags,CPUAccessFlags,MiscFlags;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct QueryDesc { public uint Query,MiscFlags; }
    delegate int NewTexture(IntPtr device,ref TextureDesc desc,IntPtr data,out IntPtr texture);
    delegate int NewQuery(IntPtr device,ref QueryDesc desc,out IntPtr query);
    delegate int NewHandle(IntPtr resource,IntPtr security,uint access,IntPtr name,out IntPtr handle);
    delegate void EndQuery(IntPtr ctx,IntPtr query);
    delegate int GetData(IntPtr ctx,IntPtr query,out int done,uint bytes,uint flags);
    delegate void CopyResource(IntPtr ctx,IntPtr dest,IntPtr source);
    delegate void Flush(IntPtr ctx);
    static T Method<T>(IntPtr obj,int index) where T:class {
        var fn=Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj),index*IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(fn,typeof(T));
    }
    static void Check(int hr) { if(hr<0) Marshal.ThrowExceptionForHR(hr); }
    static void Release(ref IntPtr obj) {
        if(obj!=IntPtr.Zero) { Marshal.Release(obj);obj=IntPtr.Zero; }
    }
    sealed class Slot {
        public int Width,Height,Serial;
        public IntPtr Texture,Handle;
        public void Clear() {
            if(Handle!=IntPtr.Zero) {CloseHandle(Handle);Handle=IntPtr.Zero;}
            Release(ref Texture);
        }
        public void Ensure(IntPtr device,int width,int height,bool shared=true) {
            if(Texture!=IntPtr.Zero && Width==width && Height==height)return;
            Clear();
            // RGBA8_UNORM, DEFAULT, SHADER_RESOURCE | RENDER_TARGET,
            // SHARED_NTHANDLE | SHARED. Electron imports RGBA without a keyed mutex.
            var desc=new TextureDesc {Width=(uint)width,Height=(uint)height,MipLevels=1,
                ArraySize=1,Format=28,SampleCount=1,BindFlags=0x28,MiscFlags=shared?0x802u:0u};
            Check(Method<NewTexture>(device,5)(device,ref desc,IntPtr.Zero,out Texture));
            if(!shared) {Width=width;Height=height;return;}
            var iid=new Guid("30961379-4609-4a41-998e-54fe567ee0c1"); // IDXGIResource1
            IntPtr resource;
            Check(Marshal.QueryInterface(Texture,ref iid,out resource));
            try {
                // DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE
                Check(Method<NewHandle>(resource,13)(resource,IntPtr.Zero,0x80000001,IntPtr.Zero,out Handle));
            } finally {Release(ref resource);}
            Width=width;Height=height;
        }
    }
    readonly Slot surface=new Slot();
    readonly Slot[] slots={new Slot(),new Slot(),new Slot(),new Slot()};
    IntPtr device,ctx,query;
    EndQuery end;
    GetData data;
    Flush flush;
    CopyResource copy;
    int serial, next;
    public IntPtr Device { get {return device;} }
    public D3D11(uint vendor,uint id) {
        try {
            uint level;
            // Hardware device with BGRA and video support, usable across threads.
            var adapter=Adapter(vendor,id);
            try {
                Check(D3D11CreateDevice(adapter,0,IntPtr.Zero,0x820,IntPtr.Zero,0,7,out device,out level,out ctx));
            } finally { Release(ref adapter); }
            var desc=new QueryDesc(); // D3D11_QUERY_EVENT
            Check(Method<NewQuery>(device,24)(device,ref desc,out query));
            end=Method<EndQuery>(ctx,28);
            data=Method<GetData>(ctx,29);
            flush=Method<Flush>(ctx,111);
            copy=Method<CopyResource>(ctx,47);
            slots[0].Ensure(device,16,16);
        } catch {Dispose();throw;}
    }
    // A serial belongs to one submission. A late acknowledgement cannot
    // unlock a texture already reused for a different frame or size.
    public void Retire(int token) {
        lock(slots) foreach(var slot in slots) if(slot.Serial==token && token>0) {
            slot.Serial=0;
            Monitor.Pulse(slots);
            return;
        }
    }
    Slot Acquire() {
        lock(slots) {
            for(;;) {
                for(int i=0;i<slots.Length;i++) {
                    var slot=slots[next];
                    next=(next+1)%slots.Length;
                    if(slot.Serial!=0) continue;
                    slot.Serial=++serial;
                    return slot;
                }
                if(!Monitor.Wait(slots,2500)) throw new TimeoutException("texture backpressure");
            }
        }
    }
    public void Draw(int width,int height,Action<IntPtr> render,Action<object> emit) {
        var slot=Acquire();
        slot.Ensure(device,width,height);
        // Reuse a private render target. Rendering directly to a shared texture
        // stalled GPU completion for hundreds of milliseconds on 4K input.
        surface.Ensure(device,width,height,false);
        render(surface.Texture);
        copy(ctx,slot.Texture,surface.Texture);
        // The consumer runs on a different D3D device. Wait for GPU writes to
        // finish before announcing a frame. Electron's allReferencesReleased
        // callback provides the opposite fence before a slot can be reused.
        end(ctx,query);
        flush(ctx);
        var timer=Stopwatch.StartNew();
        int done;
        for(;;) {
            int hr=data(ctx,query,out done,4,1);
            Check(hr);
            if(hr==0 && done!=0)break;
            if(timer.ElapsedMilliseconds>1500)throw new TimeoutException("D3D11 fence");
            Thread.Sleep(1);
        }
        emit(new {kind="texture",serial=slot.Serial,handle=slot.Handle.ToInt64(),width,height});
    }
    public void Dispose() {
        surface.Clear();
        foreach(var slot in slots)slot.Clear();
        Release(ref query);Release(ref ctx);Release(ref device);
    }
}
