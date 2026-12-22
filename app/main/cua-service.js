import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const WORKER_IDLE_TIMEOUT_MS = 90_000;
const ACTION_TIMEOUT_MS = 25_000;

const CUA_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$csharp = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;

public static class ApplePiCuaNative {
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint MOUSEEVENTF_HWHEEL = 0x01000;
    const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    const int SW_SHOWNORMAL = 1;
    const int SW_SHOW = 5;
    const int SW_RESTORE = 9;
    const uint GW_OWNER = 4;

    static bool _dpiInit = false;

    public static void InitDpi() {
        if (_dpiInit) return;
        _dpiInit = true;
        try {
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) {
                SetProcessDPIAware();
            }
        } catch {
            try { SetProcessDPIAware(); } catch {}
        }
    }

    public static Dictionary<string, object> CaptureScreen(int displayIndex, int maxWidth, int quality) {
        InitDpi();
        var screens = Screen.AllScreens;
        if (screens == null || screens.Length == 0) throw new Exception("未检测到可用显示器");
        int idx = displayIndex;
        if (idx < 0 || idx >= screens.Length) {
            idx = Array.FindIndex(screens, s => s.Primary);
            if (idx < 0) idx = 0;
        }
        var screen = screens[idx];
        var bounds = screen.Bounds;

        int targetW = bounds.Width;
        int targetH = bounds.Height;
        if (maxWidth > 0 && bounds.Width > maxWidth) {
            double ratio = (double)maxWidth / (double)bounds.Width;
            targetW = Math.Max(1, maxWidth);
            targetH = Math.Max(1, (int)Math.Round(bounds.Height * ratio));
        }

        string base64;
        using (var rawBmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(rawBmp)) {
                g.CopyFromScreen(bounds.X, bounds.Y, 0, 0, new System.Drawing.Size(bounds.Width, bounds.Height), CopyPixelOperation.SourceCopy);
            }
            Bitmap outputBmp = rawBmp;
            bool ownsOutput = false;
            if (targetW != bounds.Width || targetH != bounds.Height) {
                outputBmp = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb);
                ownsOutput = true;
                using (var g2 = Graphics.FromImage(outputBmp)) {
                    g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g2.CompositingQuality = CompositingQuality.HighQuality;
                    g2.SmoothingMode = SmoothingMode.HighQuality;
                    g2.DrawImage(rawBmp, 0, 0, targetW, targetH);
                }
            }
            try {
                using (var ms = new MemoryStream()) {
                    var jpegCodec = ImageCodecInfo.GetImageEncoders().FirstOrDefault(c => c.MimeType == "image/jpeg");
                    if (jpegCodec != null) {
                        var encParams = new EncoderParameters(1);
                        long q = Math.Max(35, Math.Min(95, quality));
                        encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
                        outputBmp.Save(ms, jpegCodec, encParams);
                    } else {
                        outputBmp.Save(ms, ImageFormat.Jpeg);
                    }
                    base64 = Convert.ToBase64String(ms.ToArray());
                }
            } finally {
                if (ownsOutput) outputBmp.Dispose();
            }
        }

        POINT pt;
        GetCursorPos(out pt);
        var fgHwnd = GetForegroundWindow();
        string fgTitle = ReadWindowTitle(fgHwnd);
        string fgProc = ReadProcessName(fgHwnd);

        var displayList = new List<Dictionary<string, object>>();
        for (int i = 0; i < screens.Length; i++) {
            var b = screens[i].Bounds;
            displayList.Add(new Dictionary<string, object> {
                { "index", i },
                { "primary", screens[i].Primary },
                { "x", b.X },
                { "y", b.Y },
                { "width", b.Width },
                { "height", b.Height }
            });
        }

        int cursorImgX = (int)Math.Round(((double)(pt.X - bounds.X) / Math.Max(1, bounds.Width)) * targetW);
        int cursorImgY = (int)Math.Round(((double)(pt.Y - bounds.Y) / Math.Max(1, bounds.Height)) * targetH);

        return new Dictionary<string, object> {
            { "displayIndex", idx },
            { "displayCount", screens.Length },
            { "displays", displayList },
            { "screenX", bounds.X },
            { "screenY", bounds.Y },
            { "screenWidth", bounds.Width },
            { "screenHeight", bounds.Height },
            { "imageWidth", targetW },
            { "imageHeight", targetH },
            { "cursorScreenX", pt.X },
            { "cursorScreenY", pt.Y },
            { "cursorX", cursorImgX },
            { "cursorY", cursorImgY },
            { "activeWindowTitle", fgTitle },
            { "activeProcess", fgProc },
            { "mimeType", "image/jpeg" },
            { "base64", base64 }
        };
    }

    static void SmoothMove(int targetX, int targetY, int steps) {
        POINT cur;
        GetCursorPos(out cur);
        if (steps <= 1 || (Math.Abs(cur.X - targetX) < 8 && Math.Abs(cur.Y - targetY) < 8)) {
            SetCursorPos(targetX, targetY);
            return;
        }
        for (int i = 1; i <= steps; i++) {
            double t = (double)i / (double)steps;
            double ease = 1.0 - Math.Pow(1.0 - t, 2.0);
            int nx = (int)Math.Round(cur.X + (targetX - cur.X) * ease);
            int ny = (int)Math.Round(cur.Y + (targetY - cur.Y) * ease);
            SetCursorPos(nx, ny);
            Thread.Sleep(6);
        }
        SetCursorPos(targetX, targetY);
    }

    static void SendMouseFlags(uint flags, uint mouseData) {
        var inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].U.mi.dwFlags = flags;
        inp[0].U.mi.mouseData = mouseData;
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void Move(int x, int y) {
        InitDpi();
        SmoothMove(x, y, 2);
    }

    public static Dictionary<string, object> Click(int x, int y, string button, int clicks) {
        InitDpi();
        SmoothMove(x, y, 2);
        Thread.Sleep(10);
        uint downFlag = MOUSEEVENTF_LEFTDOWN;
        uint upFlag = MOUSEEVENTF_LEFTUP;
        string b = (button ?? "left").ToLowerInvariant();
        if (b == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
        else if (b == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }
        int count = Math.Max(1, Math.Min(3, clicks));
        for (int i = 0; i < count; i++) {
            SendMouseFlags(downFlag, 0);
            Thread.Sleep(10);
            SendMouseFlags(upFlag, 0);
            if (i + 1 < count) Thread.Sleep(40);
        }
        Thread.Sleep(35);
        var fg = GetForegroundWindow();
        return new Dictionary<string, object> {
            { "ok", true },
            { "x", x },
            { "y", y },
            { "button", b },
            { "clicks", count },
            { "activeWindowTitle", ReadWindowTitle(fg) },
            { "activeProcess", ReadProcessName(fg) }
        };
    }

    public static void Drag(int fromX, int fromY, int toX, int toY, string button) {
        InitDpi();
        SmoothMove(fromX, fromY, 4);
        Thread.Sleep(30);
        uint downFlag = MOUSEEVENTF_LEFTDOWN;
        uint upFlag = MOUSEEVENTF_LEFTUP;
        string b = (button ?? "left").ToLowerInvariant();
        if (b == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
        else if (b == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }
        SendMouseFlags(downFlag, 0);
        Thread.Sleep(35);
        SmoothMove(toX, toY, 10);
        Thread.Sleep(35);
        SendMouseFlags(upFlag, 0);
    }

    public static void Scroll(bool hasCoords, int x, int y, int deltaY, int deltaX) {
        InitDpi();
        if (hasCoords) {
            SmoothMove(x, y, 3);
            Thread.Sleep(20);
        }
        if (deltaY != 0) SendMouseFlags(MOUSEEVENTF_WHEEL, unchecked((uint)deltaY));
        if (deltaX != 0) SendMouseFlags(MOUSEEVENTF_HWHEEL, unchecked((uint)deltaX));
    }

    static void SendVk(ushort vk, bool keyUp) {
        var inp = new INPUT[1];
        inp[0].type = INPUT_KEYBOARD;
        inp[0].U.ki.wVk = vk;
        uint flags = keyUp ? KEYEVENTF_KEYUP : 0;
        if (vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 || vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C) {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        inp[0].U.ki.dwFlags = flags;
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }

    static bool IsApplePiSelfWindow(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        string title = ReadWindowTitle(hWnd);
        string proc = ReadProcessName(hWnd);
        if (string.Equals(proc, "苹果Pi", StringComparison.OrdinalIgnoreCase)) return true;
        if (string.Equals(title.Trim(), "苹果Pi", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    public static Dictionary<string, object> TypeText(string text, bool pressEnter, bool allowSelfWindow) {
        InitDpi();
        var fg = GetForegroundWindow();
        string fgTitle = ReadWindowTitle(fg);
        string fgProc = ReadProcessName(fg);
        if (!allowSelfWindow && IsApplePiSelfWindow(fg)) {
            throw new Exception("当前前台焦点仍在「苹果Pi」自身窗口内，已阻止向苹果Pi聊天输入框误输入文本。请先调用 cua_focus_window 切换到目标软件，或先点击目标软件的输入区域后再输入。");
        }
        if (!string.IsNullOrEmpty(text)) {
            int perCharDelay = text.Length > 10 ? 1 : 2;
            foreach (char ch in text) {
                if (ch == '\r') continue;
                if (ch == '\n') {
                    SendVk(0x0D, false);
                    Thread.Sleep(6);
                    SendVk(0x0D, true);
                    Thread.Sleep(8);
                    continue;
                }
                var inp = new INPUT[2];
                inp[0].type = INPUT_KEYBOARD;
                inp[0].U.ki.wScan = (ushort)ch;
                inp[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
                inp[1].type = INPUT_KEYBOARD;
                inp[1].U.ki.wScan = (ushort)ch;
                inp[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
                if (perCharDelay > 0) Thread.Sleep(perCharDelay);
            }
        }
        if (pressEnter) {
            Thread.Sleep(12);
            SendVk(0x0D, false);
            Thread.Sleep(10);
            SendVk(0x0D, true);
        }
        var fgAfter = GetForegroundWindow();
        return new Dictionary<string, object> {
            { "ok", true },
            { "length", (text ?? "").Length },
            { "pressEnter", pressEnter },
            { "activeWindowTitle", ReadWindowTitle(fgAfter) },
            { "activeProcess", ReadProcessName(fgAfter) }
        };
    }

    static ushort ResolveVk(string rawKey) {
        string k = (rawKey ?? "").Trim().ToLowerInvariant();
        switch (k) {
            case "ctrl": case "control": case "lctrl": return 0x11;
            case "alt": case "menu": case "option": return 0x12;
            case "shift": return 0x10;
            case "win": case "meta": case "cmd": case "super": case "lwin": return 0x5B;
            case "enter": case "return": return 0x0D;
            case "esc": case "escape": return 0x1B;
            case "tab": return 0x09;
            case "space": case "spacebar": return 0x20;
            case "backspace": case "bs": return 0x08;
            case "delete": case "del": return 0x2E;
            case "insert": case "ins": return 0x2D;
            case "up": case "arrowup": return 0x26;
            case "down": case "arrowdown": return 0x28;
            case "left": case "arrowleft": return 0x25;
            case "right": case "arrowright": return 0x27;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup": case "pgup": return 0x21;
            case "pagedown": case "pgdn": return 0x22;
            case "capslock": return 0x14;
            case "printscreen": case "prtsc": return 0x2C;
            case "-": case "minus": return 0xBD;
            case "=": case "equal": case "plus": return 0xBB;
            case "[": return 0xDB;
            case "]": return 0xDD;
            case ";": return 0xBA;
            case "'": return 0xDE;
            case ",": return 0xBC;
            case ".": return 0xBE;
            case "/": return 0xBF;
            case "\\": return 0xDC;
            case "\u0060": case "backtick": case "grave": return 0xC0;
        }
        if (k.Length == 1) {
            char c = char.ToUpperInvariant(k[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
        }
        if (k.StartsWith("f") && k.Length >= 2) {
            int fnum;
            if (int.TryParse(k.Substring(1), out fnum) && fnum >= 1 && fnum <= 24) {
                return (ushort)(0x6F + fnum);
            }
        }
        throw new Exception("不支持的按键名: " + rawKey);
    }

    public static Dictionary<string, object> Hotkey(string[] keys) {
        InitDpi();
        if (keys == null || keys.Length == 0) throw new Exception("按键列表不能为空");
        var vks = new List<ushort>();
        foreach (var k in keys) vks.Add(ResolveVk(k));
        for (int i = 0; i < vks.Count; i++) {
            SendVk(vks[i], false);
            Thread.Sleep(18);
        }
        Thread.Sleep(25);
        for (int i = vks.Count - 1; i >= 0; i--) {
            SendVk(vks[i], true);
            Thread.Sleep(15);
        }
        bool isSystemSwitch = vks.Contains((ushort)0x5B) || (vks.Contains((ushort)0x12) && vks.Contains((ushort)0x09));
        Thread.Sleep(isSystemSwitch ? 380 : 60);
        var fg = GetForegroundWindow();
        return new Dictionary<string, object> {
            { "ok", true },
            { "keys", keys },
            { "activeWindowTitle", ReadWindowTitle(fg) },
            { "activeProcess", ReadProcessName(fg) }
        };
    }

    static string ReadWindowTitle(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        int len = GetWindowTextLength(hWnd);
        if (len <= 0) return "";
        var sb = new StringBuilder(len + 1);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    static string ReadClassName(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        var sb = new StringBuilder(128);
        GetClassName(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    static string ReadProcessName(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid == 0) return "";
        try { return Process.GetProcessById((int)pid).ProcessName; } catch { return ""; }
    }

    static bool IsNoiseWindow(string title, string className, string procName) {
        if (string.IsNullOrWhiteSpace(title)) return true;
        string t = title.Trim();
        string tl = t.ToLowerInvariant();
        string cl = (className ?? "").ToLowerInvariant();
        if (t == "Default IME" || t == "MSCTFIME UI" || t == "Program Manager" || t == "Windows Input Experience" || t == "Settings") return true;
        if (tl.Contains("messagewindow") || tl.Contains("msgwindow") || tl.Contains("trayicon") || cl.Contains("messagewindow") || cl.Contains("trayicon")) return true;
        if (t.StartsWith("GDI+ Window") || t.StartsWith("BroadcastEventWindow") || t.StartsWith("DWM Notification") || t.StartsWith("OleMainThreadWnd") || t.StartsWith("DDE Server") || t.StartsWith("MCI command") || t.StartsWith("MS_Webcheck") || t.StartsWith("Nv") || t.Contains("HiddenWindow") || t.Contains("HelperWindow") || t.Contains("DummyWindow")) return true;
        if (className == "IME" || className == "MSCTFIME UI" || className == "Progman" || className == "WorkerW" || className == "Shell_TrayWnd" || className == "tooltips_class32") return true;
        string p = (procName ?? "").ToLowerInvariant();
        if (p == "textinputhost" || p == "searchhost" || p == "startmenuexperiencehost" || p == "shellexperiencehost" || p == "runtimebroker" || p == "svchost" || p == "dwm" || p == "ctfmon" || p == "conhost" || p == "sihost" || p == "taskhostw" || p == "dllhost" || p == "systemsettings" || p == "securityhealthsystray" || p == "widgets") return true;
        if (p == "applicationframehost" && t.Length <= 1) return true;
        return false;
    }

    public static List<Dictionary<string, object>> ListWindows(bool includeHidden) {
        InitDpi();
        var visibleList = new List<Dictionary<string, object>>();
        var hiddenByProc = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        var visibleProcs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var fg = GetForegroundWindow();
        EnumWindows((hWnd, lParam) => {
            bool visible = IsWindowVisible(hWnd);
            bool iconic = IsIconic(hWnd);
            if (!visible && !includeHidden) return true;
            if (!visible && GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;
            string title = ReadWindowTitle(hWnd);
            if (string.IsNullOrWhiteSpace(title)) return true;
            string className = ReadClassName(hWnd);
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string proc = "";
            try { proc = Process.GetProcessById((int)pid).ProcessName; } catch {}
            if (IsNoiseWindow(title, className, proc)) return true;
            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) rect = new RECT();
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            // IMPORTANT: Do NOT drop minimized (IsIconic) windows — Windows gives them height=39 at (-32000,-32000)!
            if (visible && !iconic && (w < 40 || h < 40)) return true;
            var entry = new Dictionary<string, object> {
                { "hwnd", hWnd.ToInt64().ToString() },
                { "title", title },
                { "processName", proc },
                { "className", className },
                { "pid", (int)pid },
                { "x", rect.Left },
                { "y", rect.Top },
                { "width", w },
                { "height", h },
                { "isVisible", visible },
                { "isTrayHidden", !visible },
                { "isMinimized", iconic },
                { "isForeground", hWnd == fg }
            };
            if (visible) {
                visibleList.Add(entry);
                if (!string.IsNullOrEmpty(proc)) visibleProcs.Add(proc);
            } else if (!string.IsNullOrEmpty(proc)) {
                if (!hiddenByProc.ContainsKey(proc)) {
                    hiddenByProc[proc] = entry;
                } else {
                    var prev = hiddenByProc[proc];
                    int prevArea = Math.Max(0, (int)prev["width"]) * Math.Max(0, (int)prev["height"]);
                    int curArea = Math.Max(0, w) * Math.Max(0, h);
                    if (curArea > prevArea) hiddenByProc[proc] = entry;
                }
            }
            return true;
        }, IntPtr.Zero);

        var list = new List<Dictionary<string, object>>(visibleList);
        foreach (var kv in hiddenByProc) {
            if (visibleProcs.Contains(kv.Key)) continue;
            list.Add(kv.Value);
        }
        return list;
    }

    static List<string> ExpandQueryAliases(string raw) {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrWhiteSpace(raw)) return new List<string>();
        string q = raw.Trim();
        set.Add(q);
        if (q.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) {
            set.Add(q.Substring(0, q.Length - 4));
        }
        string lower = q.ToLowerInvariant();
        if (lower.Contains("微信") || lower.Contains("weixin") || lower.Contains("wechat")) {
            set.Add("微信"); set.Add("weixin"); set.Add("wechat");
        } else if (lower == "qq" || lower.Contains("腾讯qq")) {
            set.Add("qq");
        } else if (lower.Contains("钉钉") || lower.Contains("dingtalk")) {
            set.Add("钉钉"); set.Add("dingtalk");
        } else if (lower.Contains("飞书") || lower.Contains("feishu") || lower.Contains("lark")) {
            set.Add("飞书"); set.Add("feishu"); set.Add("lark");
        } else if (lower.Contains("chrome") || lower.Contains("谷歌浏览器")) {
            set.Add("chrome"); set.Add("google chrome");
        } else if (lower.Contains("edge")) {
            set.Add("msedge"); set.Add("edge");
        } else if (lower.Contains("记事本") || lower.Contains("notepad")) {
            set.Add("notepad"); set.Add("记事本");
        } else if (lower.Contains("资源管理器") || lower.Contains("explorer")) {
            set.Add("explorer"); set.Add("文件资源管理器");
        } else if (lower.Contains("vscode") || lower.Contains("vs code") || lower == "code") {
            set.Add("code"); set.Add("visual studio code");
        }
        return set.ToList();
    }

    static bool MatchesAny(string value, List<string> queries) {
        if (string.IsNullOrEmpty(value) || queries == null || queries.Count == 0) return false;
        string v = value.ToLowerInvariant();
        foreach (var q in queries) {
            if (!string.IsNullOrEmpty(q) && v.Contains(q.ToLowerInvariant())) return true;
        }
        return false;
    }

    static void BringWindowFrontForce(IntPtr target) {
        if (!IsWindowVisible(target)) ShowWindow(target, SW_SHOWNORMAL);
        if (IsIconic(target)) ShowWindow(target, SW_RESTORE);
        else ShowWindow(target, SW_SHOW);
        var fg = GetForegroundWindow();
        uint dummy;
        uint fgThread = GetWindowThreadProcessId(fg, out dummy);
        uint curThread = GetCurrentThreadId();
        bool attached = false;
        try {
            if (fgThread != 0 && fgThread != curThread) {
                attached = AttachThreadInput(curThread, fgThread, true);
            }
            // Brief Alt press bypasses Windows SetForegroundWindow lock cleanly
            SendVk(0x12, false);
            SendVk(0x12, true);
            BringWindowToTop(target);
            SetForegroundWindow(target);
        } finally {
            if (attached) AttachThreadInput(curThread, fgThread, false);
        }
    }

    static bool TryWakeViaTaskbarTrayIcon(List<string> aliases) {
        if (aliases == null || aliases.Count == 0) return false;
        try {
            var root = AutomationElement.RootElement;
            if (root == null) return false;
            var taskbar = root.FindFirst(TreeScope.Children, new PropertyCondition(AutomationElement.ClassNameProperty, "Shell_TrayWnd"));
            if (taskbar == null) return false;
            var buttons = taskbar.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
            foreach (AutomationElement btn in buttons) {
                string name = "";
                try { name = btn.Current.Name ?? ""; } catch {}
                if (!MatchesAny(name, aliases)) continue;
                try {
                    object pat;
                    if (btn.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
                        ((InvokePattern)pat).Invoke();
                        Thread.Sleep(220);
                        return true;
                    }
                    var rect = btn.Current.BoundingRectangle;
                    if (!rect.IsEmpty && rect.Width > 0 && rect.Height > 0) {
                        Click((int)Math.Round(rect.Left + rect.Width / 2), (int)Math.Round(rect.Top + rect.Height / 2), "left", 1);
                        Thread.Sleep(220);
                        return true;
                    }
                } catch {}
            }
        } catch {}
        return false;
    }

    public static Dictionary<string, object> FocusWindow(string hwndStr, string titleQuery, string processQuery) {
        InitDpi();
        var windows = ListWindows(true);
        Dictionary<string, object> match = null;
        if (!string.IsNullOrEmpty(hwndStr)) {
            match = windows.FirstOrDefault(w => (string)w["hwnd"] == hwndStr);
        }
        var titleAliases = ExpandQueryAliases(titleQuery);
        var procAliases = ExpandQueryAliases(processQuery);
        var allAliases = new List<string>();
        allAliases.AddRange(procAliases);
        allAliases.AddRange(titleAliases);

        // Prefer non-minimized visible windows first, then minimized visible windows, then tray-hidden windows
        var ordered = windows
            .OrderByDescending(w => (bool)w["isVisible"] && !(bool)w["isMinimized"])
            .ThenByDescending(w => (bool)w["isVisible"])
            .ThenByDescending(w => Math.Max(0, (int)w["width"]) * Math.Max(0, (int)w["height"]))
            .ToList();

        if (match == null && procAliases.Count > 0) {
            match = ordered.FirstOrDefault(w => MatchesAny((string)w["processName"], procAliases));
            if (match == null) match = ordered.FirstOrDefault(w => MatchesAny((string)w["title"], procAliases));
        }
        if (match == null && titleAliases.Count > 0) {
            match = ordered.FirstOrDefault(w => MatchesAny((string)w["title"], titleAliases));
            if (match == null) match = ordered.FirstOrDefault(w => MatchesAny((string)w["processName"], titleAliases));
        }

        if (match != null) {
            IntPtr target = new IntPtr(long.Parse((string)match["hwnd"]));
            BringWindowFrontForce(target);
            Thread.Sleep(140);
            var fgNow = GetForegroundWindow();
            // If window was hidden in tray and ShowWindow didn't surface it, try clicking its taskbar tray icon via UIA (NEVER spawn duplicate exe!)
            if (fgNow != target && (bool)match["isTrayHidden"]) {
                TryWakeViaTaskbarTrayIcon(allAliases);
            }
            var finalFg = GetForegroundWindow();
            match["activeWindowTitle"] = ReadWindowTitle(finalFg);
            match["activeProcess"] = ReadProcessName(finalFg);
            match["wokenFromTray"] = (bool)match["isTrayHidden"] || (bool)match["isMinimized"];
            return match;
        }

        // Fallback: try waking directly via taskbar tray icon (without spawning a duplicate login window!)
        if (allAliases.Count > 0 && TryWakeViaTaskbarTrayIcon(allAliases)) {
            var fgTray = GetForegroundWindow();
            return new Dictionary<string, object> {
                { "hwnd", fgTray.ToInt64().ToString() },
                { "title", ReadWindowTitle(fgTray) },
                { "processName", ReadProcessName(fgTray) },
                { "wokenFromTray", true },
                { "activeWindowTitle", ReadWindowTitle(fgTray) },
                { "activeProcess", ReadProcessName(fgTray) }
            };
        }

        // Last fallback: check if any running process has a non-zero MainWindowHandle
        if (allAliases.Count > 0) {
            foreach (var proc in Process.GetProcesses()) {
                try {
                    if (!MatchesAny(proc.ProcessName, allAliases)) continue;
                    if (proc.MainWindowHandle != IntPtr.Zero) {
                        BringWindowFrontForce(proc.MainWindowHandle);
                        Thread.Sleep(140);
                        var fg1 = GetForegroundWindow();
                        return new Dictionary<string, object> {
                            { "hwnd", proc.MainWindowHandle.ToInt64().ToString() },
                            { "title", ReadWindowTitle(proc.MainWindowHandle) },
                            { "processName", proc.ProcessName },
                            { "pid", proc.Id },
                            { "wokenFromTray", true },
                            { "activeWindowTitle", ReadWindowTitle(fg1) },
                            { "activeProcess", ReadProcessName(fg1) }
                        };
                    }
                } catch {}
            }
        }
        throw new Exception("未找到匹配的桌面窗口或托盘图标（如微信已隐藏至右下角折叠托盘，可先发送默认快捷键 Ctrl+Alt+W 或点击托盘展开图标唤起）");
    }

    static readonly HashSet<string> UIA_INTERACTIVE_TYPES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "Button", "Edit", "Document", "ListItem", "TreeItem", "TabItem", "MenuItem",
        "Hyperlink", "CheckBox", "RadioButton", "ComboBox", "SplitButton", "Slider", "Text"
    };

    static IntPtr ResolveTargetHwnd(string windowTitle, string processName) {
        if (!string.IsNullOrWhiteSpace(windowTitle) || !string.IsNullOrWhiteSpace(processName)) {
            var windows = ListWindows(false);
            var aliases = new List<string>();
            aliases.AddRange(ExpandQueryAliases(processName));
            aliases.AddRange(ExpandQueryAliases(windowTitle));
            var hit = windows.FirstOrDefault(w => MatchesAny((string)w["title"], aliases) || MatchesAny((string)w["processName"], aliases));
            if (hit != null) return new IntPtr(long.Parse((string)hit["hwnd"]));
        }
        return GetForegroundWindow();
    }

    public static Dictionary<string, object> InspectUiTree(string windowTitle, string processName, string query, int maxItems, int maxDepth) {
        InitDpi();
        IntPtr hwnd = ResolveTargetHwnd(windowTitle, processName);
        if (hwnd == IntPtr.Zero) throw new Exception("未找到可检查的前台窗口");
        var root = AutomationElement.FromHandle(hwnd);
        if (root == null) throw new Exception("无法读取该窗口的 UI Automation 控件树");

        int limit = Math.Max(10, Math.Min(160, maxItems > 0 ? maxItems : 80));
        int depthCap = Math.Max(2, Math.Min(24, maxDepth > 0 ? maxDepth : 16));
        string q = (query ?? "").Trim().ToLowerInvariant();
        var items = new List<Dictionary<string, object>>();
        var walker = TreeWalker.ControlViewWalker;

        var queue = new Queue<Tuple<AutomationElement, int>>();
        queue.Enqueue(Tuple.Create(root, 0));
        int visited = 0;

        while (queue.Count > 0 && items.Count < limit && visited < 2800) {
            var cur = queue.Dequeue();
            var el = cur.Item1;
            int depth = cur.Item2;
            visited++;

            bool skipChildren = false;
            if (depth > 0) {
                try {
                    bool offscreen = false;
                    try { offscreen = el.Current.IsOffscreen; } catch {}
                    var rect = el.Current.BoundingRectangle;
                    bool hasRect = !rect.IsEmpty && rect.Width >= 2 && rect.Height >= 2 && !double.IsInfinity(rect.Left) && !double.IsNaN(rect.Left);
                    if (offscreen && !hasRect) {
                        skipChildren = true;
                    } else if (!offscreen && hasRect) {
                        var ct = el.Current.ControlType;
                        string typeName = ct != null ? ct.ProgrammaticName.Replace("ControlType.", "") : "";
                        string name = (el.Current.Name ?? "").Trim();
                        string autoId = (el.Current.AutomationId ?? "").Trim();
                        if (UIA_INTERACTIVE_TYPES.Contains(typeName)) {
                            bool isTextOnly = typeName == "Text";
                            if (!isTextOnly || !string.IsNullOrEmpty(name)) {
                                bool matchesQuery = string.IsNullOrEmpty(q)
                                    || name.ToLowerInvariant().Contains(q)
                                    || autoId.ToLowerInvariant().Contains(q)
                                    || typeName.ToLowerInvariant().Contains(q);
                                if (matchesQuery && (!string.IsNullOrEmpty(name) || !string.IsNullOrEmpty(autoId) || typeName == "Edit" || typeName == "Document")) {
                                    int cx = (int)Math.Round(rect.Left + rect.Width / 2.0);
                                    int cy = (int)Math.Round(rect.Top + rect.Height / 2.0);
                                    var entry = new Dictionary<string, object> {
                                        { "index", items.Count },
                                        { "type", typeName },
                                        { "name", name.Length > 80 ? name.Substring(0, 80) : name },
                                        { "screenX", cx },
                                        { "screenY", cy },
                                        { "width", (int)Math.Round(rect.Width) },
                                        { "height", (int)Math.Round(rect.Height) },
                                        { "enabled", el.Current.IsEnabled }
                                    };
                                    if (!string.IsNullOrEmpty(autoId)) entry["automationId"] = autoId;
                                    items.Add(entry);
                                }
                            }
                        }
                    }
                } catch {}
            }

            if (!skipChildren && depth < depthCap) {
                try {
                    var child = walker.GetFirstChild(el);
                    int childCount = 0;
                    while (child != null && childCount < 80 && visited + queue.Count < 3200) {
                        queue.Enqueue(Tuple.Create(child, depth + 1));
                        child = walker.GetNextSibling(child);
                        childCount++;
                    }
                } catch {}
            }
        }

        return new Dictionary<string, object> {
            { "hwnd", hwnd.ToInt64().ToString() },
            { "activeWindowTitle", ReadWindowTitle(hwnd) },
            { "activeProcess", ReadProcessName(hwnd) },
            { "count", items.Count },
            { "elements", items }
        };
    }

    public static Dictionary<string, object> UiAct(string windowTitle, string processName, string nameQuery, string controlType, string action, string text, bool pressEnter, int matchIndex, bool allowSelfWindow) {
        InitDpi();
        IntPtr hwnd = ResolveTargetHwnd(windowTitle, processName);
        if (hwnd == IntPtr.Zero) throw new Exception("未找到目标窗口");
        if (!allowSelfWindow && (action == "type") && IsApplePiSelfWindow(hwnd)) {
            throw new Exception("当前前台焦点仍在「苹果Pi」自身窗口内，已阻止误输入。请先切换到目标软件窗口。");
        }
        var tree = InspectUiTree(windowTitle, processName, nameQuery, 120, 9);
        var elements = (List<Dictionary<string, object>>)tree["elements"];
        string nq = (nameQuery ?? "").Trim().ToLowerInvariant();
        string ctq = (controlType ?? "").Trim().ToLowerInvariant();

        var matches = elements.Where(e => {
            string en = ((string)e["name"]).ToLowerInvariant();
            string ea = e.ContainsKey("automationId") ? ((string)e["automationId"]).ToLowerInvariant() : "";
            string et = ((string)e["type"]).ToLowerInvariant();
            bool typeOk = string.IsNullOrEmpty(ctq) || et == ctq;
            bool nameOk = string.IsNullOrEmpty(nq) || en.Contains(nq) || ea.Contains(nq);
            return typeOk && nameOk;
        }).OrderByDescending(e => {
            string en = ((string)e["name"]).ToLowerInvariant();
            return en == nq ? 2 : (en.StartsWith(nq) ? 1 : 0);
        }).ToList();

        if (matches.Count == 0) {
            throw new Exception("未在当前窗口控件树中找到匹配元素: " + (nameQuery ?? controlType ?? ""));
        }
        int idx = Math.Max(0, Math.Min(matches.Count - 1, matchIndex));
        var target = matches[idx];
        int sx = (int)target["screenX"];
        int sy = (int)target["screenY"];
        string act = (action ?? "click").ToLowerInvariant();

        if (act == "double_click") {
            Click(sx, sy, "left", 2);
        } else if (act == "right_click") {
            Click(sx, sy, "right", 1);
        } else if (act == "type") {
            Click(sx, sy, "left", 1);
            Thread.Sleep(40);
            TypeText(text ?? "", pressEnter, allowSelfWindow);
        } else {
            Click(sx, sy, "left", 1);
        }

        var fg = GetForegroundWindow();
        return new Dictionary<string, object> {
            { "ok", true },
            { "action", act },
            { "matchedName", target["name"] },
            { "matchedType", target["type"] },
            { "screenX", sx },
            { "screenY", sy },
            { "activeWindowTitle", ReadWindowTitle(fg) },
            { "activeProcess", ReadProcessName(fg) }
        };
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes, WindowsBase | Out-Null
[ApplePiCuaNative]::InitDpi()
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $reqId = ''
    try {
        $req = $line | ConvertFrom-Json
        $reqId = [string]$req.id
        $op = [string]$req.op
        $res = $null
        switch ($op) {
            'screenshot' {
                $di = if ($null -ne $req.displayIndex) { [int]$req.displayIndex } else { -1 }
                $mw = if ($null -ne $req.maxWidth) { [int]$req.maxWidth } else { 1280 }
                $q  = if ($null -ne $req.quality) { [int]$req.quality } else { 78 }
                $res = [ApplePiCuaNative]::CaptureScreen($di, $mw, $q)
            }
            'move' {
                [ApplePiCuaNative]::Move([int]$req.x, [int]$req.y)
                $res = @{ ok = $true; x = [int]$req.x; y = [int]$req.y }
            }
            'click' {
                $btn = if ($req.button) { [string]$req.button } else { 'left' }
                $cnt = if ($null -ne $req.clicks) { [int]$req.clicks } else { 1 }
                $res = [ApplePiCuaNative]::Click([int]$req.x, [int]$req.y, $btn, $cnt)
            }
            'drag' {
                $btn = if ($req.button) { [string]$req.button } else { 'left' }
                [ApplePiCuaNative]::Drag([int]$req.fromX, [int]$req.fromY, [int]$req.toX, [int]$req.toY, $btn)
                $res = @{ ok = $true }
            }
            'scroll' {
                $hasC = ($null -ne $req.x -and $null -ne $req.y)
                $sx = if ($hasC) { [int]$req.x } else { 0 }
                $sy = if ($hasC) { [int]$req.y } else { 0 }
                $dy = if ($null -ne $req.deltaY) { [int]$req.deltaY } else { -360 }
                $dx = if ($null -ne $req.deltaX) { [int]$req.deltaX } else { 0 }
                [ApplePiCuaNative]::Scroll($hasC, $sx, $sy, $dy, $dx)
                $res = @{ ok = $true; deltaY = $dy; deltaX = $dx }
            }
            'type' {
                $txt = if ($null -ne $req.text) { [string]$req.text } else { '' }
                $ent = [bool]$req.pressEnter
                $allowSelf = [bool]$req.allowSelfWindow
                $res = [ApplePiCuaNative]::TypeText($txt, $ent, $allowSelf)
            }
            'hotkey' {
                $keys = @($req.keys | ForEach-Object { [string]$_ })
                $res = [ApplePiCuaNative]::Hotkey($keys)
            }
            'listWindows' {
                $incHidden = if ($null -ne $req.includeHidden) { [bool]$req.includeHidden } else { $true }
                $res = @{ windows = [ApplePiCuaNative]::ListWindows($incHidden) }
            }
            'focusWindow' {
                $hw = if ($req.hwnd) { [string]$req.hwnd } else { '' }
                $ti = if ($req.title) { [string]$req.title } else { '' }
                $pr = if ($req.processName) { [string]$req.processName } else { '' }
                $res = [ApplePiCuaNative]::FocusWindow($hw, $ti, $pr)
            }
            'uiTree' {
                $wt = if ($req.windowTitle) { [string]$req.windowTitle } else { '' }
                $pn = if ($req.processName) { [string]$req.processName } else { '' }
                $qr = if ($req.query) { [string]$req.query } else { '' }
                $mi = if ($null -ne $req.maxItems) { [int]$req.maxItems } else { 80 }
                $md = if ($null -ne $req.maxDepth) { [int]$req.maxDepth } else { 8 }
                $res = [ApplePiCuaNative]::InspectUiTree($wt, $pn, $qr, $mi, $md)
            }
            'uiAct' {
                $wt = if ($req.windowTitle) { [string]$req.windowTitle } else { '' }
                $pn = if ($req.processName) { [string]$req.processName } else { '' }
                $nm = if ($req.name) { [string]$req.name } else { '' }
                $ct = if ($req.controlType) { [string]$req.controlType } else { '' }
                $ac = if ($req.action) { [string]$req.action } else { 'click' }
                $tx = if ($null -ne $req.text) { [string]$req.text } else { '' }
                $pe = [bool]$req.pressEnter
                $ix = if ($null -ne $req.matchIndex) { [int]$req.matchIndex } else { 0 }
                $as = [bool]$req.allowSelfWindow
                $res = [ApplePiCuaNative]::UiAct($wt, $pn, $nm, $ct, $ac, $tx, $pe, $ix, $as)
            }
            'exit' {
                break
            }
            default {
                throw "未知 CUA 操作: $op"
            }
        }
        $out = @{ id = $reqId; ok = $true; data = $res } | ConvertTo-Json -Depth 6 -Compress
        [Console]::Out.WriteLine($out)
        [Console]::Out.Flush()
    } catch {
        $errMsg = $_.Exception.Message
        if ($_.Exception.InnerException -and $_.Exception.InnerException.Message) {
            $errMsg = $_.Exception.InnerException.Message
        }
        $out = @{ id = $reqId; ok = $false; error = [string]$errMsg } | ConvertTo-Json -Depth 4 -Compress
        [Console]::Out.WriteLine($out)
        [Console]::Out.Flush()
    }
}
`;

export function parseHotkeyInput(input) {
  if (Array.isArray(input)) {
    return input.map((k) => String(k ?? "").trim()).filter(Boolean);
  }
  const raw = String(input ?? "").trim();
  if (!raw) return [];
  return raw.split("+").map((part) => part.trim()).filter(Boolean);
}

export function mapImagePointToScreen(point, capture) {
  const x = Number(point?.x);
  const y = Number(point?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error("坐标参数 x 和 y 必须是有效数字");
  }
  if (!capture || !capture.imageWidth || !capture.imageHeight || !capture.screenWidth || !capture.screenHeight) {
    return {
      screenX: Math.round(x),
      screenY: Math.round(y),
      normX: 0.5,
      normY: 0.5,
      displayIndex: 0,
    };
  }
  const clampedX = Math.max(0, Math.min(capture.imageWidth, x));
  const clampedY = Math.max(0, Math.min(capture.imageHeight, y));
  const normX = clampedX / capture.imageWidth;
  const normY = clampedY / capture.imageHeight;
  return {
    screenX: Math.round(capture.screenX + normX * capture.screenWidth),
    screenY: Math.round(capture.screenY + normY * capture.screenHeight),
    normX,
    normY,
    displayIndex: capture.displayIndex ?? 0,
  };
}

export class CuaService {
  constructor({ overlay = null, onAction = null } = {}) {
    this.overlay = overlay;
    this.onAction = onAction;
    this.worker = null;
    this.workerReadyPromise = null;
    this.stdoutBuffer = "";
    this.pending = new Map();
    this.seq = 0;
    this.idleTimer = null;
    this.lastCapture = null;
    this.activeWaits = new Set();
    this.disposed = false;
  }

  _resetIdleTimer() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this._shutdownWorker();
    }, WORKER_IDLE_TIMEOUT_MS);
  }

  _shutdownWorker() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const proc = this.worker;
    this.worker = null;
    this.workerReadyPromise = null;
    this.stdoutBuffer = "";
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CUA 桌面操控工作进程已关闭"));
    }
    this.pending.clear();
    if (proc && !proc.killed) {
      try { proc.stdin.end(); } catch {}
      try { proc.kill(); } catch {}
    }
  }

  async _ensureWorker() {
    if (process.platform !== "win32") {
      throw new Error("当前 CUA 原生桌面操控仅支持 Windows 系统");
    }
    if (this.disposed) throw new Error("CUA 服务已释放");
    if (this.worker && this.workerReadyPromise) {
      this._resetIdleTimer();
      return this.workerReadyPromise;
    }

    const scriptHash = createHash("sha256").update(CUA_PS_SCRIPT).digest("hex").slice(0, 12);
    const scriptPath = path.join(os.tmpdir(), `apple-pi-cua-worker-${scriptHash}.ps1`);
    await fs.writeFile(scriptPath, `\uFEFF${CUA_PS_SCRIPT}`, "utf8");
    const proc = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.worker = proc;
    this.stdoutBuffer = "";

    let readyResolve;
    let readyReject;
    this.workerReadyPromise = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });

    const readyTimer = setTimeout(() => {
      readyReject(new Error("CUA 桌面操控引擎启动超时"));
      this._shutdownWorker();
    }, 20_000);

    let stderrTail = "";
    proc.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-1200);
    });

    proc.stdout.on("data", (chunk) => {
      this.stdoutBuffer += chunk.toString("utf8");
      while (true) {
        const idx = this.stdoutBuffer.indexOf("\n");
        if (idx < 0) break;
        const rawLine = this.stdoutBuffer.slice(0, idx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        if (!rawLine) continue;
        let msg;
        try { msg = JSON.parse(rawLine); } catch { continue; }
        if (msg.ready) {
          clearTimeout(readyTimer);
          readyResolve();
          continue;
        }
        const entry = this.pending.get(String(msg.id ?? ""));
        if (!entry) continue;
        this.pending.delete(String(msg.id));
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.data);
        else entry.reject(new Error(msg.error || "CUA 操作失败"));
      }
    });

    proc.once("error", (error) => {
      clearTimeout(readyTimer);
      readyReject(error);
      if (this.worker === proc) this._shutdownWorker();
    });

    proc.once("exit", (code) => {
      clearTimeout(readyTimer);
      readyReject(new Error(`CUA 桌面操控引擎异常退出（code=${code}）${stderrTail ? `：${stderrTail.trim()}` : ""}`));
      if (this.worker === proc) this._shutdownWorker();
    });

    this._resetIdleTimer();
    return this.workerReadyPromise;
  }

  async _sendCommand(payload, timeoutMs = ACTION_TIMEOUT_MS) {
    await this._ensureWorker();
    if (!this.worker || this.worker.killed) throw new Error("CUA 桌面操控引擎不可用");
    this._resetIdleTimer();
    const id = `cua-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CUA 操作超时（${payload.op}）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.worker.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, "utf8");
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  _notifyOverlay(statusText, pulse = null) {
    try {
      this.overlay?.updateStatus?.(statusText, pulse);
      this.onAction?.({ statusText, pulse });
    } catch { /* Non-fatal UI hint. */ }
  }

  async screenshot({ displayIndex = -1, maxWidth = 1024, quality = 68 } = {}) {
    this._notifyOverlay("正在截取屏幕画面…");
    const data = await this._sendCommand({
      op: "screenshot",
      displayIndex,
      maxWidth: Math.max(640, Math.min(1920, Number(maxWidth) || 1024)),
      quality: Math.max(40, Math.min(92, Number(quality) || 68)),
    });
    this.lastCapture = {
      displayIndex: data.displayIndex,
      screenX: data.screenX,
      screenY: data.screenY,
      screenWidth: data.screenWidth,
      screenHeight: data.screenHeight,
      imageWidth: data.imageWidth,
      imageHeight: data.imageHeight,
    };
    return data;
  }

  async move({ x, y } = {}) {
    const mapped = mapImagePointToScreen({ x, y }, this.lastCapture);
    this._notifyOverlay(`正在移动鼠标至 (${Math.round(x)}, ${Math.round(y)})`, {
      kind: "move",
      normX: mapped.normX,
      normY: mapped.normY,
      displayIndex: mapped.displayIndex,
    });
    const res = await this._sendCommand({ op: "move", x: mapped.screenX, y: mapped.screenY });
    return { ...res, imageX: Math.round(x), imageY: Math.round(y) };
  }

  async click({ x, y, button = "left", clicks = 1 } = {}) {
    const mapped = mapImagePointToScreen({ x, y }, this.lastCapture);
    const btnLabel = button === "right" ? "右键点击" : clicks >= 2 ? "双击" : "点击";
    this._notifyOverlay(`正在${btnLabel} (${Math.round(x)}, ${Math.round(y)})`, {
      kind: "click",
      normX: mapped.normX,
      normY: mapped.normY,
      displayIndex: mapped.displayIndex,
    });
    const res = await this._sendCommand({
      op: "click",
      x: mapped.screenX,
      y: mapped.screenY,
      button,
      clicks,
    });
    return { ...res, imageX: Math.round(x), imageY: Math.round(y) };
  }

  async drag({ fromX, fromY, toX, toY, button = "left" } = {}) {
    const from = mapImagePointToScreen({ x: fromX, y: fromY }, this.lastCapture);
    const to = mapImagePointToScreen({ x: toX, y: toY }, this.lastCapture);
    this._notifyOverlay(`正在拖拽 (${Math.round(fromX)}, ${Math.round(fromY)}) → (${Math.round(toX)}, ${Math.round(toY)})`, {
      kind: "click",
      normX: to.normX,
      normY: to.normY,
      displayIndex: to.displayIndex,
    });
    const res = await this._sendCommand({
      op: "drag",
      fromX: from.screenX,
      fromY: from.screenY,
      toX: to.screenX,
      toY: to.screenY,
      button,
    });
    return { ...res, fromX: Math.round(fromX), fromY: Math.round(fromY), toX: Math.round(toX), toY: Math.round(toY) };
  }

  async scroll({ x, y, deltaY = -360, deltaX = 0 } = {}) {
    const hasCoords = Number.isFinite(Number(x)) && Number.isFinite(Number(y));
    const mapped = hasCoords ? mapImagePointToScreen({ x, y }, this.lastCapture) : null;
    const dir = Number(deltaY) < 0 ? "向下滚动" : Number(deltaY) > 0 ? "向上滚动" : "水平滚动";
    this._notifyOverlay(`正在${dir}`, mapped ? { kind: "move", normX: mapped.normX, normY: mapped.normY, displayIndex: mapped.displayIndex } : null);
    return this._sendCommand({
      op: "scroll",
      ...(mapped ? { x: mapped.screenX, y: mapped.screenY } : {}),
      deltaY: Number(deltaY) || 0,
      deltaX: Number(deltaX) || 0,
    });
  }

  async type({ text = "", pressEnter = false, allowSelfWindow = false } = {}) {
    const str = String(text ?? "");
    const preview = str.replace(/\s+/g, " ").trim().slice(0, 18);
    this._notifyOverlay(`正在输入文本${preview ? `「${preview}${str.length > 18 ? "…" : ""}」` : ""}`);
    return this._sendCommand({ op: "type", text: str, pressEnter: Boolean(pressEnter), allowSelfWindow: Boolean(allowSelfWindow) });
  }

  async hotkey({ keys } = {}) {
    const parsed = parseHotkeyInput(keys);
    if (!parsed.length) throw new Error("请提供要按下的按键或组合键，例如 Ctrl+C 或 Enter");
    this._notifyOverlay(`正在按下快捷键 ${parsed.join("+")}`);
    return this._sendCommand({ op: "hotkey", keys: parsed });
  }

  async listWindows({ includeHidden = true } = {}) {
    this._notifyOverlay("正在获取桌面窗口列表…");
    return this._sendCommand({ op: "listWindows", includeHidden: includeHidden !== false });
  }

  async focusWindow({ hwnd = "", title = "", processName = "" } = {}) {
    this._notifyOverlay(`正在切换窗口 ${title || processName || hwnd}`);
    return this._sendCommand({ op: "focusWindow", hwnd, title, processName });
  }

  async uiTree({ windowTitle = "", processName = "", query = "", maxItems = 80, maxDepth = 16 } = {}) {
    this._notifyOverlay(`正在读取控件树${windowTitle || processName ? ` (${windowTitle || processName})` : ""}…`);
    const res = await this._sendCommand({
      op: "uiTree",
      windowTitle,
      processName,
      query,
      maxItems: Math.max(10, Math.min(160, Number(maxItems) || 80)),
      maxDepth: Math.max(2, Math.min(24, Number(maxDepth) || 16)),
    });
    // Also map screen coords back to latest screenshot space if available for easy cross-reference
    if (this.lastCapture && Array.isArray(res?.elements)) {
      const cap = this.lastCapture;
      for (const el of res.elements) {
        el.x = Math.round(((el.screenX - cap.screenX) / Math.max(1, cap.screenWidth)) * cap.imageWidth);
        el.y = Math.round(((el.screenY - cap.screenY) / Math.max(1, cap.screenHeight)) * cap.imageHeight);
      }
    }
    return res;
  }

  async uiAct({
    name = "",
    controlType = "",
    action = "click",
    text = "",
    pressEnter = false,
    matchIndex = 0,
    windowTitle = "",
    processName = "",
    allowSelfWindow = false,
  } = {}) {
    const label = action === "type" ? `向「${name || controlType || "控件"}」输入` : `点击控件「${name || controlType || "目标"}」`;
    this._notifyOverlay(`正在${label}`);
    const res = await this._sendCommand({
      op: "uiAct",
      windowTitle,
      processName,
      name,
      controlType,
      action,
      text,
      pressEnter: Boolean(pressEnter),
      matchIndex: Number(matchIndex) || 0,
      allowSelfWindow: Boolean(allowSelfWindow),
    });
    if (this.lastCapture && Number.isFinite(res?.screenX) && Number.isFinite(res?.screenY)) {
      const cap = this.lastCapture;
      this._notifyOverlay(`已${label}`, {
        kind: "click",
        normX: Math.max(0, Math.min(1, (res.screenX - cap.screenX) / Math.max(1, cap.screenWidth))),
        normY: Math.max(0, Math.min(1, (res.screenY - cap.screenY) / Math.max(1, cap.screenHeight))),
        displayIndex: cap.displayIndex ?? 0,
      });
    }
    return res;
  }

  async batch({ actions = [], captureAfter = "none" } = {}) {
    if (!Array.isArray(actions) || actions.length === 0) {
      throw new Error("cua_batch 至少需要提供 1 个动作");
    }
    const steps = actions.slice(0, 15);
    const results = [];
    for (let i = 0; i < steps.length; i++) {
      if (this.disposed) throw new Error("CUA 服务已停止");
      const step = steps[i] || {};
      const op = String(step.op || "").trim();
      let stepResult;
      switch (op) {
        case "focus_window":
          stepResult = await this.focusWindow(step);
          break;
        case "ui_click":
          stepResult = await this.uiAct({ ...step, action: step.action || "click" });
          break;
        case "ui_type":
          stepResult = await this.uiAct({ ...step, action: "type" });
          break;
        case "click":
          stepResult = await this.click(step);
          break;
        case "move":
          stepResult = await this.move(step);
          break;
        case "drag":
          stepResult = await this.drag(step);
          break;
        case "scroll":
          stepResult = await this.scroll(step);
          break;
        case "type":
          stepResult = await this.type(step);
          break;
        case "hotkey":
          stepResult = await this.hotkey(step);
          break;
        case "wait":
          stepResult = await this.wait(step);
          break;
        default:
          throw new Error(`cua_batch 不支持的子动作: ${op}`);
      }
      results.push({ step: i + 1, op, result: stepResult });
    }
    const mode = String(captureAfter || "none").toLowerCase();
    const out = { ok: true, executedCount: results.length, results };
    if (mode === "ui_tree") {
      out.uiTree = await this.uiTree({ maxItems: 60, maxDepth: 7 });
    } else if (mode === "screenshot") {
      out.screenshot = await this.screenshot({ maxWidth: 1024, quality: 68 });
    }
    return out;
  }

  async wait({ ms = 800 } = {}) {
    const duration = Math.max(100, Math.min(5000, Number(ms) || 800));
    this._notifyOverlay(`等待界面稳定 (${duration}ms)…`);
    return new Promise((resolve, reject) => {
      const entry = { timer: null, reject };
      entry.timer = setTimeout(() => {
        this.activeWaits.delete(entry);
        resolve({ ok: true, waitedMs: duration });
      }, duration);
      this.activeWaits.add(entry);
    });
  }

  abortActiveActions() {
    for (const entry of this.activeWaits) {
      clearTimeout(entry.timer);
      entry.reject(new Error("用户已紧急停止电脑操控"));
    }
    this.activeWaits.clear();
  }

  dispose() {
    this.disposed = true;
    this.abortActiveActions();
    this._shutdownWorker();
  }
}
