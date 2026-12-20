[CmdletBinding(DefaultParameterSetName = 'Nonce')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Nonce')]
    [ValidatePattern('^[A-Za-z0-9._-]+$')]
    [string]$Nonce,
    [Parameter(Mandatory = $true, ParameterSetName = 'Hwnd')]
    [long]$TargetHwnd,
    [Parameter(Mandatory = $true)]
    [ValidateRange(1, 2147483647)]
    [long]$WindowMarker,
    [Parameter(ParameterSetName = 'Nonce')]
    [switch]$Retire,
    [Parameter(ParameterSetName = 'Hwnd')]
    [switch]$InspectOnly,
    [Parameter(ParameterSetName = 'Hwnd')]
    [switch]$LiveViewport,
    [int]$ExpectedProcessId,
    [string]$ExpectedStart,
    [int]$TimeoutMs = 7000
)

$ErrorActionPreference = 'Stop'
if ($PSCmdlet.ParameterSetName -eq 'Hwnd' -and $TargetHwnd -le 0) {
    throw "BMG workspace HWND must be a positive integer."
}
$needle = if ($PSCmdlet.ParameterSetName -eq 'Nonce') { "BMG GPT Workspace $Nonce" } else { $null }
$propertyName = "BMG_BROWSER_MCP_WORKSPACE_V1"

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class BmgWorkspaceWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct FLASHWINFO {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr GetProp(IntPtr hWnd, string lpString);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool SetProp(IntPtr hWnd, string lpString, IntPtr hData);
}
"@

$GWL_EXSTYLE = -20
$WS_EX_TOOLWINDOW = [int64]0x00000080
$WS_EX_APPWINDOW = [int64]0x00040000
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_NOZORDER = 0x0004
$SWP_NOACTIVATE = 0x0010
$SWP_FRAMECHANGED = 0x0020
$FLASHW_STOP = 0x00000000
$WM_CLOSE = 0x0010

function Clear-BmgWindowAttention([IntPtr]$Hwnd) {
    # 只停止已确认归属的工作区闪烁，不干预同一 Edge 进程的用户窗口。
    $flash = New-Object BmgWorkspaceWin32+FLASHWINFO
    $flash.cbSize = [Runtime.InteropServices.Marshal]::SizeOf([type][BmgWorkspaceWin32+FLASHWINFO])
    $flash.hwnd = $Hwnd
    $flash.dwFlags = $FLASHW_STOP
    $flash.uCount = 0
    $flash.dwTimeout = 0
    [void][BmgWorkspaceWin32]::FlashWindowEx([ref]$flash)
}

function Get-BmgWindowInfo([IntPtr]$Hwnd) {
    if (-not [BmgWorkspaceWin32]::IsWindow($Hwnd)) {
        throw "BMG workspace HWND no longer exists."
    }
    [uint32]$processId = 0
    [void][BmgWorkspaceWin32]::GetWindowThreadProcessId($Hwnd, [ref]$processId)
    try { $process = Get-Process -Id $processId -ErrorAction Stop } catch {
        throw "BMG workspace process no longer exists."
    }
    if ($process.ProcessName -ne 'msedge') {
        throw "BMG workspace HWND no longer belongs to Microsoft Edge."
    }
    $rect = New-Object BmgWorkspaceWin32+RECT
    if (-not [BmgWorkspaceWin32]::GetWindowRect($Hwnd, [ref]$rect)) {
        throw "BMG workspace geometry could not be read."
    }
    $exStyle = [BmgWorkspaceWin32]::GetWindowLongPtr($Hwnd, $GWL_EXSTYLE).ToInt64()
    [pscustomobject]@{
        hwnd = [int64]$Hwnd
        processId = [int64]$processId
        processStartTimeUtc = $process.StartTime.ToUniversalTime().ToString("o")
        visible = [BmgWorkspaceWin32]::IsWindowVisible($Hwnd)
        minimized = [BmgWorkspaceWin32]::IsIconic($Hwnd)
        maximized = [BmgWorkspaceWin32]::IsZoomed($Hwnd)
        foreground = ([BmgWorkspaceWin32]::GetForegroundWindow() -eq $Hwnd)
        left = $rect.Left
        top = $rect.Top
        right = $rect.Right
        bottom = $rect.Bottom
        exStyle = $exStyle
        appWindow = (($exStyle -band $WS_EX_APPWINDOW) -ne 0)
        toolWindow = (($exStyle -band $WS_EX_TOOLWINDOW) -ne 0)
        marker = [int64][BmgWorkspaceWin32]::GetProp($Hwnd, $propertyName)
    }
}

