# Own the job handle in this supervisor alone. Assigning the supervisor first puts
# every subsequently launched agent process in the job from its first instruction.
param([string]$LaunchFile = (Join-Path $PSScriptRoot 'windows-launch.json'))
$ErrorActionPreference = 'Stop'
try {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class AgentJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations;
        public ulong ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint timeout);

    public static int WaitForAgent(Process agent, IntPtr peerHandle, string markerPath) {
        // Use a private stdout pipe so this supervisor's own handle cannot mask ACP EOF.
        var copy = agent.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
        using (var copied = ((IAsyncResult)copy).AsyncWaitHandle) {
            var handles = new [] { agent.Handle, peerHandle, copied.SafeWaitHandle.DangerousGetHandle() };
            uint status = WaitForMultipleObjects(3, handles, false, UInt32.MaxValue);
            if (status == 0) {
                // A descendant can keep the pipe open after the agent exits.
                copy.Wait(250);
                return agent.ExitCode;
            }
            if (status == 1) return 1; // The SSH helper terminated unexpectedly.
            if (status == 2) {
                copy.GetAwaiter().GetResult();
                if (agent.WaitForExit(250)) return agent.ExitCode;
                // Preserve the source of the error without reserving an agent exit code.
                System.IO.File.WriteAllText(string.IsNullOrEmpty(markerPath) ? "windows-stdout-closed" : markerPath, "");
                return 1;
            }
            throw new Win32Exception();
        }
    }

    public static void EncloseSupervisor() {
        // Default security attributes make this handle non-inheritable. Leave it open
        // until process exit (including forced termination) so Windows cleans up the tree.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)))
            throw new Win32Exception();
        if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
    }
}
'@
    [AgentJob]::EncloseSupervisor()
    $launch = [IO.File]::ReadAllText($LaunchFile) | ConvertFrom-Json
    $peer = [Diagnostics.Process]::GetProcessById($launch.peerPid)
    $peerHandle = $peer.Handle
    if ($peer.StartTime -gt [Diagnostics.Process]::GetCurrentProcess().StartTime) {
        throw 'The SSH helper has already exited.'
    }
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.FileName = $launch.command
    $start.Arguments = $launch.arguments
    if ($launch.workingDirectory) { $start.WorkingDirectory = $launch.workingDirectory }
    $agent = [Diagnostics.Process]::Start($start)
    exit ([AgentJob]::WaitForAgent($agent, $peerHandle, $launch.stdoutClosedMarker))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
