[CmdletBinding(DefaultParameterSetName = 'Capture')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Capture')]
    [ValidateRange(1, 2147483647)][int]$TargetProcessId,
    [Parameter(Mandatory = $true, ParameterSetName = 'Capture')]
    [string]$ExpectedExecutable,
    [Parameter(Mandatory = $true, ParameterSetName = 'Capture')]
    [string]$TargetWindowHandle,
    [Parameter(Mandatory = $true, ParameterSetName = 'Capture')]
    [string]$OutputDirectory,
    [Parameter(ParameterSetName = 'Capture')]
    [ValidateRange(24, 96)][int]$Padding = 48,
    [Parameter(Mandatory = $true, ParameterSetName = 'Compile')]
    [switch]$CompileOnly
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class QtoolsShadowEvidence {
    [StructLayout(LayoutKind.Sequential)] public struct Rect {
        public int left, top, right, bottom;
        public int width { get { return right - left; } }
        public int height { get { return bottom - top; } }
    }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int x, y; }
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetWindowRect(IntPtr handle, out Rect rect);
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetClientRect(IntPtr handle, out Rect rect);
    [DllImport("user32.dll", SetLastError = true)] static extern bool ClientToScreen(IntPtr handle, ref Point point);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr handle);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr handle, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr handle, int command);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPos(IntPtr handle, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr handle, StringBuilder text, int count);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr handle, int attribute, out Rect value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();

    const uint NoActivate = 0x0010, NoZOrder = 0x0004, Show = 0x0040;
    const int BackgroundRed = 242, BackgroundGreen = 245, BackgroundBlue = 249;

    sealed class Backdrop : Form {
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams {
            get {
                var value = base.CreateParams;
                value.ExStyle |= 0x08000000 | 0x00000080;
                return value;
            }
        }
        public Backdrop(Rectangle bounds) {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            BackColor = Color.FromArgb(BackgroundRed, BackgroundGreen, BackgroundBlue);
            Bounds = bounds;
            Text = "Qtools owned-window shadow evidence backdrop";
        }
    }
    public sealed class Band {
        public string edge;
        public int firstDistance, lastDistance, samples, pixelsDarkerByAtLeastOne, pixelsLighterByAtLeastOne;
        public double meanDarkening, maximumDarkening, meanBaselineColorError;
        public double baselineRepeatMeanDifference, afterRepeatMeanDifference;
    }
    public sealed class Evidence {
        public string status = "inconclusive", error, executable, windowHandle, title, capturedAt;
        public int processId, padding;
        public bool captureSucceeded, helperPerMonitorDpiAware, originalVisible, targetMovedForCapture;
        public int helperDpiAwarenessError, extendedFrameStatus;
        public Rect originalOuter, outer, clientScreen, extendedFrameBounds, measuredEdge, captureRoi;
        public string edgeBasis, beforeImage, afterImage, differenceImage;
        public string units = "physical screen pixels; this helper requests per-monitor DPI awareness v2";
        public string foregroundBefore, foregroundAfter;
        public bool targetVisibilityRestored, targetPositionRestored, backdropRemoved;
        public List<Band> exteriorBands = new List<Band>();
        public Dictionary<string, double> clientEdgeDarkening = new Dictionary<string, double>();
        public Dictionary<string, double> clientInnerEdgeDarkening = new Dictionary<string, double>();
        public List<string> notes = new List<string>();
    }

    static string HandleText(IntPtr value) { return "0x" + value.ToInt64().ToString("X"); }
    static Rect ReadOuter(IntPtr handle) {
        Rect value;
        if (!GetWindowRect(handle, out value)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return value;
    }
    static Rect ReadClient(IntPtr handle) {
        Rect value;
        if (!GetClientRect(handle, out value)) throw new Win32Exception(Marshal.GetLastWin32Error());
        var first = new Point { x = value.left, y = value.top };
        var last = new Point { x = value.right, y = value.bottom };
        if (!ClientToScreen(handle, ref first) || !ClientToScreen(handle, ref last))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return new Rect { left = first.x, top = first.y, right = last.x, bottom = last.y };
    }
    static void Validate(uint processId, string executable, IntPtr handle) {
        using (var process = Process.GetProcessById((int)processId)) {
            string actual = Path.GetFullPath(process.MainModule.FileName);
            if (!String.Equals(actual, executable, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Target PID no longer belongs to the expected test executable.");
        }
        uint owner;
        GetWindowThreadProcessId(handle, out owner);
        if (!IsWindow(handle) || owner != processId || GetAncestor(handle, 2) != handle)
            throw new InvalidOperationException("Target HWND is not a top-level window of the explicitly selected process.");
    }
    static void SetPosition(IntPtr handle, IntPtr after, Rect value, uint flags) {
        if (!SetWindowPos(handle, after, value.left, value.top, value.width, value.height, flags))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    static void Settle() {
        Application.DoEvents();
        DwmFlush();
        Thread.Sleep(240);
        Application.DoEvents();
        DwmFlush();
    }
    static Bitmap Capture(Rect area) {
        var bitmap = new Bitmap(area.width, area.height, PixelFormat.Format24bppRgb);
        try {
            using (var graphics = Graphics.FromImage(bitmap))
                graphics.CopyFromScreen(area.left, area.top, 0, 0, bitmap.Size, CopyPixelOperation.SourceCopy);
            return bitmap;
        } catch { bitmap.Dispose(); throw; }
    }
    static void RequireBackdropAt(Rect area, IntPtr backdrop, Rect? except) {
        for (int y = area.top + 3; y < area.bottom; y += 17) {
            for (int x = area.left + 3; x < area.right; x += 17) {
                if (except.HasValue && x >= except.Value.left - 2 && x < except.Value.right + 2
                    && y >= except.Value.top - 2 && y < except.Value.bottom + 2) continue;
                var point = new Point { x = x, y = y };
                if (GetAncestor(WindowFromPoint(point), 2) != backdrop)
                    throw new InvalidOperationException("Another window obscures the owned capture ROI; no unrelated content will be captured.");
            }
        }
    }
    static double Luminance(Color color) { return (color.R * 2126 + color.G * 7152 + color.B * 722) / 10000.0; }
    static double ChannelDifference(Color first, Color second) {
        return (Math.Abs(first.R - second.R) + Math.Abs(first.G - second.G) + Math.Abs(first.B - second.B)) / 3.0;
    }
    static double MeanEdgeDarkening(Bitmap image, int startX, int startY, int length, int stepX, int stepY) {
        int corner = length / 5;
        double darkening = 0;
        for (int along = corner; along < length - corner; along++) {
            int column = startX + (stepX == 0 ? along : 0);
            int row = startY + (stepY == 0 ? along : 0);
            darkening += Luminance(image.GetPixel(column + stepX, row + stepY)) - Luminance(image.GetPixel(column, row));
        }
        return darkening / (length - 2 * corner);
    }
    static void AddClientEdges(Evidence evidence, Bitmap image) {
        Rect client = evidence.clientScreen;
        int left = client.left - evidence.captureRoi.left, top = client.top - evidence.captureRoi.top;
        evidence.clientEdgeDarkening["left"] = MeanEdgeDarkening(image, left - 1, top, client.height, -1, 0);
        evidence.clientEdgeDarkening["right"] = MeanEdgeDarkening(image, left + client.width, top, client.height, 1, 0);
        evidence.clientEdgeDarkening["top"] = MeanEdgeDarkening(image, left, top - 1, client.width, 0, -1);
        evidence.clientEdgeDarkening["bottom"] = MeanEdgeDarkening(image, left, top + client.height, client.width, 0, 1);
        evidence.clientInnerEdgeDarkening["left"] = MeanEdgeDarkening(image, left, top, client.height, 1, 0);
        evidence.clientInnerEdgeDarkening["right"] = MeanEdgeDarkening(image, left + client.width - 1, top, client.height, -1, 0);
        evidence.clientInnerEdgeDarkening["top"] = MeanEdgeDarkening(image, left, top, client.width, 0, 1);
        evidence.clientInnerEdgeDarkening["bottom"] = MeanEdgeDarkening(image, left, top + client.height - 1, client.width, 0, -1);
    }
    static void AddBands(Evidence evidence, Bitmap before, Bitmap beforeRepeat, Bitmap after, Bitmap afterRepeat) {
        int[] limits = new int[] { 1, 3, 7, 15, 31, evidence.padding + 1 };
        string[] edges = new string[] { "left", "top", "right", "bottom" };
        foreach (string edge in edges) {
            for (int band = 0; band < limits.Length - 1; band++) {
                int last = Math.Min(evidence.padding, limits[band + 1] - 1);
                if (last < limits[band]) continue;
                var value = new Band { edge = edge, firstDistance = limits[band], lastDistance = last };
                bool vertical = edge == "left" || edge == "right";
                int length = vertical ? evidence.measuredEdge.height : evidence.measuredEdge.width;
                int corner = Math.Max(16, length / 5);
                for (int distance = limits[band]; distance <= last; distance++) {
                    for (int along = corner; along < length - corner; along++) {
                        int screenX = vertical
                            ? (edge == "left" ? evidence.measuredEdge.left - distance : evidence.measuredEdge.right - 1 + distance)
                            : evidence.measuredEdge.left + along;
                        int screenY = vertical ? evidence.measuredEdge.top + along
                            : (edge == "top" ? evidence.measuredEdge.top - distance : evidence.measuredEdge.bottom - 1 + distance);
                        int x = screenX - evidence.captureRoi.left, y = screenY - evidence.captureRoi.top;
                        if (x < 0 || y < 0 || x >= before.Width || y >= before.Height) continue;
                        Color original = before.GetPixel(x, y), current = after.GetPixel(x, y);
                        double darkening = Luminance(original) - Luminance(current);
                        value.samples++;
                        value.meanDarkening += darkening;
                        value.maximumDarkening = Math.Max(value.maximumDarkening, darkening);
                        if (darkening >= 1) value.pixelsDarkerByAtLeastOne++;
                        if (darkening <= -1) value.pixelsLighterByAtLeastOne++;
                        value.meanBaselineColorError += ChannelDifference(original, Color.FromArgb(BackgroundRed, BackgroundGreen, BackgroundBlue));
                        value.baselineRepeatMeanDifference += ChannelDifference(original, beforeRepeat.GetPixel(x, y));
                        value.afterRepeatMeanDifference += ChannelDifference(current, afterRepeat.GetPixel(x, y));
                    }
                }
                if (value.samples > 0) {
                    value.meanDarkening /= value.samples;
                    value.meanBaselineColorError /= value.samples;
                    value.baselineRepeatMeanDifference /= value.samples;
                    value.afterRepeatMeanDifference /= value.samples;
                    evidence.exteriorBands.Add(value);
                }
            }
        }
    }
    static Bitmap Difference(Bitmap before, Bitmap after) {
        var difference = new Bitmap(before.Width, before.Height, PixelFormat.Format24bppRgb);
        for (int y = 0; y < before.Height; y++) for (int x = 0; x < before.Width; x++) {
            Color first = before.GetPixel(x, y), last = after.GetPixel(x, y);
            int darkening = (int)Math.Round(Math.Max(0, Luminance(first) - Luminance(last)));
            int lightening = (int)Math.Round(Math.Max(0, Luminance(last) - Luminance(first)));
            difference.SetPixel(x, y, Color.FromArgb(Math.Min(255, lightening * 6), Math.Min(255, darkening * 6), 0));
        }
        return difference;
    }
    public static Evidence Run(int selectedProcessId, string expectedExecutable, long selectedHandle, string output, int padding) {
        var value = new Evidence {
            processId = selectedProcessId, executable = Path.GetFullPath(expectedExecutable),
            windowHandle = HandleText(new IntPtr(selectedHandle)), padding = padding,
            capturedAt = DateTime.UtcNow.ToString("o")
        };
        value.notes.Add("Only the target-window ROI is copied from the display. No mouse, keyboard or foreground-activation APIs are used.");
        value.notes.Add("The native outer/client/DWM rectangles and CDP screenshots cannot by themselves prove compositor shadow pixels.");
        value.notes.Add("Bands exclude corners and report signed luminance darkening plus capture repeatability; no numeric threshold is treated as an acceptance pass.");
        value.notes.Add("Client edge darkening measures mean luminance at the second pixel minus the first, separately outside and inside the client, excluding corners. A positive spike suggests a dark 1px border.");
        value.notes.Add("Difference image amplifies darkening in green and lightening in red by six times; the window body is included for alignment only.");
        IntPtr target = new IntPtr(selectedHandle);
        Backdrop backdrop = null;
        Bitmap before = null, beforeRepeat = null, after = null, afterRepeat = null;
        bool validated = false;
        try {
            value.helperPerMonitorDpiAware = SetProcessDpiAwarenessContext(new IntPtr(-4));
            value.helperDpiAwarenessError = value.helperPerMonitorDpiAware ? 0 : Marshal.GetLastWin32Error();
            if (!value.helperPerMonitorDpiAware) throw new InvalidOperationException("Physical-pixel capture requires per-monitor DPI awareness v2.");
            Validate((uint)selectedProcessId, value.executable, target);
            validated = true;
            value.originalVisible = IsWindowVisible(target);
            value.originalOuter = ReadOuter(target);
            value.foregroundBefore = HandleText(GetForegroundWindow());
            if (IsIconic(target) || IsZoomed(target)) throw new InvalidOperationException("Use a restored, non-minimized owned window for exterior-shadow evidence.");
            var title = new StringBuilder(1024);
            GetWindowText(target, title, title.Capacity);
            value.title = title.ToString();
            var work = Screen.FromHandle(target).WorkingArea;
            int guard = padding + 8;
            if (value.originalOuter.width < 80 || value.originalOuter.height < 80
                || value.originalOuter.width + guard * 2 > work.Width || value.originalOuter.height + guard * 2 > work.Height)
                throw new InvalidOperationException("The restored target and its exterior ROI do not fit in the monitor work area.");
            Rect position = value.originalOuter;
            if (position.left < work.Left + guard || position.right > work.Right - guard
                || position.top < work.Top + guard || position.bottom > work.Bottom - guard) {
                position.left = work.Left + (work.Width - value.originalOuter.width) / 2;
                position.top = work.Top + (work.Height - value.originalOuter.height) / 2;
                position.right = position.left + value.originalOuter.width;
                position.bottom = position.top + value.originalOuter.height;
                SetPosition(target, IntPtr.Zero, position, NoActivate | NoZOrder);
                value.targetMovedForCapture = true;
            }
            value.outer = ReadOuter(target);
            value.clientScreen = ReadClient(target);
            Rect extended;
            value.extendedFrameStatus = DwmGetWindowAttribute(target, 9, out extended, Marshal.SizeOf(typeof(Rect)));
            value.extendedFrameBounds = extended;
            value.measuredEdge = value.extendedFrameStatus == 0 && extended.width > 0 && extended.height > 0 ? extended : value.outer;
            value.edgeBasis = value.extendedFrameStatus == 0 ? "DWMWA_EXTENDED_FRAME_BOUNDS" : "GetWindowRect fallback";
            value.captureRoi = new Rect { left = value.outer.left - padding, top = value.outer.top - padding,
                right = value.outer.right + padding, bottom = value.outer.bottom + padding };
            var boardBounds = new Rectangle(value.captureRoi.left - 4, value.captureRoi.top - 4,
                value.captureRoi.width + 8, value.captureRoi.height + 8);
            backdrop = new Backdrop(boardBounds);
            backdrop.Show();
            Rect board = new Rect { left = boardBounds.Left, top = boardBounds.Top, right = boardBounds.Right, bottom = boardBounds.Bottom };
            SetPosition(backdrop.Handle, target, board, NoActivate | Show);
            Validate((uint)selectedProcessId, value.executable, target);
            ShowWindow(target, 0);
            Settle();
            RequireBackdropAt(value.captureRoi, backdrop.Handle, null);
            before = Capture(value.captureRoi);
            Settle();
            RequireBackdropAt(value.captureRoi, backdrop.Handle, null);
            beforeRepeat = Capture(value.captureRoi);
            Validate((uint)selectedProcessId, value.executable, target);
            ShowWindow(target, 4);
            SetPosition(backdrop.Handle, target, board, NoActivate | Show);
            Settle();
            if (!IsWindowVisible(target)) throw new InvalidOperationException("The selected test window hid itself before capture.");
            Rect current = ReadOuter(target);
            if (current.left != value.outer.left || current.top != value.outer.top
                || current.right != value.outer.right || current.bottom != value.outer.bottom)
                throw new InvalidOperationException("The selected window changed geometry during capture; use a settled test window.");
            RequireBackdropAt(value.captureRoi, backdrop.Handle, value.outer);
            var center = new Point { x = (value.clientScreen.left + value.clientScreen.right) / 2,
                y = (value.clientScreen.top + value.clientScreen.bottom) / 2 };
            if (GetAncestor(WindowFromPoint(center), 2) != target)
                throw new InvalidOperationException("The selected window body is obscured; refusing a misleading capture.");
            after = Capture(value.captureRoi);
            Settle();
            RequireBackdropAt(value.captureRoi, backdrop.Handle, value.outer);
            afterRepeat = Capture(value.captureRoi);
            value.beforeImage = Path.Combine(output, "before-backdrop.png");
            value.afterImage = Path.Combine(output, "after-owned-window.png");
            value.differenceImage = Path.Combine(output, "difference-amplified.png");
            before.Save(value.beforeImage, ImageFormat.Png);
            after.Save(value.afterImage, ImageFormat.Png);
            using (var difference = Difference(before, after)) difference.Save(value.differenceImage, ImageFormat.Png);
            AddClientEdges(value, after);
            AddBands(value, before, beforeRepeat, after, afterRepeat);
            value.captureSucceeded = true;
            value.status = "captured; inspect exterior bands and repeatability, not a pass/fail claim";
        } catch (Exception error) {
            value.error = error.ToString();
        } finally {
            if (before != null) before.Dispose();
            if (beforeRepeat != null) beforeRepeat.Dispose();
            if (after != null) after.Dispose();
            if (afterRepeat != null) afterRepeat.Dispose();
            if (backdrop != null) {
                backdrop.Hide();
                backdrop.Dispose();
            }
            value.backdropRemoved = backdrop == null || backdrop.IsDisposed;
            if (validated) {
                try {
                    Validate((uint)selectedProcessId, value.executable, target);
                    if (value.targetMovedForCapture) SetPosition(target, IntPtr.Zero, value.originalOuter, NoActivate | NoZOrder);
                    if (IsWindowVisible(target) != value.originalVisible) ShowWindow(target, value.originalVisible ? 4 : 0);
                    Rect restored = ReadOuter(target);
                    value.targetPositionRestored = restored.left == value.originalOuter.left && restored.top == value.originalOuter.top
                        && restored.right == value.originalOuter.right && restored.bottom == value.originalOuter.bottom;
                    value.targetVisibilityRestored = IsWindowVisible(target) == value.originalVisible;
                } catch (Exception restoreError) { value.notes.Add("Target restoration could not be completed: " + restoreError.Message); }
            }
            value.foregroundAfter = HandleText(GetForegroundWindow());
        }
        return value;
    }
}
'@

if ($CompileOnly) {
    Write-Output 'Window shadow evidence helper compiled; no native calls or desktop capture were executed.'
    return
}

$workspaceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$resolvedOutput = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$resolvedOutput = [IO.Path]::GetFullPath($resolvedOutput)
$allowedRoots = @('test-artifacts', '.test-data') | ForEach-Object {
    [IO.Path]::GetFullPath((Join-Path $workspaceRoot $_)) + [IO.Path]::DirectorySeparatorChar
}
if (-not @($allowedRoots | Where-Object { $resolvedOutput.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count) {
    throw 'Shadow evidence output must be a new directory below workspace test-artifacts or .test-data.'
}
if (Test-Path -LiteralPath $resolvedOutput) { throw 'Shadow evidence output directory already exists; refusing to overwrite.' }
$resolvedExecutable = [IO.Path]::GetFullPath($ExpectedExecutable)
if (-not (Test-Path -LiteralPath $resolvedExecutable -PathType Leaf)) { throw 'Expected executable does not exist.' }
if ($TargetWindowHandle.StartsWith('0x', [StringComparison]::OrdinalIgnoreCase)) {
    $handleValue = [Convert]::ToInt64($TargetWindowHandle.Substring(2), 16)
} else {
    $handleValue = [Convert]::ToInt64($TargetWindowHandle, 10)
}
if ($handleValue -le 0) { throw 'An explicit, nonzero target HWND is required.' }
New-Item -ItemType Directory -Path $resolvedOutput | Out-Null
$evidence = [QtoolsShadowEvidence]::Run($TargetProcessId, $resolvedExecutable, $handleValue, $resolvedOutput, $Padding)
$json = $evidence | ConvertTo-Json -Depth 12
[IO.File]::WriteAllText((Join-Path $resolvedOutput 'result.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Output $json
if (-not $evidence.captureSucceeded -or -not $evidence.targetVisibilityRestored -or -not $evidence.targetPositionRestored -or -not $evidence.backdropRemoved) {
    exit 1
}