if ($LiveViewport) { [void][BmgWorkspaceWin32]::SetProcessDPIAware() }
$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
do {
    $target = [IntPtr]::Zero
    if ($PSCmdlet.ParameterSetName -eq 'Hwnd') {
        $target = [IntPtr]$TargetHwnd
    } else {
        $markerMatches = [System.Collections.Generic.List[System.IntPtr]]::new()
        $titleMatches = [System.Collections.Generic.List[System.IntPtr]]::new()
        [BmgWorkspaceWin32]::EnumWindows({
            param([IntPtr]$hWnd, [IntPtr]$lParam)
            # Checking every HWND with Get-Process makes the short nonce search
            # take tens of seconds on busy desktops. Filter by a cheap Win32
            # marker/title first; verify the Edge process only for candidates.
            $marker = [int64][BmgWorkspaceWin32]::GetProp($hWnd, $propertyName)
            $isMarkerMatch = $marker -eq $WindowMarker
            $isTitleMatch = $false
            if (-not $isMarkerMatch) {
                $title = [System.Text.StringBuilder]::new(1024)
                [void][BmgWorkspaceWin32]::GetWindowText($hWnd, $title, $title.Capacity)
                $windowTitle = $title.ToString()
                $isTitleMatch = (
                    [string]::Equals($windowTitle, $needle, [StringComparison]::Ordinal) -or
                    $windowTitle.StartsWith($needle + " - ", [StringComparison]::Ordinal)
                )
            }
            if ($isMarkerMatch -or $isTitleMatch) {
                [uint32]$processId = 0
                [void][BmgWorkspaceWin32]::GetWindowThreadProcessId($hWnd, [ref]$processId)
                try { $process = Get-Process -Id $processId -ErrorAction Stop } catch { return $true }
                if ($process.ProcessName -ne 'msedge') { return $true }
                if ($isMarkerMatch) { $markerMatches.Add($hWnd) }
                else { $titleMatches.Add($hWnd) }
            }
            return $true
        }, [IntPtr]::Zero) | Out-Null
        if ($markerMatches.Count -gt 1) {
            throw "Multiple Edge windows carried the BMG workspace ownership marker. Refusing to modify any window."
        }
        if ($markerMatches.Count -eq 1) {
            $target = $markerMatches[0]
        } elseif ($titleMatches.Count -gt 1) {
            throw "Multiple Edge windows matched the BMG workspace nonce. Refusing to modify any window."
        } elseif ($titleMatches.Count -eq 1) {
            $target = $titleMatches[0]
        }
    }
    if ($target -ne [IntPtr]::Zero) {
        $info = Get-BmgWindowInfo $target
        if ($PSCmdlet.ParameterSetName -eq 'Nonce') {
            if ($info.marker -ne 0 -and $info.marker -ne $WindowMarker) {
                throw "BMG workspace window already carries a different ownership marker."
            }
            if (-not [BmgWorkspaceWin32]::SetProp($target, $propertyName, [IntPtr]$WindowMarker)) {
                throw "BMG workspace ownership marker could not be set."
            }
        } elseif ($info.marker -ne $WindowMarker) {
            throw "BMG workspace ownership marker mismatch."
        }

        if ($Retire) {
            if (-not [BmgWorkspaceWin32]::PostMessage($target, [uint32]$WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)) {
                throw "BMG workspace window close request failed."
            }
            do {
                Start-Sleep -Milliseconds 100
            } while ([BmgWorkspaceWin32]::IsWindow($target) -and [DateTime]::UtcNow -lt $deadline)
            if ([BmgWorkspaceWin32]::IsWindow($target)) {
                throw "Timed out retiring the BMG workspace Edge window."
            }
            [pscustomobject]@{ retired = $true; hwnd = [int64]$target } | ConvertTo-Json -Compress
            exit 0
        }

        if ($LiveViewport) {
            function Set-BmgHiddenSize([int]$Width, [int]$Height) {
                $current = Get-BmgWindowInfo $target
                if ($current.marker -ne $WindowMarker -or $current.processId -ne $ExpectedProcessId -or
                    $current.processStartTimeUtc -ne $ExpectedStart -or $current.visible -or $current.minimized) {
                    throw "Hidden workspace identity changed."
                }
                # SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
                if (-not [BmgWorkspaceWin32]::SetWindowPos($target, [IntPtr]::Zero, 0, 0, $Width, $Height, 0x216)) {
                    throw "Could not size hidden workspace."
                }
            }
            $originalWidth = $info.right - $info.left
            $originalHeight = $info.bottom - $info.top
            $changed = $false
            try {
                while ($null -ne ($line = [Console]::ReadLine())) {
                    if ($line -notmatch '^(\d{3,4}) (\d{3,4}) (\d{1,5}) (\d{1,5}) (\d{1,5})$') {
                        throw "Invalid viewport."
                    }
                    $current = Get-BmgWindowInfo $target
                    $scale = [double]$Matches[5] / 1000
                    $w = ($current.right - $current.left) + ([int]$Matches[1] - [int]$Matches[3]) * $scale
                    $h = ($current.bottom - $current.top) + ([int]$Matches[2] - [int]$Matches[4]) * $scale
                    Set-BmgHiddenSize ([Math]::Max(320, [Math]::Min(2400, [int]$w))) ([Math]::Max(300, [Math]::Min(3000, [int]$h)))
                    $changed = $true
                    [Console]::WriteLine('sized')
                }
            } finally {
                # EOF also restores the window if the Sidecar exits unexpectedly.
                if ($changed) { Set-BmgHiddenSize $originalWidth $originalHeight }
            }
            exit 0
        }
        if ($InspectOnly) {
            $info = Get-BmgWindowInfo $target
            $info | ConvertTo-Json -Compress
            exit 0
        }
        if ([BmgWorkspaceWin32]::IsIconic($target)) {
            # The BMG bootstrap can be created minimized, but it must finish
            # hidden and non-minimized. Hide first, then queue a non-activating
            # unminimize immediately followed by SW_HIDE (no visible hold).
            [void][BmgWorkspaceWin32]::ShowWindowAsync($target, 0) # SW_HIDE
            [void][BmgWorkspaceWin32]::ShowWindowAsync($target, 4) # SW_SHOWNOACTIVATE
            [void][BmgWorkspaceWin32]::ShowWindowAsync($target, 0) # SW_HIDE
            Start-Sleep -Milliseconds 30
        }
        $before = Get-BmgWindowInfo $target
        # 必须先隐藏并等待生效，再改变任务栏样式；反序会留下 Shell 条目。
        [void][BmgWorkspaceWin32]::ShowWindowAsync($target, 0) # SW_HIDE
        do {
            $hiddenInfo = Get-BmgWindowInfo $target
            if ($hiddenInfo.marker -ne $WindowMarker -or
                $hiddenInfo.processId -ne $before.processId -or
                $hiddenInfo.processStartTimeUtc -ne $before.processStartTimeUtc) {
                throw "BMG workspace identity changed while hiding."
            }
            if (-not $hiddenInfo.visible) { break }
            Start-Sleep -Milliseconds 20
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($hiddenInfo.visible) {
            throw "Timed out hiding BMG workspace before changing taskbar style."
        }
        $oldExStyle = $hiddenInfo.exStyle
        $newExStyle = ($oldExStyle -band (-bnot $WS_EX_APPWINDOW)) -bor $WS_EX_TOOLWINDOW
        if ($newExStyle -ne $oldExStyle) {
            [void][BmgWorkspaceWin32]::SetWindowLongPtr($target, $GWL_EXSTYLE, [IntPtr]$newExStyle)
        }
        $flags = $SWP_NOSIZE -bor $SWP_NOMOVE -bor $SWP_NOZORDER -bor $SWP_NOACTIVATE -bor $SWP_FRAMECHANGED
        if (-not [BmgWorkspaceWin32]::SetWindowPos($target, [IntPtr]::Zero, 0, 0, 0, 0, [uint32]$flags)) {
            throw "SetWindowPos failed while applying BMG workspace window style."
        }
        # 已隐藏的旧窗口也执行 DeleteTab，修复此前遗留的任务栏预览。
        $verified = Get-BmgWindowInfo $target
        if ($verified.marker -ne $WindowMarker -or $verified.visible -or
            $verified.processId -ne $before.processId -or
            $verified.processStartTimeUtc -ne $before.processStartTimeUtc) {
            throw "BMG workspace identity/hidden-state verification failed before taskbar cleanup."
        }
        . (Join-Path $PSScriptRoot "workspace-taskbar.ps1")
        [BmgWorkspaceTaskbar]::Update($target, $false)
        Clear-BmgWindowAttention $target
        Start-Sleep -Milliseconds 80
        $after = Get-BmgWindowInfo $target
        if ($after.visible -or $after.minimized) {
            throw "BMG workspace true-hide verification failed."
        }
        if ($after.appWindow -or -not $after.toolWindow -or $after.marker -ne $WindowMarker) {
            throw "BMG workspace ownership/style verification failed."
        }
        if ($after.left -ne $before.left -or $after.top -ne $before.top -or
            $after.right -ne $before.right -or $after.bottom -ne $before.bottom) {
            throw "BMG workspace hide unexpectedly changed window geometry."
        }
        $after | Add-Member -NotePropertyName taskbarApi -NotePropertyValue 'DeleteTab'
        $after | Add-Member -NotePropertyName taskbarApiSucceeded -NotePropertyValue $true
        $after | ConvertTo-Json -Compress
        exit 0
    }
    if ($Retire) {
        [pscustomobject]@{ retired = $false; missing = $true } | ConvertTo-Json -Compress
        exit 0
    }
    Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $deadline)

throw "Timed out waiting for the BMG workspace Edge window."
