# The memory, the processor and the programs of a Windows machine, for rules.ts to
# read, in the form the Linux ones have: the memory as /proc/meminfo prints it,
# the processor as /proc/stat does, then, with -Programs, what programs.sh prints.
# Times are in milliseconds.
param([switch]$Programs)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

$cores = [Environment]::ProcessorCount
# The time every core has had, from a start that does not matter: only differences are used.
function Get-CoresTime { [long]([DateTime]::UtcNow.Ticks / 1e4) * $cores }

function Get-Machine {
  # How many programs wait for a core. Windows does not say: its queue length counts
  # those this script wakes up. So a short computation that never rests sees how much
  # of the time it gets. With N others on C cores, all in turn, it gets C / (N + 1).
  $me = [Diagnostics.Process]::GetCurrentProcess()
  $had = $me.TotalProcessorTime.TotalMilliseconds
  $passed = [Diagnostics.Stopwatch]::StartNew()
  while ($passed.ElapsedMilliseconds -lt 300) { }
  $me.Refresh()
  $got = [math]::Min(1.0, [math]::Max(0.01, ($me.TotalProcessorTime.TotalMilliseconds - $had) / $passed.Elapsed.TotalMilliseconds))
  "procs_waiting $([math]::Round([math]::Max(0.0, $cores / $got - 1 - $cores), 1))"
  # The process that stands for the cores at rest.
  $idle = [long]((Get-CimInstance Win32_Process -Filter 'ProcessId=0').KernelModeTime / 1e4)
  "cpu $((Get-CoresTime) - $idle) 0 0 $idle"
  for ($i = 0; $i -lt $cores; $i++) { "cpu$i" }

  $os = Get-CimInstance Win32_OperatingSystem
  "MemTotal: $($os.TotalVisibleMemorySize) kB"
  "MemAvailable: $($os.FreePhysicalMemory) kB"
  "SwapTotal: $($os.SizeStoredInPagingFiles) kB"
  "SwapFree: $($os.FreeSpaceInPagingFiles) kB"
  # What programs can still reserve: past it, Windows refuses memory even when some is free.
  "CommitFree: $($os.FreeVirtualMemory) kB"
}

# `s <time of every core> <cores> 0`, then `c <pid> <parent> <start> <time>`. The 0
# says that the time of a process that has ended is not added to its parent's.
function Get-Sample {
  $processes = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, KernelModeTime, UserModeTime
  "s $(Get-CoresTime) $cores 0"
  foreach ($p in $processes) {
    $start = if ($p.CreationDate) { [long]($p.CreationDate.Ticks / 1e4) } else { 0 }
    "c $($p.ProcessId) $($p.ParentProcessId) $start $([long](($p.KernelModeTime + $p.UserModeTime) / 1e4))"
  }
}

# Windows has no command that gives the environment of a running program: it is
# read where the system keeps it, in the program's own memory. The three
# variables that tell its session are all that leaves this class. The offsets
# are those of a 64-bit Windows.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class ProgramEnvironment
{
    [StructLayout(LayoutKind.Sequential)]
    struct BasicInformation { public IntPtr Status, Block, Affinity, Priority, Id, Parent; }

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int kind, out BasicInformation information, int size, out int read);
    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(int access, bool inherit, int id);
    [DllImport("kernel32.dll")]
    static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    const int QueryInformation = 0x0400, ReadMemory = 0x0010;
    const int Parameters = 0x20, Variables = 0x80, VariablesSize = 0x3F0;
    const long LargestBlock = 1 << 20;

    static byte[] Read(IntPtr process, long address, long size)
    {
        var buffer = new byte[size];
        IntPtr read;
        if (!ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(size), out read)) throw new InvalidOperationException();
        return buffer;
    }

    static long ReadNumber(IntPtr process, long address) { return BitConverter.ToInt64(Read(process, address, 8), 0); }

    // Null when the program could not be read: it has ended, it is another user's, or something forbids it.
    public static string[] SessionVariables(int id)
    {
        var found = new List<string>();
        var process = OpenProcess(QueryInformation | ReadMemory, false, id);
        if (process == IntPtr.Zero) return null;
        try
        {
            BasicInformation information;
            int read;
            if (NtQueryInformationProcess(process, 0, out information, Marshal.SizeOf(typeof(BasicInformation)), out read) != 0) return null;
            var parameters = ReadNumber(process, information.Block.ToInt64() + Parameters);
            var size = ReadNumber(process, parameters + VariablesSize);
            if (size <= 0 || size > LargestBlock) return null;
            var variables = Encoding.Unicode.GetString(Read(process, ReadNumber(process, parameters + Variables), size));
            foreach (var variable in variables.Split('\0'))
                if (variable.StartsWith("CLAUDE_CODE_SESSION_ID=") || variable.StartsWith("CLAUDE_CODE_CHILD_SESSION=") || variable.StartsWith("CLAUDE_PID="))
                    found.Add(variable);
        }
        catch (InvalidOperationException) { return null; }
        finally { CloseHandle(process); }
        return found.ToArray();
    }
}
'@

function Get-Programs {
  Get-Sample
  $sampled = [Diagnostics.Stopwatch]::StartNew()

  $now = Get-Date
  $isAnyRead = $false
  $lines = foreach ($p in Get-CimInstance Win32_Process) {
    $id = $p.ProcessId
    $variables = [ProgramEnvironment]::SessionVariables($id)
    if ($null -ne $variables -and $id -ne $PID) { $isAnyRead = $true }
    # A value with a line break would add lines of its own.
    foreach ($variable in $variables) { if ($variable -match '^\w+=[\w-]*\z') { "$id/environ:$variable" } }
    # Bytes, whatever its name says.
    "m $id $([math]::Floor($p.PrivatePageCount / 1KB)) 0 0"
    $age = if ($p.CreationDate) { [math]::Max(0, [math]::Floor(($now - $p.CreationDate).TotalSeconds)) } else { 0 }
    $command = if ($p.CommandLine) { $p.CommandLine -replace '\s+', ' ' } else { $p.Name }
    "p $id $($p.ParentProcessId) $age $command"
  }
  # A security tool may forbid it: no list, rather than one that says the sessions run nothing.
  if (-not $isAnyRead) { throw 'No program could be read.' }
  $lines
  Start-Sleep -Milliseconds ([math]::Max(0, 1000 - $sampled.ElapsedMilliseconds))
  Get-Sample
}

# In one go: on a saturated machine, each line written by itself waits for its turn.
$text = @(Get-Machine)
if ($Programs) { $text += Get-Programs }
[Console]::Out.Write(($text -join "`n") + "`n")
