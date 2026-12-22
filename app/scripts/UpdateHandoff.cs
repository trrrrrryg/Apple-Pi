using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Windows.Forms;

internal static class UpdateHandoff {
    [STAThread]
    static int Main(string[] args) {
        if (args.Length != 4 || (args[3] != "now" && args[3] != "later")) return 2;
        try {
            int pid = int.Parse(args[0]);
            try {
                using (Process parent = Process.GetProcessById(pid)) parent.WaitForExit();
            } catch (ArgumentException) { /* Already exited. */ }
            string file = Path.GetFullPath(args[1]);
            using (FileStream input = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (SHA256 hash = SHA256.Create()) {
                string digest = BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "");
                if (!String.Equals(digest, args[2], StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException();
                string flags = args[3] == "now" ? "--updated --force-run" : "--updated";
                Process.Start(new ProcessStartInfo(file, flags) {
                    WorkingDirectory = Path.GetDirectoryName(file), UseShellExecute = true
                });
            }
            return 0;
        } catch (Exception) {
            MessageBox.Show("更新安装包无效或无法启动，请重新打开苹果Pi并下载更新。", "苹果Pi",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
