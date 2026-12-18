using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;

internal sealed class TimerApp : ApplicationContext
{
    private static string Address = "http://127.0.0.1:8427/";
    private readonly Process server;
    private readonly NotifyIcon tray;
    private readonly string edge;
    private readonly string profile;
    private BountyOverlay overlay;
    private bool disposed;
    private System.Windows.Forms.Timer overlayControl;
    private int overlayCommand;
    private string[] selectedPilots = new string[0];
    private System.Windows.Forms.Timer overlayFollow;
    private IntPtr mainWindow;
    private bool mainWindowFound;
    private int mainWindowProcessId;
    private delegate bool WindowVisitor(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowVisitor visitor, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder title, int capacity);

    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--self-test")
        {
            Address = "http://127.0.0.1:18427/";
            Environment.SetEnvironmentVariable("SMARTPACK_DESKTOP_TEST_PORT", "18427");
            try { using (var app = new TimerApp(false)) {} }
            catch (Exception error)
            {
                var log = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "startup-error.log");
                File.WriteAllText(log, error.ToString());
                Environment.ExitCode = 1;
            }
            return;
        }

        var test = args.Length == 1 && args[0] == "--desktop-test";
        if (test)
        {
            Address = "http://127.0.0.1:18427/";
            Environment.SetEnvironmentVariable("SMARTPACK_DESKTOP_TEST_PORT", "18427");
        }
        bool created;
        using (var mutex = new Mutex(true, test ? @"Local\SmartpackTimerDesktopTest" : @"Local\SmartpackTimerDesktop", out created))
        {
            if (!created)
            {
                MessageBox.Show("CrabOS уже запущен. Открой его значок в области уведомлений.", "CrabOS");
                return;
            }

            try
            {
                Application.EnableVisualStyles();
                using (var app = new TimerApp(!test)) app.Run(test);
            }
            catch (Exception error)
            {
                var log = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "startup-error.log");
                try { File.WriteAllText(log, error.ToString()); } catch (IOException) {} catch (UnauthorizedAccessException) {}
                if (test) { Environment.ExitCode = 1; return; }
                MessageBox.Show(error.Message, "CrabOS", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }

    private TimerApp(bool showWindow)
    {
        var folder = AppDomain.CurrentDomain.BaseDirectory;
        edge = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            @"Microsoft\Edge\Application\msedge.exe");
        if (!File.Exists(edge))
            edge = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                @"Microsoft\Edge\Application\msedge.exe");
        if (!File.Exists(edge))
            throw new InvalidOperationException("Для окна CrabOS нужен Microsoft Edge.");
        profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "SmartpackTimer", "EdgeProfile");
        var node = Path.Combine(folder, @"runtime\node.exe");
        if (!File.Exists(node))
            node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe");
        if (!File.Exists(node)) node = "node.exe";
        Environment.SetEnvironmentVariable("CRABOS_DOCUMENTS", Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments));
        server = Process.Start(new ProcessStartInfo(node, "server.mjs")
        {
            WorkingDirectory = folder,
            UseShellExecute = false,
            CreateNoWindow = true
        });
        try
        {
            WaitForServer();
            if (!showWindow) return;
            Open();
            var menu = new ContextMenuStrip();
            menu.Items.Add("Открыть CrabOS", null, (sender, args) => Open());
            var overlayOption = new ToolStripMenuItem("Оверлей для клиента EVE") { CheckOnClick = true };
            overlayOption.CheckedChanged += (sender, args) =>
            {
                if (overlayOption.Checked)
                {
                    if (overlay == null || overlay.IsDisposed)
                    {
                        overlay = new BountyOverlay(Address);
                        overlay.FormClosed += (source, closed) => overlayOption.Checked = false;
                    }
                    overlay.FollowEve(selectedPilots);
                }
                else if (overlay != null) overlay.Hide();
            };
            overlayControl = new System.Windows.Forms.Timer { Interval = 1000 };
            overlayControl.Tick += async (sender, args) =>
            {
                overlayControl.Stop();
                try
                {
                    var request = (HttpWebRequest)WebRequest.Create(Address + "overlay");
                    request.Proxy = null;
                    using (var response = await request.GetResponseAsync())
                    using (var reader = new StreamReader(response.GetResponseStream()))
                    {
                        var state = new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, object>>(await reader.ReadToEndAsync());
                        if (!disposed)
                        {
                            string lang=Convert.ToString(state["lang"]);
                            menu.Items[0].Text=lang=="zh"?"打开 CrabOS":lang=="en"?"Open CrabOS":"Открыть CrabOS";
                            overlayOption.Text=lang=="zh"?"EVE 浮窗":lang=="en"?"EVE overlay":"Оверлей для клиента EVE";
                            menu.Items[2].Text=lang=="zh"?"退出":lang=="en"?"Exit":"Выход";
                            object selected;
                            var names = new System.Collections.Generic.List<string>();
                            if (state.TryGetValue("selected",out selected) && selected is System.Collections.IEnumerable)
                                foreach (var item in (System.Collections.IEnumerable)selected)
                                    if (item is string) names.Add((string)item);
                            selectedPilots = names.ToArray();
                        }
                        object value;
                        if (!disposed && state.TryGetValue("command", out value) && Convert.ToInt32(value) != overlayCommand)
                        {
                            overlayCommand = Convert.ToInt32(value);
                            object enabled; overlayOption.Checked = state.TryGetValue("enabled", out enabled) && Convert.ToBoolean(enabled);
                        }
                    }
                }
                catch (WebException) { }
                finally { if (!disposed) overlayControl.Start(); }
            };
            overlayControl.Start();
            overlayFollow = new System.Windows.Forms.Timer { Interval = 200 };
            overlayFollow.Tick += (sender, args) =>
            {
                if (!TrackMainWindow()) { ExitThread(); return; }
                if (overlayOption.Checked && overlay != null && !overlay.IsDisposed) overlay.FollowEve(selectedPilots);
            };
            overlayFollow.Start();
            menu.Items.Add(overlayOption);
            menu.Items.Add("Выход", null, (sender, args) => ExitThread());
            tray = new NotifyIcon
            {
                Icon = SystemIcons.Application,
                Text = "CrabOS",
                ContextMenuStrip = menu,
                Visible = true
            };
            tray.DoubleClick += (sender, args) => Open();
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    private void Run(bool test)
    {
        if (!test) { Application.Run(this); return; }
        if (!BountyOverlay.CaptionMatches("EVE - Example Pilot",new[] {"Example Pilot"}) ||
             BountyOverlay.CaptionMatches("EVE - pilot10",new[] {"pilot1"}) ||
            !BountyOverlay.CaptionMatches("EVE - Pilot1",new[] {"pilot1"}))
            throw new InvalidOperationException("Ошибка сопоставления имени пилота.");
        overlay = new BountyOverlay(Address);
        overlay.Show();
        mainWindow = overlay.Handle;
        mainWindowFound = true;
        GetWindowThreadProcessId(mainWindow,out mainWindowProcessId);
        if (!TrackMainWindow()) throw new InvalidOperationException("Не обнаружено открытое окно.");
        using (var check = new System.Windows.Forms.Timer { Interval = 500 })
        {
            check.Tick += (sender, args) =>
            {
                check.Stop();
                overlay.Close();
                if (TrackMainWindow()) Environment.ExitCode = 1;
                ExitThread();
            };
            check.Start();
            Application.Run(this);
        }
    }
    private void WaitForServer()
    {
        for (int attempt = 0; attempt < 30; attempt++)
        {
            if (server.HasExited)
                throw new InvalidOperationException("Сервер CrabOS завершился. Проверь Node.js и освободи порт 8427.");
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(Address);
                request.Timeout = 500;
                request.Proxy = null;
                using (var response = request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream()))
                    if (reader.ReadToEnd().Contains("<meta name=\"smartpack-ui-v10\" content=\"10\">")) return;
            }
            catch (WebException) { }
            Thread.Sleep(150);
        }
        throw new TimeoutException("CrabOS не ответил на локальном порту 8427.");
    }

    private string SavedWindowSize()
    {
        try
        {
            var file = Path.Combine(Path.GetDirectoryName(profile), "window.json");
            var values = new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, int>>(File.ReadAllText(file));
            int width, height, x, y;
            if (values != null && values.TryGetValue("width", out width) && values.TryGetValue("height", out height) &&
                width >= 200 && width <= 16000 && height >= 150 && height <= 16000)
            {
                var size = " --window-size=" + width + "," + height;
                if (values.TryGetValue("x",out x) && values.TryGetValue("y",out y) &&
                    Array.Exists(Screen.AllScreens, screen => screen.WorkingArea.IntersectsWith(new Rectangle(x,y,100,50))))
                    size += " --window-position=" + x + "," + y;
                return size;
            }
        }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
        catch (ArgumentException) {}
        catch (InvalidOperationException) {}
        return "";
    }
    private bool HasMainWindow()
    {
        int processId;
        return mainWindow != IntPtr.Zero && IsWindow(mainWindow) &&
            GetWindowThreadProcessId(mainWindow,out processId) != 0 && processId == mainWindowProcessId;
    }

    private bool TrackMainWindow()
    {
        if (mainWindowFound) return HasMainWindow();
        EnumWindows((window,data) =>
        {
            if (!IsWindowVisible(window)) return true;
            var title = new StringBuilder(256);
            GetWindowText(window,title,title.Capacity);
            if (!title.ToString().StartsWith("CrabOS",StringComparison.Ordinal)) return true;
            int processId;
            if (GetWindowThreadProcessId(window,out processId) == 0) return true;
            try
            {
                using (var process = Process.GetProcessById(processId))
                    if (!string.Equals(process.ProcessName,"msedge",StringComparison.OrdinalIgnoreCase)) return true;
            }
            catch (ArgumentException) { return true; }
            catch (InvalidOperationException) { return true; }
            mainWindow = window;
            mainWindowProcessId = processId;
            mainWindowFound = true;
            return false;
        },IntPtr.Zero);
        return true;
    }
    private void Open()
    {
        if (HasMainWindow())
        {
            if (IsIconic(mainWindow)) ShowWindowAsync(mainWindow,9);
            SetForegroundWindow(mainWindow);
            return;
        }
        using (Process.Start(new ProcessStartInfo(edge,
            "--user-data-dir=\"" + profile + "\" --no-first-run --proxy-bypass-list=127.0.0.1 --app=" + Address + SavedWindowSize())
        {
            UseShellExecute = false
        })) {}
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !disposed)
        {
            disposed = true;
            if (overlayControl != null) overlayControl.Dispose();
            if (overlayFollow != null) overlayFollow.Dispose();
            if (tray != null)
            {
                tray.Visible = false;
                if (tray.ContextMenuStrip != null) tray.ContextMenuStrip.Dispose();
                tray.Dispose();
            }
            if (overlay != null) overlay.Dispose();
            if (HasMainWindow()) PostMessage(mainWindow,0x0010,IntPtr.Zero,IntPtr.Zero);
            if (server != null)
            {
                if (!server.HasExited) server.Kill();
                server.Dispose();
            }
        }
        base.Dispose(disposing);
    }
}


