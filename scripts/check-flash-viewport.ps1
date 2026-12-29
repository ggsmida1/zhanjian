<#
.SYNOPSIS
    Check the on-screen pixels and hit targets of a visible embedded tool.
.DESCRIPTION
    Keep Workbench in front, with a nonempty tool such as QFIL selected.
    Unlike a WebView screenshot, this samples the composited desktop. No image
    is written to disk and the probe sends no input to the tool.
.EXAMPLE
    .\scripts\check-flash-viewport.ps1 -WorkbenchId (Get-Process Workbench).Id -ToolId (Get-Process QFIL).Id
#>
param([Parameter(Mandatory)][int]$WorkbenchId, [Parameter(Mandatory)][int]$ToolId)
$ErrorActionPreference = "Stop"
if (-not ("FlashPixelProbe" -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class FlashPixelProbe {
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, [Out]int[] r);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(long point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, int flag);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc, int x, int y);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleBitmap(IntPtr dc,int w,int h);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc,IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dst,int x,int y,int w,int h,IntPtr src,int sx,int sy,uint op);
    static int Pid(IntPtr h) { int id; GetWindowThreadProcessId(h, out id); return id; }
    public static void Check(IntPtr main, int tool) {
        for (var view=GetWindow(main,5); view!=IntPtr.Zero; view=GetWindow(view,2)) {
            if (!IsWindowVisible(view)) continue;
            for (var h=GetWindow(view,5);h!=IntPtr.Zero;h=GetWindow(h,2)) {
                if (Pid(h)!=tool || !IsWindowVisible(h)) continue;
                var r=new int[4];
                if (!GetWindowRect(view,r) || r[2]<=r[0] || r[3]<=r[1]) throw new Exception("No window bounds");
                var dc=GetDC(IntPtr.Zero);
                var buf=CreateCompatibleDC(dc);
                var image=CreateCompatibleBitmap(dc,r[2]-r[0],r[3]-r[1]);
                var prior=SelectObject(buf,image);
                var colors=new HashSet<uint>();
                int seen=0, hits=0;
                try {
                    if(!BitBlt(buf,0,0,r[2]-r[0],r[3]-r[1],dc,r[0],r[1],0x00CC0020))
                        throw new Exception("Cannot sample the visible viewport");
                    for (int i=1;i<21;i++) for(int j=1;j<16;j++) {
                        int x=r[0]+(r[2]-r[0])*i/21, y=r[1]+(r[3]-r[1])*j/16;
                        var hit=WindowFromPoint(((long)y<<32)|(uint)x);
                        if (GetAncestor(hit,2)!=main) continue;
                        if (Pid(hit)==tool) hits++;
                        var color=GetPixel(buf,x-r[0],y-r[1]);
                        if(color!=0xffffffff) { colors.Add(color); seen++; }
                    }
                } finally {
                    SelectObject(buf,prior); DeleteObject(image); DeleteDC(buf); ReleaseDC(IntPtr.Zero,dc);
                }
                Console.WriteLine("visible=true samples={0} colors={1} toolHits={2}",seen,colors.Count,hits);
                if (seen<270) throw new Exception("Viewport obscured: bring Workbench to the foreground");
                if (colors.Count<3) throw new Exception("Blank viewport");
                if (hits<seen/2) throw new Exception("Pointer misses the embedded tool");
                return;
            }
        }
        throw new Exception("No visible embedded window for this process");
    }
}
'@
}
$main = Get-Process -Id $WorkbenchId
if ($main.ProcessName -ne "workbench" -or !$main.MainWindowHandle) { throw "Workbench not visible" }
[FlashPixelProbe]::Check($main.MainWindowHandle,$ToolId)
