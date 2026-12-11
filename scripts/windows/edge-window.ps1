# edge-window.ps1
# Maximize the Microsoft Edge window for a specific instance and set it always-on-top.
# Called by instances.py with a verified browser PID and its creation FILETIME.
#
# Exit codes: 0 = success, 1 = Edge process not found, 2 = window handle not found,
#             3 = ShowWindow or SetWindowPos failed.

param(
    [Parameter(Mandatory=$true)][int]$EdgeProcessId,
    [Parameter(Mandatory=$true)][long]$CreationTime
)

$ErrorActionPreference = "Stop"

# --- P/Invoke signatures --------------------------------------------------------
$sig = @"
using System;
using System.Runtime.InteropServices;
public class WinApi {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(
        IntPtr hWnd, IntPtr hWndInsertAfter,
        int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
Add-Type -TypeDefinition $sig -Language CSharp

$SW_MAXIMIZE     = 3
$HWND_TOPMOST    = [IntPtr](-1)
$SWP_NOMOVE      = 0x0002
$SWP_NOSIZE      = 0x0001
$SWP_NOACTIVATE  = 0x0010
$SWP_FLAGS       = $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE

# --- Find target Edge process ---------------------------------------------------
$proc = Get-Process -Id $EdgeProcessId -ErrorAction SilentlyContinue
if (-not $proc) { exit 1 }
try {
    $null = $proc.Handle
    if ($proc.HasExited -or $proc.ProcessName -ne "msedge" -or
            $proc.StartTime.ToFileTimeUtc() -ne $CreationTime) {
        Write-Host "[edge-window] Edge process identity changed (PID $EdgeProcessId)"
        exit 1
    }
} catch {
    Write-Host "[edge-window] Could not verify Edge PID $EdgeProcessId"
    exit 1
}

$hwnd = $proc.MainWindowHandle
[uint32]$windowOwner = 0
if (-not [WinApi]::IsWindow($hwnd) -or
        [WinApi]::GetWindowThreadProcessId($hwnd, [ref]$windowOwner) -eq 0 -or
        $windowOwner -ne $EdgeProcessId -or $proc.HasExited) {
    Write-Host "[edge-window] Window handle is no longer valid (PID $($proc.Id))"
    exit 2
}

# --- Maximize then set topmost -------------------------------------------------
$null = [WinApi]::ShowWindow($hwnd, $SW_MAXIMIZE)
$maximized = [WinApi]::IsZoomed($hwnd)
$topmost = [WinApi]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, $SWP_FLAGS)

if (-not $maximized -or -not $topmost) {
    Write-Host "[edge-window] Incomplete window update for PID $EdgeProcessId (maximized=$maximized, topmost=$topmost)"
    exit 3
}

Write-Host "[edge-window] Done - maximized=$maximized, topmost=$topmost"
exit 0
