param([Parameter(Mandatory = $true)][string]$RequestFile)

$ErrorActionPreference = 'Stop'
$request = Get-Content -LiteralPath $RequestFile -Raw -Encoding UTF8 | ConvertFrom-Json
$workspaceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$allowedRoot = [IO.Path]::GetFullPath((Join-Path $workspaceRoot '.test-data')) + [IO.Path]::DirectorySeparatorChar
$requestPath = [IO.Path]::GetFullPath($RequestFile)
if (-not $requestPath.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Native drag fixture requests must be inside the workspace .test-data directory.'
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.IO;
using System.Drawing;
using System.Text;
using System.Threading;
using System.Collections.Specialized;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class QtoolsNativeDropFixture {
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref Point point);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int width, int height, uint flags);

    static IntPtr Find(uint processId, string title) {
        IntPtr result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr handle, IntPtr unused) {
            uint owner;
            GetWindowThreadProcessId(handle, out owner);
            if (owner != processId || !IsWindowVisible(handle)) return true;
            var text = new StringBuilder(512);
            GetWindowText(handle, text, text.Capacity);
            if (text.ToString() == title) { result = handle; return false; }
            return true;
        }, IntPtr.Zero);
        if (result == IntPtr.Zero) throw new Exception("The isolated target window was not found: " + title);
        return result;
    }

    public static void Run(uint processId, string title, string[] paths, int clientX, int clientY, string resultPath) {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { SetProcessDPIAware(); }
        Application.EnableVisualStyles();
        var target = Find(processId, title);
        ShowWindowAsync(target, 9);
        SetForegroundWindow(target);
        var end = new Point { X = clientX, Y = clientY };
        if (!ClientToScreen(target, ref end)) throw new Exception("Could not translate target coordinates");
        var source = new Form();
        source.Text = "Qtools isolated drag source";
        source.StartPosition = FormStartPosition.Manual;
        source.FormBorderStyle = FormBorderStyle.FixedToolWindow;
        source.Size = new Size(218, 90);
        source.TopMost = true;
        var sourceArea = Screen.FromPoint(new System.Drawing.Point(end.X, end.Y)).WorkingArea;
        source.Location = new System.Drawing.Point(sourceArea.Left + 24, sourceArea.Top + 48);
        var label = new Label { Dock = DockStyle.Fill, Text = "Qtools native FileDrop verification", TextAlign = ContentAlignment.MiddleCenter };
        source.Controls.Add(label);
        var done = false;
        var failure = "";
        var timer = new System.Windows.Forms.Timer { Interval = 12000 };
        timer.Tick += delegate { if (!done) { failure = "Native drag timed out"; mouse_event(4, 0, 0, 0, UIntPtr.Zero); source.Close(); } };
        label.MouseDown += delegate(object sender, MouseEventArgs args) {
            if (args.Button != MouseButtons.Left || done) return;
            try {
                var files = new StringCollection();
                files.AddRange(paths);
                var data = new DataObject();
                data.SetFileDropList(files);
                var effect = label.DoDragDrop(data, DragDropEffects.Copy | DragDropEffects.Link);
                done = true;
                File.WriteAllText(resultPath, "{\"effect\":\"" + effect + "\",\"targetX\":" + end.X + ",\"targetY\":" + end.Y + "}");
            } catch (Exception error) { failure = error.ToString(); }
            source.BeginInvoke((Action)delegate { source.Close(); });
        };
        source.Shown += delegate {
            timer.Start();
            ShowWindowAsync(source.Handle, 5);
            source.Activate();
            source.BringToFront();
            var sourceHandle = source.Handle;
            System.Drawing.Point begin = label.PointToScreen(new System.Drawing.Point(label.Width / 2, label.Height / 2));
            var sender = new Thread(delegate() {
                try {
                    Thread.Sleep(350);
                    var moved = false;
                    Point actual;
                    uint mouseOwner = 0;
                    for (int retry = 0; retry < 15; retry++) {
                        SetWindowPos(sourceHandle, new IntPtr(-1), 0, 0, 0, 0, 0x0043);
                        SetForegroundWindow(sourceHandle);
                        Thread.Sleep(120);
                        begin = (System.Drawing.Point)source.Invoke((Func<System.Drawing.Point>)delegate { return label.PointToScreen(new System.Drawing.Point(label.Width / 2, label.Height / 2)); });
                        moved = SetCursorPos(begin.X, begin.Y);
                        GetCursorPos(out actual);
                        GetWindowThreadProcessId(WindowFromPoint(actual), out mouseOwner);
                        if (mouseOwner == System.Diagnostics.Process.GetCurrentProcess().Id) break;
                    }
                    GetCursorPos(out actual);
                    Rect sourceRect; GetWindowRect(sourceHandle, out sourceRect);
                    File.WriteAllText(resultPath + ".source.json", "{\"sourceX\":" + begin.X + ",\"sourceY\":" + begin.Y + ",\"sourceLeft\":" + sourceRect.Left + ",\"sourceTop\":" + sourceRect.Top + ",\"sourceRight\":" + sourceRect.Right + ",\"sourceBottom\":" + sourceRect.Bottom + ",\"cursorX\":" + actual.X + ",\"cursorY\":" + actual.Y + ",\"moved\":" + moved.ToString().ToLowerInvariant() + ",\"underMousePid\":" + mouseOwner + ",\"sourcePid\":" + System.Diagnostics.Process.GetCurrentProcess().Id + "}");
                    if (mouseOwner != System.Diagnostics.Process.GetCurrentProcess().Id) {
                        var screen = Screen.FromPoint(begin).Bounds;
                        using (var bitmap = new Bitmap(screen.Width, screen.Height)) {
                            using (var graphics = Graphics.FromImage(bitmap)) graphics.CopyFromScreen(screen.Left, screen.Top, 0, 0, bitmap.Size);
                            bitmap.Save(resultPath + ".desktop.png");
                        }
                        throw new Exception("The native source is obscured; refusing to drag another process");
                    }
                    Thread.Sleep(150);
                    mouse_event(2, 0, 0, 0, UIntPtr.Zero);
                    Thread.Sleep(200);
                    for (int step = 1; step <= 24; step++) {
                        SetCursorPos(begin.X + (end.X - begin.X) * step / 24, begin.Y + (end.Y - begin.Y) * step / 24);
                        Thread.Sleep(18);
                    }
                    Thread.Sleep(350);
                    mouse_event(4, 0, 0, 0, UIntPtr.Zero);
                } catch (Exception error) { failure = error.ToString(); mouse_event(4, 0, 0, 0, UIntPtr.Zero); source.BeginInvoke((Action)delegate { source.Close(); }); }
            });
            sender.IsBackground = true;
            sender.Start();
        };
        Application.Run(source);
        timer.Dispose();
        source.Dispose();
        if (!String.IsNullOrEmpty(failure)) throw new Exception(failure);
        if (!done) throw new Exception("Native drag never started");
    }

    public static void PositionExplorer(IntPtr explorer, uint processId, string title, int clientX, int clientY) {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { SetProcessDPIAware(); }
        var target = Find(processId, title);
        ShowWindowAsync(target, 9);
        var end = new Point { X = clientX, Y = clientY };
        if (!ClientToScreen(target, ref end)) throw new Exception("Could not translate target coordinates");
        var area = Screen.FromPoint(new System.Drawing.Point(end.X, end.Y)).WorkingArea;
        int width = Math.Min(560, area.Width * 2 / 5);
        // Keep the file-list item in the exposed screen edge even when the
        // desktop's assistant window is pinned over the middle of the display.
        int left = end.X < area.Left + area.Width / 2 ? area.Right - width : area.Left - 160;
        SetWindowPos(explorer, IntPtr.Zero, left, area.Top + 50, width, Math.Min(600, area.Height - 80), 0x0040);
        SetForegroundWindow(explorer);
    }

    public static void DragFromScreen(IntPtr explorer, uint processId, string title, int sourceX, int sourceY, int clientX, int clientY, string resultPath) {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { SetProcessDPIAware(); }
        var target = Find(processId, title);
        ShowWindowAsync(target, 9);
        SetWindowPos(explorer, new IntPtr(-1), 0, 0, 0, 0, 0x0043);
        SetForegroundWindow(explorer);
        Thread.Sleep(250);
        var end = new Point { X = clientX, Y = clientY };
        if (!ClientToScreen(target, ref end)) throw new Exception("Could not translate target coordinates");
        SetCursorPos(sourceX, sourceY);
        Point sourcePoint = new Point { X = sourceX, Y = sourceY };
        uint sourceOwner; GetWindowThreadProcessId(WindowFromPoint(sourcePoint), out sourceOwner);
        uint explorerOwner; GetWindowThreadProcessId(explorer, out explorerOwner);
        var screen = Screen.FromPoint(new System.Drawing.Point(sourceX, sourceY)).Bounds;
        using (var bitmap = new Bitmap(screen.Width, screen.Height)) {
            using (var graphics = Graphics.FromImage(bitmap)) graphics.CopyFromScreen(screen.Left, screen.Top, 0, 0, bitmap.Size);
            bitmap.Save(resultPath + ".explorer-source.png");
        }
        File.WriteAllText(resultPath + ".source.json", "{\"sourcePid\":" + explorerOwner + ",\"underMousePid\":" + sourceOwner + ",\"sourceX\":" + sourceX + ",\"sourceY\":" + sourceY + ",\"targetX\":" + end.X + ",\"targetY\":" + end.Y + "}");
        if (sourceOwner != explorerOwner) throw new Exception("The Explorer item is obscured; refusing to drag another process");
        Thread.Sleep(150);
        mouse_event(2, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(250);
        for (int step = 1; step <= 40; step++) {
            SetCursorPos(sourceX + (end.X - sourceX) * step / 40, sourceY + (end.Y - sourceY) * step / 40);
            Thread.Sleep(22);
        }
        Thread.Sleep(400);
        mouse_event(4, 0, 0, 0, UIntPtr.Zero);
        File.WriteAllText(resultPath, "{\"source\":\"explorer\",\"sourcePid\":" + explorerOwner + ",\"sourceX\":" + sourceX + ",\"sourceY\":" + sourceY + ",\"targetX\":" + end.X + ",\"targetY\":" + end.Y + "}");
    }
}
'@

