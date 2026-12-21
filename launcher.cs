using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

internal static class Launcher
{
    private static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;

    private static ProcessStartInfo StartInfo(string executable, string arguments)
    {
        var info = new ProcessStartInfo(executable, arguments);
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.WorkingDirectory = Root;
        foreach (string key in new[] { "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "NODE_OPTIONS", "NODE_PATH" })
            info.EnvironmentVariables.Remove(key);
        return info;
    }

    private static string FindPython()
    {
        foreach (string entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            string folder = entry.Trim().Trim('"');
            if (!Path.IsPathRooted(folder)) continue;
            try
            {
                string candidate = Path.GetFullPath(Path.Combine(folder, "python.exe"));
                if (candidate.StartsWith(Root, StringComparison.OrdinalIgnoreCase) || !File.Exists(candidate)) continue;
                var info = StartInfo(candidate, "-I -X utf8 -c \"import sys; print(sys.executable)\"");
                info.WorkingDirectory = Environment.SystemDirectory;
                info.RedirectStandardOutput = true;
                info.StandardOutputEncoding = Encoding.UTF8;
                using (var process = Process.Start(info))
                {
                    if (!process.WaitForExit(6000))
                    {
                        process.Kill();
                        continue;
                    }
                    string resolved = process.StandardOutput.ReadToEnd().Trim();
                    if (process.ExitCode == 0 && Path.IsPathRooted(resolved) && File.Exists(resolved))
                        return resolved;
                }
            }
            catch (Exception) { continue; }
        }
        throw new InvalidOperationException("Install Python with Tkinter and ensure Python is on PATH.");
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool selfTest = args.Length == 1 && args[0] == "--self-test";
        try
        {
            string script = Path.Combine(Root, "gui.py");
            if (!File.Exists(script))
                throw new FileNotFoundException("gui.py is missing. Keep the launcher in the client folder.");
            string python = FindPython();
            string pythonw = Path.Combine(Path.GetDirectoryName(python), "pythonw.exe");
            if (!selfTest && !File.Exists(pythonw))
                throw new FileNotFoundException("Python's windowed executable is missing. Install Python with Tkinter.");
            using (Process process = Process.Start(StartInfo(selfTest ? python : pythonw,
                "-I \"" + script + "\"" + (selfTest ? " --self-test" : ""))))
            {
                if (selfTest)
                {
                    process.WaitForExit();
                    return process.ExitCode;
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            if (!selfTest)
                MessageBox.Show(error.Message, "MC Headless Client", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