internal sealed class BountyOverlay : Form
{
    private readonly System.Windows.Forms.Timer timer;
    private readonly Label labels;
    private readonly string address;
    private string activePilot;
    private System.Collections.Generic.Dictionary<string, object> fleetTick;
    private string total = "—";
    private string plexDeficit = "—";
    private string havenRuns="—", hubRuns="—";
    private static string Runs(System.Collections.Generic.Dictionary<string,object> sites,string key)
    {
        var row=(System.Collections.Generic.Dictionary<string,object>)sites[key];
        return (sites["auto"].Equals(true)?"≈":"") + (row["count"]??"—") + " → " + (row["need"]??"—");
    }
    private string progress = "— / —";
    private string lang="ru", tickText="—", tickAmount="—";
    private double fraction;
    private string Tr(string ru,string en,string zh) { return lang=="zh"?zh:lang=="en"?en:ru; }
    private static string Millions(object amount)
    {
        return amount == null ? "—" : (Convert.ToDouble(amount)/1000000).ToString("0.#",System.Globalization.CultureInfo.InvariantCulture) + "M";
    }
    private bool busy;
    private Point? dragOffset;
    private Point? relativePosition;
    private Point eveOrigin;
    private static readonly string PositionFile = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"SmartpackTimer","overlay-position.txt");
    private int ticks;

    internal BountyOverlay(string address)
    {
        this.address = address;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        Opacity = 0.88;
        BackColor = Color.FromArgb(9, 17, 26);
        ForeColor = Color.White;
        Font = new Font("Segoe UI", 9);
        ClientSize = new Size(285, 122);
        MinimumSize = new Size(255, 110);
        try
        {
            var fields = File.ReadAllText(PositionFile).Split(',');
            int x, y, width, height;
            if (fields.Length == 4 && int.TryParse(fields[0],out x) && int.TryParse(fields[1],out y) &&
                int.TryParse(fields[2],out width) && int.TryParse(fields[3],out height))
            {
                relativePosition = new Point(x,y);
                ClientSize = new Size(Math.Max(245,Math.Min(1200,width)),Math.Max(90,Math.Min(600,height)));
            }
        }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
        StartPosition = FormStartPosition.Manual;
        var area = Screen.FromPoint(Cursor.Position).WorkingArea;
        Location = new Point(Math.Max(area.Left, area.Right - Width - 20), area.Top + 35);
        labels = new Label { Dock = DockStyle.Fill };
        labels.Paint += PaintStats;
        labels.Resize += (sender,args)=>labels.Invalidate();
        Controls.Add(labels);
        var grip = new Label
        {
            AutoSize = false,
            Size = new Size(14, 14),
            Location = new Point(ClientSize.Width-14, ClientSize.Height-14),
            Anchor = AnchorStyles.Right | AnchorStyles.Bottom,
            Text = "◢",
            TextAlign = ContentAlignment.BottomRight,
            Cursor = Cursors.SizeNWSE
        };
        Controls.Add(grip);
        grip.BringToFront();
        Point resizeStart = Point.Empty;
        Size resizeSize = Size.Empty;
        grip.MouseDown += (sender, args) =>
        {
            if (args.Button != MouseButtons.Left) return;
            resizeStart = Cursor.Position;
            resizeSize = ClientSize;
            grip.Capture = true;
        };
        grip.MouseMove += (sender, args) =>
        {
            if (!grip.Capture || args.Button != MouseButtons.Left) return;
            var resizeArea = Screen.FromControl(this).WorkingArea;
            ClientSize = new Size(
                Math.Max(MinimumSize.Width, Math.Min(resizeArea.Width, resizeSize.Width+Cursor.Position.X-resizeStart.X)),
                Math.Max(MinimumSize.Height, Math.Min(resizeArea.Height, resizeSize.Height+Cursor.Position.Y-resizeStart.Y)));
        };
        grip.MouseUp += (sender, args) => { grip.Capture = false; SavePosition(); };
        var menu = new ContextMenuStrip();
        menu.Items.Add("Выключить оверлей", null, (sender, args) => Close());
        ContextMenuStrip = menu;
        labels.ContextMenuStrip = menu;
        labels.MouseDown += (sender, args) =>
        {
            if (args.Button == MouseButtons.Left) dragOffset = new Point(Cursor.Position.X - Left, Cursor.Position.Y - Top);
        };
        labels.MouseMove += (sender, args) =>
        {
            if (dragOffset.HasValue && args.Button == MouseButtons.Left)
                Location = new Point(Cursor.Position.X - dragOffset.Value.X, Cursor.Position.Y - dragOffset.Value.Y);
        };
        labels.MouseUp += (sender, args) =>
        {
            if (dragOffset.HasValue) relativePosition = new Point(Left-eveOrigin.X, Top-eveOrigin.Y);
            dragOffset = null;
            SavePosition();
        };
        timer = new System.Windows.Forms.Timer { Interval = 1000 };
        timer.Tick += async (sender, args) =>
        {
            if (!Visible) return;
            DrawValues();
            if (++ticks % 3 == 0) await LoadValues();
        };
        VisibleChanged += async (sender, args) =>
        {
            timer.Enabled = Visible;
            if (Visible) { DrawValues(); await LoadValues(); }
        };
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowRect { internal int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr window, out WindowRect bounds);

    private void SavePosition()
    {
        var offset = relativePosition ?? new Point(Left-eveOrigin.X,Top-eveOrigin.Y);
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(PositionFile));
            File.WriteAllText(PositionFile,string.Join(",",offset.X,offset.Y,Width,Height));
        }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
    }

    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    internal static bool TryGetActiveEve(out IntPtr window, out int processId)
    {
        window = GetForegroundWindow();
        processId = 0;
        return window != IntPtr.Zero && GetWindowThreadProcessId(window,out processId) != 0 && IsEve(processId);
    }
    protected override bool ShowWithoutActivation { get { return true; } }

    internal void FollowEve(string[] selectedPilots)
    {
        var window = GetForegroundWindow();
        if (selectedPilots.Length > 0 && Visible && window == Handle) return;
        int processId;
        WindowRect bounds;
        if (selectedPilots.Length == 0 || !TryGetActiveEve(out window,out processId) || (activePilot = FindWindowPilot(window,selectedPilots)) == null || !GetWindowRect(window,out bounds))
        {
            if (Visible) Hide();
            return;
        }
        eveOrigin = new Point(bounds.Left, bounds.Top);
        if (!dragOffset.HasValue)
        {
            var offset = relativePosition ?? new Point(bounds.Right-bounds.Left-Width-18, 35);
            var position = new Point(bounds.Left+Math.Max(0, Math.Min(offset.X,bounds.Right-bounds.Left-Width)),
                bounds.Top+Math.Max(0, Math.Min(offset.Y,bounds.Bottom-bounds.Top-Height)));
            if (Location != position) Location = position;
        }
        if (!Visible) Show();
        DrawValues();
        // Keep the panel above the selected client without moving keyboard focus.
        SetWindowPos(Handle,new IntPtr(-1),0,0,0,0,0x0013);
    }

    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window,StringBuilder title,int capacity);

    private static string FindWindowPilot(IntPtr window, string[] selectedPilots)
    {
        var title = new StringBuilder(512);
        if (GetWindowText(window,title,title.Capacity) == 0) return null;
        return FindCaptionPilot(title.ToString(), selectedPilots);
    }

    internal static bool CaptionMatches(string title, string[] selectedPilots)
    {
        return FindCaptionPilot(title, selectedPilots) != null;
    }

    private static string FindCaptionPilot(string title, string[] selectedPilots)
    {
        foreach (var pilot in selectedPilots)
        {
            if (string.IsNullOrWhiteSpace(pilot)) continue;
            var exact = @"(?<![\p{L}\p{N}_])" + Regex.Escape(pilot) + @"(?![\p{L}\p{N}_])";
            if (Regex.IsMatch(title,exact,RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return pilot;
        }
        return null;
    }
    private static bool IsEve(int processId)
    {
        try
        {
            using (var process = Process.GetProcessById(processId))
                return string.Equals(process.ProcessName, "exefile", StringComparison.OrdinalIgnoreCase);
        }
        catch (ArgumentException) { return false; }
        catch (InvalidOperationException) { return false; }
        catch (System.ComponentModel.Win32Exception) { return false; }
    }
    private async System.Threading.Tasks.Task LoadValues()
    {
        if (busy) return;
        busy = true;
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(address + "overlay");
            request.Proxy = null;
            using (var response = await request.GetResponseAsync())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var values = new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, object>>(await reader.ReadToEndAsync());
                lang=Convert.ToString(values["lang"]);
                object rawSites;
                if(values.TryGetValue("sites",out rawSites)){
                    var sites=(System.Collections.Generic.Dictionary<string,object>)rawSites;
                    havenRuns=Runs(sites,"h");
                    hubRuns=Runs(sites,"f");
                }
                ContextMenuStrip.Items[0].Text=Tr("Выключить оверлей","Hide overlay","关闭浮窗");
                object payoutValues, totalValue, hasData;
                fleetTick = values.TryGetValue("fleetTick",out payoutValues) ?
                    payoutValues as System.Collections.Generic.Dictionary<string, object> : null;
                total = values.TryGetValue("hasData", out hasData) && Convert.ToBoolean(hasData) && values.TryGetValue("total", out totalValue)
                    ? Millions(totalValue) : "—";
                object plan;
                plexDeficit = "—";
                progress = "— / —";
                fraction=0;
                labels.ForeColor = Color.White;
                if (values.TryGetValue("plex", out plan))
                {
                    var plex = (System.Collections.Generic.Dictionary<string, object>)plan;
                    object surplus;
                    object deficit;
                    if (plex.TryGetValue("deficit",out deficit)) plexDeficit = Millions(deficit);
                    string balance = Millions(plex["remaining"]);
                    if (plex.TryGetValue("surplus",out surplus) && Convert.ToDouble(surplus)>0)
                        balance = "+" + (Convert.ToDouble(surplus)<50000 ? Convert.ToDouble(surplus).ToString("N0") + " ISK" : Millions(surplus));
                    progress = Millions(plex["earned"]) + " / " + balance;
                    if (plex["goal"] != null)
                    {
                        double goal = Convert.ToDouble(plex["goal"]);
                        double ratio = goal <= 0 ? 1 : Math.Min(1,Convert.ToDouble(plex["earned"])/goal);
                        fraction=ratio;
                        labels.ForeColor = Color.FromArgb(255-(int)(155*Math.Max(0,ratio*2-1)),
                            100+(int)(155*Math.Min(1,ratio*2)),100);
                    }
                }
                object countValue, connectedValue;
                if (values.TryGetValue("balanceCount",out countValue) &&
                    values.TryGetValue("balanceConnected",out connectedValue) &&
                    Convert.ToInt32(countValue) > 0 && Convert.ToInt32(countValue) < Convert.ToInt32(connectedValue))
                    total += " (" + countValue + "/" + connectedValue + ")";
            }
        }
        catch (WebException)
        {
            // Keep the last known deadline through temporary connection errors.
            total = "—";
            plexDeficit = "—";
        }
        finally { busy = false; if (!IsDisposed) DrawValues(); }
    }

    private void DrawValues()
    {
        long next = 0;
        string payout = "—";
        if (fleetTick != null)
        {
            object value;
            if (fleetTick.TryGetValue("next",out value)) next = Convert.ToInt64(value);
            if (fleetTick.TryGetValue("last",out value))
                payout = Millions(value);
        }
        tickText = Countdown(next, (long)(DateTime.UtcNow-new DateTime(1970,1,1)).TotalMilliseconds);
        tickAmount=payout;
        labels.Invalidate();
    }

    internal static string Countdown(long next,long now)
    {
        if(next<=0) return "—";
        long ms=next-now;
        if(ms<=0) ms=1200000L+ms%1200000L;
        return "≈ "+TimeSpan.FromSeconds(Math.Ceiling(ms/1000.0)).ToString(@"mm\:ss");
    }

    internal static float RowSize(Graphics g,int w,int h,string left,string right)
    {
        var flags=TextFormatFlags.NoPadding|TextFormatFlags.SingleLine;
        float px=Math.Min(19f,h*.69f);
        while(px>5f){
            using(var f=new Font("Segoe UI",px,FontStyle.Regular,GraphicsUnit.Pixel)){
                int width=TextRenderer.MeasureText(g,left,f,Size.Empty,flags).Width+
                    TextRenderer.MeasureText(g,right,f,Size.Empty,flags).Width;
                if(width+8<=w) return px;
            }
            px-=.5f;
        }
        return 5f;
    }

    private void PaintStats(object sender, PaintEventArgs e)
    {
        int w=labels.Width-24, h=(labels.Height-8)/5;
        var mint=Color.FromArgb(99,237,205);
        var muted=Color.FromArgb(172,196,215);
        Action<int,string,string,Color,Color> row=(i,left,right,lc,rc)=>{
            var flags=TextFormatFlags.VerticalCenter|TextFormatFlags.NoPadding|TextFormatFlags.SingleLine;
            var bounds=new Rectangle(9,3+i*h,w,h);
            using(var font=new Font("Segoe UI",RowSize(e.Graphics,w,h,left,right),FontStyle.Regular,GraphicsUnit.Pixel)){
                TextRenderer.DrawText(e.Graphics,left,font,bounds,lc,flags);
                TextRenderer.DrawText(e.Graphics,right,font,bounds,rc,flags|TextFormatFlags.Right);
            }
        };
        row(0,Tr("До тика ","Next ","下轮 ")+tickText,Tr("Тик ","Tick ","本轮 ")+tickAmount,mint,Color.White);
        row(1,Tr("Доход / остаток","Earned / left","收入 / 剩余"),progress,muted,labels.ForeColor);
        row(2,Tr("Кошельки","Wallets","钱包"),total,muted,Color.White);
        row(3,Tr("До PLEX, ISK","PLEX gap, ISK","PLEX 缺口 ISK"),plexDeficit,muted,mint);
        row(4,Tr("Гав. ","Hvn ","避难 ")+havenRuns,Tr("Тайн. ","Hub ","集会 ")+hubRuns,mint,mint);
        using(var brush=new SolidBrush(mint))
            e.Graphics.FillRectangle(brush,0,labels.Height-3,(int)(w*fraction),3);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            if (timer != null) timer.Dispose();
            if (ContextMenuStrip != null) ContextMenuStrip.Dispose();
        }
        base.Dispose(disposing);
    }
}
