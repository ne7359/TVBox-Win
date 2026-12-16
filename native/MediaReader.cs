using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;

// Each seek opens a fresh read on the existing gateway cache. A read starts
// with a little-endian int64 offset, the response starts with the file size
// (zero for a non-seekable live stream). The remainder is pure media data.
internal sealed class MediaReader {
    delegate long ReadFn(IntPtr cookie, IntPtr data, ulong count);
    delegate long SeekFn(IntPtr cookie, long offset);
    delegate long SizeFn(IntPtr cookie);
    delegate void EndFn(IntPtr cookie);
    delegate int OpenFn(IntPtr user, IntPtr uri, IntPtr info);
    [DllImport("libmpv-2.dll")] static extern int mpv_stream_cb_add_ro(IntPtr m, string protocol, IntPtr user, OpenFn open);
    static readonly OpenFn Open = OnOpen;
    static readonly ReadFn Read = OnRead;
    static readonly SeekFn Seek = OnSeek;
    static readonly SizeFn Size = OnSize;
    static readonly EndFn Close = OnClose, Cancel = OnCancel;
    static string name;
    internal static void Register(IntPtr mpv, string pipe) {
        name = pipe;
        if (mpv_stream_cb_add_ro(mpv, "tvboxmedia", IntPtr.Zero, Open) < 0) throw new Exception("stream callback");
    }
    volatile NamedPipeClientStream input;
    volatile bool stopped;
    long length, pos;
    readonly byte[] scratch = new byte[128 * 1024];
    void Begin(long offset) {
        if (stopped) throw new IOException();
        var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        input = pipe;
        if (stopped) { pipe.Dispose(); throw new IOException(); }
        pipe.Connect(4000);
        var bytes = BitConverter.GetBytes(offset);
        pipe.Write(bytes, 0, 8);
        long total = new BinaryReader(pipe).ReadInt64();
        if (total < 0 || (length > 0 && total != length)) throw new IOException();
        length = total;
        pos = offset;
    }
    static MediaReader Get(IntPtr cookie) { return (MediaReader)GCHandle.FromIntPtr(cookie).Target; }
    static int OnOpen(IntPtr user, IntPtr uri, IntPtr info) {
        var r = new MediaReader();
        try {
            r.Begin(0);
            Marshal.WriteIntPtr(info, GCHandle.ToIntPtr(GCHandle.Alloc(r)));
            var funcs = new Delegate[] { Read, Seek, Size, Close, Cancel };
            for (int i=0; i<funcs.Length; i++)
                Marshal.WriteIntPtr(info, (i+1)*IntPtr.Size, Marshal.GetFunctionPointerForDelegate(funcs[i]));
            return 0;
        } catch { r.Stop(); return -13; }
    }
    static long OnRead(IntPtr c, IntPtr dest, ulong count) {
        var r = Get(c);
        try {
            if (r.length > 0 && r.pos >= r.length) return 0;
            if (r.input == null) r.Begin(r.pos);
            int n = r.input.Read(r.scratch, 0, (int)Math.Min(count, (ulong)r.scratch.Length));
            if (n == 0 && r.pos < r.length) return -1;
            Marshal.Copy(r.scratch, 0, dest, n);
            r.pos += n;
            return n;
        } catch { return -1; }
    }
    static long OnSeek(IntPtr c, long offset) {
        var r = Get(c);
        if (r.length <= 0) return -18;
        if (offset < 0 || offset > r.length) return -1;
        if (r.pos != offset) {
            // Do not issue a request until the next read. Some demuxers do
            // several size/seek probes without actually consuming data.
            var old = r.input;
            r.input = null;
            if (old != null) old.Dispose();
            r.pos = offset;
        }
        return r.pos;
    }
    static long OnSize(IntPtr c) { long n=Get(c).length; return n>0 ? n : -18; }
    void Stop() {
        stopped=true;
        var p=input;
        if (p!=null) p.Dispose();
    }
    static void OnCancel(IntPtr c) { Get(c).Stop(); }
    static void OnClose(IntPtr c) { Get(c).Stop(); GCHandle.FromIntPtr(c).Free(); }
}
