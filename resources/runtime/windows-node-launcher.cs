// 在命令行复用同一安装中的 Electron。保留 Windows 原始参数、标准流与子进程退出码。
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class WindowsNodeLauncher
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string Reserved;
        public string Desktop;
        public string Title;
        public int X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, StandardInput, StandardOutput, StandardError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetCommandLine();

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(
        string executable, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint creationFlags, IntPtr environment, string cwd,
        ref StartupInfo startup, out ProcessInfo process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static string OriginalArguments()
    {
        string commandLine = Marshal.PtrToStringUni(GetCommandLine());
        if (commandLine.Length == 0) return "";
        if (commandLine[0] == '"')
        {
            int end = commandLine.IndexOf('"', 1);
            return end < 0 ? "" : commandLine.Substring(end + 1);
        }
        int space = commandLine.IndexOfAny(new[] { ' ', '\t' });
        return space < 0 ? "" : commandLine.Substring(space);
    }

    private static int Main()
    {
        try
        {
            string directory = AppDomain.CurrentDomain.BaseDirectory;
            // 保留旧安装的命令路径，既有会话与卸载器继续使用同一入口。
            string root = Path.GetFullPath(Path.Combine(directory, @"..\..\..\..\.."));
            string executable = Path.Combine(root, "VelarOS Workbench.exe");
            var command = new StringBuilder("\"" + executable + "\"" + OriginalArguments());
            Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", "1");
            ConfigureNativePackages(root);
            var startup = new StartupInfo
            {
                Size = Marshal.SizeOf(typeof(StartupInfo)),
                Flags = 0x100, // STARTF_USESTDHANDLES
                StandardInput = GetStdHandle(-10),
                StandardOutput = GetStdHandle(-11),
                StandardError = GetStdHandle(-12),
            };
            ProcessInfo info;
            if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0,
                               IntPtr.Zero, null, ref startup, out info))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            CloseHandle(info.Thread);
            try
            {
                if (WaitForSingleObject(info.Process, uint.MaxValue) != 0)
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                uint code;
                if (!GetExitCodeProcess(info.Process, out code))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                return unchecked((int)code);
            }
            finally { CloseHandle(info.Process); }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    private static void ConfigureNativePackages(string root)
    {
        var args = Environment.GetCommandLineArgs();
        if (args.Length < 2) return;
        string entry = Path.GetFileName(args[1]);
        if (entry != "npm-cli.js" && entry != "npx-cli.js" && entry != "node-gyp.js") return;
        string version = File.ReadAllText(Path.Combine(root, "resources", "electron-node", "electron-version.txt")).Trim();
        if (version.Length == 0)
            throw new InvalidDataException("Missing Electron version for native npm modules.");

        // npm CLI 在宿主 shell 装配完毕后启动。这里设置目标，避免被宿主的 npm 环境覆盖。
        Environment.SetEnvironmentVariable("npm_config_runtime", "electron");
        Environment.SetEnvironmentVariable("npm_config_target", version);
        Environment.SetEnvironmentVariable("npm_config_disturl", "https://electronjs.org/headers");
        Environment.SetEnvironmentVariable("npm_package_config_node_gyp_target", version);
        Environment.SetEnvironmentVariable("npm_package_config_node_gyp_dist_url", "https://electronjs.org/headers");
    }
}
