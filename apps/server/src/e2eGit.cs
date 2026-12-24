using System; using System.Diagnostics; using System.IO; using System.Threading;
class G { static Thread Pump(Stream a, Stream b) { var t = new Thread(() => { try { a.CopyTo(b); b.Flush(); } catch { } }); t.IsBackground = true; t.Start(); return t; }
 static int Main(string[] a) { string c = Environment.CommandLine; int i = c.StartsWith("\"") ? c.IndexOf('"', 1) + 1 : c.IndexOf(' '); if (i < 0) i = c.Length; string rest = c.Substring(i).TrimStart();
  if (rest.Contains("restore --source") && File.Exists(@"C:\lab\slow")) { File.AppendAllText(@"C:\lab\slowed", rest + "\n"); Thread.Sleep(7000); }
  var s = new ProcessStartInfo(@"C:\Program Files\Git\mingw64\bin\realgit.exe", rest); s.UseShellExecute = false; s.CreateNoWindow = true; s.RedirectStandardOutput = true; s.RedirectStandardError = true; var p = Process.Start(s);
  var err = Pump(p.StandardError.BaseStream, Console.OpenStandardError()); var o = Pump(p.StandardOutput.BaseStream, Console.OpenStandardOutput()); p.WaitForExit(); o.Join(5000); err.Join(5000); return p.ExitCode; } }