if ($request.mode -eq 'explorer') {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $shell = New-Object -ComObject Shell.Application
    $explorerWindow = $null
    try {
        $folderPath = [IO.Path]::GetFullPath([string]$request.explorerFolder)
        if (-not $folderPath.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Explorer fixture must remain inside .test-data' }
        $shell.Explore($folderPath)
        for ($attempt = 0; $attempt -lt 80 -and -not $explorerWindow; $attempt++) {
            Start-Sleep -Milliseconds 100
            foreach ($window in $shell.Windows()) {
                try { if ($window.Document.Folder.Self.Path -eq $folderPath) { $explorerWindow = $window; break } } catch { }
            }
        }
        if (-not $explorerWindow) { throw 'Isolated Explorer fixture window did not open' }
        [QtoolsNativeDropFixture]::ShowWindowAsync([IntPtr]$explorerWindow.HWND, 9) | Out-Null
        [QtoolsNativeDropFixture]::PositionExplorer([IntPtr]$explorerWindow.HWND, [uint32]$request.pid, [string]$request.title, [int]$request.x, [int]$request.y)
        $explorerWindow.Document.SelectItem(([string]$request.paths[0]), 29)
        Start-Sleep -Milliseconds 300
        $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$explorerWindow.HWND)
        $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
        $items = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
        $selected = $null
        $fileName = [IO.Path]::GetFileName([string]$request.paths[0])
        $fileStem = [IO.Path]::GetFileNameWithoutExtension([string]$request.paths[0])
        foreach ($item in $items) {
            if ($item.Current.Name -eq $fileName -or $item.Current.Name -eq $fileStem) { $selected = $item; break }
        }
        if (-not $selected) { throw ('Explorer file item not found: ' + $fileName) }
        $bounds = $selected.Current.BoundingRectangle
        [QtoolsNativeDropFixture]::DragFromScreen([IntPtr]$explorerWindow.HWND, [uint32]$request.pid, [string]$request.title, [int]($bounds.Left + [Math]::Min(40, $bounds.Width / 2)), [int]($bounds.Top + $bounds.Height / 2), [int]$request.x, [int]$request.y, [string]$request.resultPath)
    } finally {
        if ($explorerWindow) {
            try { if ($explorerWindow.Document.Folder.Self.Path -eq [string]$request.explorerFolder) { $explorerWindow.Quit() } } catch { }
        }
    }
} else {
    [QtoolsNativeDropFixture]::Run([uint32]$request.pid, [string]$request.title, [string[]]$request.paths, [int]$request.x, [int]$request.y, [string]$request.resultPath)
}
