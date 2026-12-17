param([int]$HostPid, [string]$ExpectedExe, [string]$WindowTitle)
$ErrorActionPreference = 'Stop'
if ((Get-Process -Id $HostPid).Path -ne $ExpectedExe) { throw 'Unexpected host executable' }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Threading;
public static class InputProbe {
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string cls,string name);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Rectangle rect);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flags);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int width,int height,uint flags);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,int data,UIntPtr extra);
  [DllImport("user32.dll")] static extern bool SetThreadDpiAwarenessContext(IntPtr context);
  static void Pump(int ms) {
    for (int n=0;n<ms;n+=10) { Application.DoEvents(); Thread.Sleep(10); }
  }
  static void Check(Point point,IntPtr target) {
    Cursor.Position=point;
    Pump(200);
    if (Cursor.Position!=point || GetAncestor(WindowFromPoint(point),2)!=target)
      throw new Exception("Unexpected native hit at "+point+" cursor="+Cursor.Position+" actual="+GetAncestor(WindowFromPoint(point),2)+" expected="+target+"; input cancelled");
  }
  public static void Run(int pid,string title) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    var host=FindWindow(null,title);
    uint owner;
    GetWindowThreadProcessId(host,out owner);
    Rectangle r;
    if (owner!=pid || !GetWindowRect(host,out r)) throw new Exception("Owned test window missing");
    // GetWindowRect stores right and bottom in the final two int fields.
    r=Rectangle.FromLTRB(r.X,r.Y,r.Width,r.Height);
    if (!Screen.FromRectangle(r).Bounds.Contains(r)) throw new Exception("Test window is off screen");
    var previous=Cursor.Position;
    try {
      using(var back=new Form()) {
        back.FormBorderStyle=FormBorderStyle.None;
        back.StartPosition=FormStartPosition.Manual;
        back.Bounds=r;
        back.TopMost=false;
        int clicks=0,scroll=0,released=0;
        back.MouseUp+=delegate { released++; };
        back.MouseClick+=delegate { clicks++; };
        back.MouseWheel+=delegate { scroll++; };
        back.Show();
        Pump(150);
        if(!SetWindowPos(host,new IntPtr(-1),0,0,0,0,0x13)) throw new Exception("Cannot raise test window");
        var center=new Point(r.Left+r.Width/2,r.Top+r.Height/2);
        var outside=new Point(r.Left+r.Width/5,center.Y);
        Check(center,host);
        Check(outside,back.Handle);
        mouse_event(2,0,0,0,UIntPtr.Zero);
        mouse_event(4,0,0,0,UIntPtr.Zero);
        Pump(100);
        Check(outside,back.Handle);
        mouse_event(0x800,0,0,120,UIntPtr.Zero);
        Pump(150);
        if(clicks!=1 || scroll!=1) throw new Exception("Underlying process missed click or wheel");
        Check(outside,back.Handle);
        mouse_event(2,0,0,0,UIntPtr.Zero);
        try {
          Pump(100);
          if (!back.Capture) throw new Exception("Underlying process did not capture mouse");
          Cursor.Position=center;
          Pump(150);
          if(!back.Capture || GetAncestor(WindowFromPoint(center),2)!=back.Handle)
            throw new Exception("Cross-boundary drag lost its target");
        } finally { mouse_event(4,0,0,0,UIntPtr.Zero); }
        Pump(150);
        if(released!=2 || back.Capture) throw new Exception("Underlying process did not release capture");
        SetWindowPos(host,new IntPtr(-1),0,0,0,0,0x13);
        Check(center,host);
      }
    } finally {
      SetWindowPos(host,new IntPtr(-2),0,0,0,0,0x13);
      Cursor.Position=previous;
    }
  }
}
'@
[InputProbe]::Run($HostPid,$WindowTitle)
