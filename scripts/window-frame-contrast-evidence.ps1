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
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class QtoolsFrameContrastEvidence {
    [StructLayout(LayoutKind.Sequential)] public struct Rect {
        public int left, top, right, bottom;
        public int width { get { return right - left; } }
        public int height { get { return bottom - top; } }
    }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int x, y; }
    delegate bool EnumWindowProc(IntPtr handle, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowProc callback, IntPtr state);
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
    [DllImport("user32.dll")] static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] static extern bool AreDpiAwarenessContextsEqual(IntPtr first, IntPtr second);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr handle, StringBuilder text, int count);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr handle, int attribute, out Rect value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr handle, int attribute, out int value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();

    const uint NoActivate = 0x0010, NoZOrder = 0x0004, Show = 0x0040;

    sealed class Backdrop : Form {
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams {
            get {
                var value = base.CreateParams;
                value.ExStyle |= 0x08000000 | 0x00000080;
                return value;
            }
        }
        public Backdrop(Rectangle bounds, Color color) {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            BackColor = color;
            Bounds = bounds;
            Text = "Qtools owned-window frame contrast evidence backdrop";
        }
    }
    public sealed class Band {
        public string edge;
        public int firstDistance, lastDistance, samples, pixelsDarkerByAtLeastOne, pixelsLighterByAtLeastOne;
        public double meanDarkening, maximumDarkening, meanBaselineColorError;
        public double baselineRepeatMeanDifference, afterRepeatMeanDifference;
    }
    public sealed class Evidence {
        public string status = "inconclusive", error, executable, windowHandle, title, capturedAt, backgroundName;
        public int backgroundRed, backgroundGreen, backgroundBlue;
        public int processId, padding;
        public bool captureSucceeded, helperPerMonitorDpiAware, originalVisible, targetMovedForCapture;
        public int helperDpiAwarenessError, extendedFrameStatus;
        public Rect originalOuter, outer, clientScreen, extendedFrameBounds, measuredEdge, captureRoi;
        public string edgeBasis, beforeImage, afterImage, differenceImage;
        public string units = "physical screen pixels; this helper requests per-monitor DPI awareness v2";
        public string foregroundBefore, foregroundAfter;
        public bool targetVisibilityRestored, targetPositionRestored, backdropRemoved, foregroundUnchanged;
        public List<Band> exteriorBands = new List<Band>();
        public List<string> notes = new List<string>();
    }
    public sealed class PixelProbe {
        public string region;
        public int x, y, offsetX, offsetY;
        public int[] whiteRgb, blackRgb;
        public double normalizedBackgroundResponse;
    }
    public sealed class TopEdgeProfile {
        public int offsetY, samples;
        public double whiteRed, whiteGreen, whiteBlue, blackRed, blackGreen, blackBlue;
        public double normalizedBackgroundResponse;
    }
    public sealed class Contrast {
        public string status = "inconclusive", error, capturedAt;
        public bool captureSucceeded, targetVisibilityRestored, targetPositionRestored, backdropRemoved, foregroundUnchanged;
        public string cornerComparisonImage, topEdgeComparisonImage, backgroundResponseImage, pixelCsv;
        public string units = "physical screen pixels; offsets use the DWM frame edge where available";
        public List<Evidence> captures = new List<Evidence>();
        public List<PixelProbe> cornerProbes = new List<PixelProbe>();
        public List<TopEdgeProfile> topEdgeRows = new List<TopEdgeProfile>();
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
        if (processId == 41024) throw new InvalidOperationException("The protected user process may not be used as a contrast fixture.");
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
    static void RequireNoObscuringWindows(Rect area, IntPtr backdrop, IntPtr allowedTarget) {
        bool reachedBackdrop = false;
        string obscured = null;
        EnumWindowProc callback = delegate(IntPtr handle, IntPtr unused) {
            if (handle == backdrop) { reachedBackdrop = true; return false; }
            if (handle == allowedTarget || !IsWindowVisible(handle) || IsIconic(handle)) return true;
            int cloaked;
            if (DwmGetWindowAttribute(handle, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
            Rect rect;
            if (!GetWindowRect(handle, out rect)) {
                obscured = "The z-order visibility check could not read an overlying native window.";
                return false;
            }
            if (rect.width > 0 && rect.height > 0 && rect.left < area.right && rect.right > area.left
                && rect.top < area.bottom && rect.bottom > area.top) {
                obscured = "Another visible window intersects the target ROI above the backdrop; refusing unrelated pixels.";
                return false;
            }
            return true;
        };
        EnumWindows(callback, IntPtr.Zero);
        GC.KeepAlive(callback);
        if (obscured != null) throw new InvalidOperationException(obscured);
        if (!reachedBackdrop) throw new InvalidOperationException("The backdrop was not found in the visible window z-order.");
    }
    static void RequireBackdropAt(Rect area, IntPtr backdrop, Rect? except, IntPtr allowedTarget) {
        RequireNoObscuringWindows(area, backdrop, allowedTarget);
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
                        value.meanBaselineColorError += ChannelDifference(original, Color.FromArgb(evidence.backgroundRed, evidence.backgroundGreen, evidence.backgroundBlue));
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
    static bool SameRect(Rect first, Rect second) {
        return first.left == second.left && first.top == second.top && first.right == second.right && first.bottom == second.bottom;
    }
    static Color ScreenPixel(Bitmap bitmap, Evidence evidence, int screenX, int screenY) {
        return bitmap.GetPixel(screenX - evidence.captureRoi.left, screenY - evidence.captureRoi.top);
    }
    static double Response(Color white, Color black) {
        return ((white.R - black.R) + (white.G - black.G) + (white.B - black.B)) / (3.0 * 255.0);
    }
    static int[] Rgb(Color color) { return new int[] { color.R, color.G, color.B }; }
    static void WritePixel(StreamWriter writer, string region, int offsetX, int offsetY, int screenX, int screenY, Color white, Color black) {
        writer.WriteLine(String.Join(",", new string[] {
            region, offsetX.ToString(CultureInfo.InvariantCulture), offsetY.ToString(CultureInfo.InvariantCulture),
            screenX.ToString(CultureInfo.InvariantCulture), screenY.ToString(CultureInfo.InvariantCulture),
            white.R.ToString(), white.G.ToString(), white.B.ToString(), black.R.ToString(), black.G.ToString(), black.B.ToString(),
            Response(white, black).ToString("F6", CultureInfo.InvariantCulture)
        }));
    }
    static Rectangle CornerRect(Rect edge, string name, int outside, int inside) {
        return new Rectangle(name.EndsWith("left") ? edge.left - outside : edge.right - inside,
            name.StartsWith("top") ? edge.top - outside : edge.bottom - inside, outside + inside, outside + inside);
    }
    static void DrawCrop(Graphics graphics, Bitmap bitmap, Evidence evidence, Rectangle screen, Rectangle destination) {
        graphics.InterpolationMode = InterpolationMode.NearestNeighbor;
        graphics.PixelOffsetMode = PixelOffsetMode.Half;
        graphics.DrawImage(bitmap, destination,
            new Rectangle(screen.Left - evidence.captureRoi.left, screen.Top - evidence.captureRoi.top, screen.Width, screen.Height), GraphicsUnit.Pixel);
    }
    static void SaveCornerComparison(Contrast contrast, Evidence evidence, Bitmap white, Bitmap black, string output, int outside, int inside) {
        string[] corners = new string[] { "top-left", "top-right", "bottom-left", "bottom-right" };
        const int zoom = 4, gutter = 12, label = 24;
        int tile = (outside + inside) * zoom, row = tile + label + gutter;
        using (var image = new Bitmap(tile * 2 + gutter * 3, row * 4 + label + gutter, PixelFormat.Format24bppRgb)) {
            using (var graphics = Graphics.FromImage(image)) using (var font = new Font("Segoe UI", 10)) {
                graphics.Clear(Color.FromArgb(218, 222, 228));
                graphics.DrawString("white backdrop; 4x nearest", font, Brushes.Black, gutter, 2);
                graphics.DrawString("black backdrop; 4x nearest", font, Brushes.Black, tile + gutter * 2, 2);
                for (int index = 0; index < corners.Length; index++) {
                    int top = label + index * row + gutter;
                    Rectangle crop = CornerRect(evidence.measuredEdge, corners[index], outside, inside);
                    graphics.DrawString(corners[index], font, Brushes.Black, gutter, top);
                    graphics.DrawString(corners[index], font, Brushes.Black, tile + gutter * 2, top);
                    DrawCrop(graphics, white, evidence, crop, new Rectangle(gutter, top + label, tile, tile));
                    DrawCrop(graphics, black, evidence, crop, new Rectangle(tile + gutter * 2, top + label, tile, tile));
                }
            }
            contrast.cornerComparisonImage = Path.Combine(output, "corners-white-black-4x.png");
            image.Save(contrast.cornerComparisonImage, ImageFormat.Png);
        }
    }
    static void SaveTopComparison(Contrast contrast, Evidence evidence, Bitmap white, Bitmap black, string output, int outside, int inside) {
        const int label = 24, gutter = 10;
        Rectangle crop = new Rectangle(evidence.measuredEdge.left - outside, evidence.measuredEdge.top - outside,
            evidence.measuredEdge.width + outside * 2, outside + inside);
        using (var image = new Bitmap(crop.Width + gutter * 2, (crop.Height + label + gutter) * 2 + gutter, PixelFormat.Format24bppRgb)) {
            using (var graphics = Graphics.FromImage(image)) using (var font = new Font("Segoe UI", 10)) {
                graphics.Clear(Color.FromArgb(218, 222, 228));
                graphics.DrawString("white backdrop; top strip at native pixel size", font, Brushes.Black, gutter, gutter);
                DrawCrop(graphics, white, evidence, crop, new Rectangle(gutter, gutter + label, crop.Width, crop.Height));
                int top = gutter * 2 + label + crop.Height;
                graphics.DrawString("black backdrop; top strip at native pixel size", font, Brushes.Black, gutter, top);
                DrawCrop(graphics, black, evidence, crop, new Rectangle(gutter, top + label, crop.Width, crop.Height));
            }
            contrast.topEdgeComparisonImage = Path.Combine(output, "top-edge-white-black.png");
            image.Save(contrast.topEdgeComparisonImage, ImageFormat.Png);
        }
    }
    static void SaveResponseImage(Contrast contrast, Bitmap white, Bitmap black, string output) {
        using (var image = new Bitmap(white.Width, white.Height, PixelFormat.Format24bppRgb)) {
            for (int y = 0; y < image.Height; y++) for (int x = 0; x < image.Width; x++) {
                int value = (int)Math.Round(Response(white.GetPixel(x, y), black.GetPixel(x, y)) * 255);
                value = Math.Max(0, Math.Min(255, value));
                image.SetPixel(x, y, Color.FromArgb(value, value, value));
            }
            contrast.backgroundResponseImage = Path.Combine(output, "observed-background-response.png");
            image.Save(contrast.backgroundResponseImage, ImageFormat.Png);
        }
    }
    static void WriteComparisonPixels(Contrast contrast, Evidence evidence, Bitmap white, Bitmap black, string output, int outside, int inside) {
        string[] corners = new string[] { "top-left", "top-right", "bottom-left", "bottom-right" };
        contrast.pixelCsv = Path.Combine(output, "corner-and-top-pixels.csv");
        using (var writer = new StreamWriter(contrast.pixelCsv, false, new UTF8Encoding(false))) {
            writer.WriteLine("region,offset_x,offset_y,screen_x,screen_y,white_r,white_g,white_b,black_r,black_g,black_b,normalized_background_response");
            foreach (string corner in corners) {
                for (int dy = -outside; dy < inside; dy++) for (int dx = -outside; dx < inside; dx++) {
                    int x = corner.EndsWith("left") ? evidence.measuredEdge.left + dx : evidence.measuredEdge.right - 1 - dx;
                    int y = corner.StartsWith("top") ? evidence.measuredEdge.top + dy : evidence.measuredEdge.bottom - 1 - dy;
                    Color first = ScreenPixel(white, evidence, x, y), last = ScreenPixel(black, evidence, x, y);
                    WritePixel(writer, corner, dx, dy, x, y, first, last);
                    if (dx == dy && dx >= -2 && dx <= 20) contrast.cornerProbes.Add(new PixelProbe {
                        region = corner, x = x, y = y, offsetX = dx, offsetY = dy,
                        whiteRgb = Rgb(first), blackRgb = Rgb(last), normalizedBackgroundResponse = Response(first, last)
                    });
                }
            }
            int inset = Math.Max(20, evidence.measuredEdge.width / 5);
            for (int dy = -outside; dy < inside; dy++) {
                var profile = new TopEdgeProfile { offsetY = dy };
                for (int dx = inset; dx < evidence.measuredEdge.width - inset; dx++) {
                    int x = evidence.measuredEdge.left + dx, y = evidence.measuredEdge.top + dy;
                    Color first = ScreenPixel(white, evidence, x, y), last = ScreenPixel(black, evidence, x, y);
                    profile.samples++;
                    profile.whiteRed += first.R; profile.whiteGreen += first.G; profile.whiteBlue += first.B;
                    profile.blackRed += last.R; profile.blackGreen += last.G; profile.blackBlue += last.B;
                    profile.normalizedBackgroundResponse += Response(first, last);
                    if (dy >= -4 && dy <= 6) WritePixel(writer, "top-center", dx, dy, x, y, first, last);
                }
                if (profile.samples > 0) {
                    profile.whiteRed /= profile.samples; profile.whiteGreen /= profile.samples; profile.whiteBlue /= profile.samples;
                    profile.blackRed /= profile.samples; profile.blackGreen /= profile.samples; profile.blackBlue /= profile.samples;
                    profile.normalizedBackgroundResponse /= profile.samples;
                    contrast.topEdgeRows.Add(profile);
                }
            }
        }
    }
    public static Contrast Run(int selectedProcessId, string expectedExecutable, long selectedHandle, string output, int padding) {
        var value = new Contrast { capturedAt = DateTime.UtcNow.ToString("o") };
        value.notes.Add("White and black captures use the same explicit owned PID, executable and HWND. PID 41024 is always rejected.");
        value.notes.Add("No physical input or foreground activation is sent; a foreground target is refused. Only the selected window ROI is captured.");
        value.notes.Add("The two captures temporarily hide/show only the owned target against a nonactivating backdrop and restore its original position and visibility.");
        value.notes.Add("Normalized background response is (white RGB minus black RGB) / 255 averaged across channels. It is an observed display value, not a recovered alpha or a pass threshold.");
        value.notes.Add("Transparent corner pixels should respond to the changed backdrop; a fixed opaque light border responds differently. Review images, pixel CSV and repeat-frame noise together.");
        value.notes.Add("White/black captures are sequential; animated content, focus changes, cursor overlays, compositor effects or HDR may affect pixels. Native geometry and a configuration flag alone do not prove appearance.");
        try {
            string whiteOutput = Path.Combine(output, "white"), blackOutput = Path.Combine(output, "black");
            Directory.CreateDirectory(whiteOutput);
            Directory.CreateDirectory(blackOutput);
            Evidence white = RunSingle(selectedProcessId, expectedExecutable, selectedHandle, whiteOutput, padding, "white", Color.White);
            value.captures.Add(white);
            if (!white.captureSucceeded || !white.targetVisibilityRestored || !white.targetPositionRestored || !white.backdropRemoved || !white.foregroundUnchanged)
                throw new InvalidOperationException("White capture or cleanup did not complete: " + white.error);
            Evidence black = RunSingle(selectedProcessId, expectedExecutable, selectedHandle, blackOutput, padding, "black", Color.Black);
            value.captures.Add(black);
            if (!black.captureSucceeded || !black.targetVisibilityRestored || !black.targetPositionRestored || !black.backdropRemoved || !black.foregroundUnchanged)
                throw new InvalidOperationException("Black capture or cleanup did not complete: " + black.error);
            if (!SameRect(white.outer, black.outer) || !SameRect(white.measuredEdge, black.measuredEdge) || !SameRect(white.captureRoi, black.captureRoi))
                throw new InvalidOperationException("White and black frame geometry differed; comparisons would be misleading.");
            using (var first = new Bitmap(white.afterImage)) using (var last = new Bitmap(black.afterImage)) {
                int outside = Math.Min(24, padding / 2), inside = 32;
                SaveCornerComparison(value, white, first, last, output, outside, inside);
                SaveTopComparison(value, white, first, last, output, outside, inside);
                SaveResponseImage(value, first, last, output);
                WriteComparisonPixels(value, white, first, last, output, outside, inside);
            }
            value.captureSucceeded = true;
            value.status = "white/black captures and pixel comparisons recorded; appearance acceptance requires review";
        } catch (Exception error) { value.error = error.ToString(); }
        value.targetVisibilityRestored = value.captures.Count > 0 && value.captures.TrueForAll(item => item.targetVisibilityRestored);
        value.targetPositionRestored = value.captures.Count > 0 && value.captures.TrueForAll(item => item.targetPositionRestored);
        value.backdropRemoved = value.captures.Count > 0 && value.captures.TrueForAll(item => item.backdropRemoved);
        value.foregroundUnchanged = value.captures.Count > 0 && value.captures.TrueForAll(item => item.foregroundUnchanged);
        return value;
    }
    static Evidence RunSingle(int selectedProcessId, string expectedExecutable, long selectedHandle, string output, int padding, string backgroundName, Color background) {
        var value = new Evidence {
            processId = selectedProcessId, executable = Path.GetFullPath(expectedExecutable),
            windowHandle = HandleText(new IntPtr(selectedHandle)), padding = padding,
            capturedAt = DateTime.UtcNow.ToString("o"), backgroundName = backgroundName,
            backgroundRed = background.R, backgroundGreen = background.G, backgroundBlue = background.B
        };
        value.notes.Add("Only the target-window ROI is copied from the display. No mouse, keyboard or foreground-activation APIs are used.");
        value.notes.Add("The native outer/client/DWM rectangles and CDP screenshots cannot by themselves prove compositor shadow pixels.");
        value.notes.Add("Bands exclude corners and report signed luminance darkening plus capture repeatability; no numeric threshold is treated as an acceptance pass.");
        value.notes.Add("Difference image amplifies darkening in green and lightening in red by six times; the window body is included for alignment only.");
        IntPtr target = new IntPtr(selectedHandle);
        Backdrop backdrop = null;
        Bitmap before = null, beforeRepeat = null, after = null, afterRepeat = null;
        bool validated = false;
        try {
            value.helperPerMonitorDpiAware = AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), new IntPtr(-4))
                || SetProcessDpiAwarenessContext(new IntPtr(-4));
            value.helperDpiAwarenessError = value.helperPerMonitorDpiAware ? 0 : Marshal.GetLastWin32Error();
            if (!value.helperPerMonitorDpiAware) throw new InvalidOperationException("Physical-pixel capture requires per-monitor DPI awareness v2.");
            Validate((uint)selectedProcessId, value.executable, target);
            validated = true;
            value.originalVisible = IsWindowVisible(target);
            value.originalOuter = ReadOuter(target);
            value.foregroundBefore = HandleText(GetForegroundWindow());
            if (GetAncestor(GetForegroundWindow(), 2) == target)
                throw new InvalidOperationException("The test window is foreground; capture requires an inactive owned window and never changes foreground focus.");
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
            backdrop = new Backdrop(boardBounds, background);
            backdrop.Show();
            Rect board = new Rect { left = boardBounds.Left, top = boardBounds.Top, right = boardBounds.Right, bottom = boardBounds.Bottom };
            SetPosition(backdrop.Handle, target, board, NoActivate | Show);
            Validate((uint)selectedProcessId, value.executable, target);
            ShowWindow(target, 0);
            Settle();
            RequireBackdropAt(value.captureRoi, backdrop.Handle, null, target);
            before = Capture(value.captureRoi);
            Settle();
            RequireBackdropAt(value.captureRoi, backdrop.Handle, null, target);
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
            RequireBackdropAt(value.captureRoi, backdrop.Handle, value.outer, target);
            var center = new Point { x = (value.clientScreen.left + value.clientScreen.right) / 2,
                y = (value.clientScreen.top + value.clientScreen.bottom) / 2 };
            if (GetAncestor(WindowFromPoint(center), 2) != target)
                throw new InvalidOperationException("The selected window body is obscured; refusing a misleading capture.");
            after = Capture(value.captureRoi);
            Settle();
            RequireBackdropAt(value.captureRoi, backdrop.Handle, value.outer, target);
            afterRepeat = Capture(value.captureRoi);
            value.beforeImage = Path.Combine(output, "before-backdrop.png");
            value.afterImage = Path.Combine(output, "after-owned-window.png");
            value.differenceImage = Path.Combine(output, "difference-amplified.png");
            before.Save(value.beforeImage, ImageFormat.Png);
            after.Save(value.afterImage, ImageFormat.Png);
            using (var difference = Difference(before, after)) difference.Save(value.differenceImage, ImageFormat.Png);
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
            value.foregroundUnchanged = value.foregroundBefore == value.foregroundAfter;
        }
        return value;
    }
}
'@

if ($CompileOnly) {
    Write-Output 'Window contrast evidence helper compiled; no native calls or desktop capture were executed.'
    return
}

$workspaceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$resolvedOutput = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$resolvedOutput = [IO.Path]::GetFullPath($resolvedOutput)
$allowedRoots = @('test-artifacts', '.test-data') | ForEach-Object {
    [IO.Path]::GetFullPath((Join-Path $workspaceRoot $_)) + [IO.Path]::DirectorySeparatorChar
}
if (-not @($allowedRoots | Where-Object { $resolvedOutput.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count) {
    throw 'Contrast evidence output must be a new directory below workspace test-artifacts or .test-data.'
}
if (Test-Path -LiteralPath $resolvedOutput) { throw 'Contrast evidence output directory already exists; refusing to overwrite.' }
$resolvedExecutable = [IO.Path]::GetFullPath($ExpectedExecutable)
if (-not (Test-Path -LiteralPath $resolvedExecutable -PathType Leaf)) { throw 'Expected executable does not exist.' }
if ($TargetProcessId -eq 41024) { throw 'The protected user process may not be used as a contrast fixture.' }
$allowedExecutableRoots = @('src-tauri/target/debug', 'test-build', '.test-data') | ForEach-Object {
    [IO.Path]::GetFullPath((Join-Path $workspaceRoot $_)) + [IO.Path]::DirectorySeparatorChar
}
if ([IO.Path]::GetFileName($resolvedExecutable) -ine 'qtools.exe' -or
    -not @($allowedExecutableRoots | Where-Object { $resolvedExecutable.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count) {
    throw 'Only an explicitly selected workspace debug or portable test executable may be captured.'
}
if ($TargetWindowHandle.StartsWith('0x', [StringComparison]::OrdinalIgnoreCase)) {
    $handleValue = [Convert]::ToInt64($TargetWindowHandle.Substring(2), 16)
} else {
    $handleValue = [Convert]::ToInt64($TargetWindowHandle, 10)
}
if ($handleValue -le 0) { throw 'An explicit, nonzero target HWND is required.' }
New-Item -ItemType Directory -Path $resolvedOutput | Out-Null
$evidence = [QtoolsFrameContrastEvidence]::Run($TargetProcessId, $resolvedExecutable, $handleValue, $resolvedOutput, $Padding)
$json = $evidence | ConvertTo-Json -Depth 12
[IO.File]::WriteAllText((Join-Path $resolvedOutput 'result.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Output $json
if (-not $evidence.captureSucceeded -or -not $evidence.targetVisibilityRestored -or -not $evidence.targetPositionRestored -or -not $evidence.backdropRemoved -or -not $evidence.foregroundUnchanged) {
    exit 1
}
