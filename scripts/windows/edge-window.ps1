# edge-window.ps1
# Maximize the Microsoft Edge window for a specific instance and set it always-on-top.
# Usage: edge-window.ps1 [-UserDataDir <path>]
#   -UserDataDir  Optional. If given, targets the Edge process whose command line
#                 contains this path. If omitted, targets the first Edge main window.
#
# Exit codes: 0 = success, 1 = Edge process not found, 2 = window handle not found,
#             3 = ShowWindow or SetWindowPos failed.

param(
    [string]$UserDataDir = ""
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
$candidates = Get-Process -Name "msedge" -ErrorAction SilentlyContinue |
              Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -ne "" }

if ($UserDataDir -and $UserDataDir.Trim() -ne "") {
    $normalised = $UserDataDir.Trim().TrimEnd('\', '/')
    $wmi = Get-WmiObject Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue
    $matchedPids = @()
    foreach ($proc in $wmi) {
        if ($proc.CommandLine -and ($proc.CommandLine.IndexOf($normalised, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            $matchedPids += $proc.ProcessId
        }
    }
    if ($matchedPids.Count -eq 0) {
        Write-Host "[edge-window] No Edge process found with --user-data-dir containing: $normalised"
        exit 1
    }
    $candidates = $candidates | Where-Object { $matchedPids -contains $_.Id }
}

if (-not $candidates) {
    Write-Host "[edge-window] No Edge main window found$(if ($UserDataDir) { " for profile: $UserDataDir" })"
    exit 1
}

$proc = $candidates | Sort-Object -Property Id | Select-Object -First 1
Write-Host "[edge-window] Targeting Edge PID $($proc.Id), window: $($proc.MainWindowTitle)"

$hwnd = $proc.MainWindowHandle
if (-not [WinApi]::IsWindow($hwnd)) {
    Write-Host "[edge-window] Window handle is no longer valid (PID $($proc.Id))"
    exit 2
}

# --- Maximize then set topmost -------------------------------------------------
$ok1 = [WinApi]::ShowWindow($hwnd, $SW_MAXIMIZE)
$ok2 = [WinApi]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, $SWP_FLAGS)

if (-not $ok1 -and -not $ok2) {
    Write-Host "[edge-window] ShowWindow and SetWindowPos both failed for handle $hwnd"
    exit 3
}

Write-Host "[edge-window] Done - maximized=$ok1, topmost=$ok2"
exit 0
