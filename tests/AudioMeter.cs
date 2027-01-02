using System;
using System.Threading;
using System.Runtime.InteropServices;
using System.Globalization;
[ComImport,Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
[ComImport,Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDevices {void List(); void Default(int flow,int role,out IDevice device);}
[ComImport,Guid("D666063F-1587-4E43-81F1-B948E807363F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDevice {void Activate(ref Guid iid,uint ctx,IntPtr param,[MarshalAs(UnmanagedType.Interface)]out IManager manager);}
[ComImport,Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IManager {void Control();void Volume();void GetSessionEnumerator(out IEnum items);}
[ComImport,Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IEnum {void GetCount(out int count);void GetSession(int index,[MarshalAs(UnmanagedType.IUnknown)]out object instance);}
[ComImport,Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISession {void State();void Display();void SetDisplay();void Icon();void SetIcon();void Group();void SetGroup();void Register();void Remove();void ID();void Instance();void GetProcessId(out uint pid);}
[ComImport,Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPeak {void GetPeakValue(out float value);}
class Meter {
 [MTAThread] static int Main(string[] args) {
  uint pid=uint.Parse(args[0]);
  var devices=(IDevices)new MMDeviceEnumerator();
  IDevice device; devices.Default(0,0,out device);
  var iid=typeof(IManager).GUID;
  IManager manager;device.Activate(ref iid,23,IntPtr.Zero,out manager);
  IEnum sessions;manager.GetSessionEnumerator(out sessions);
  int count;sessions.GetCount(out count);
  float maximum=-1;
  for(int i=0;i<count;i++) {
    object instance; sessions.GetSession(i,out instance);
    uint owner; ((ISession)instance).GetProcessId(out owner);
    if(owner!=pid)continue;
    IPeak p=(IPeak)instance;
    for(int j=0;j<20;j++){float val;p.GetPeakValue(out val);maximum=Math.Max(maximum,val);Thread.Sleep(12);}
  }
  Console.WriteLine(maximum.ToString("F6",CultureInfo.InvariantCulture));return 0;
 }
}
