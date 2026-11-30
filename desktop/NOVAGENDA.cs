using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyTitle("NOVAGENDA")]
[assembly: System.Reflection.AssemblyDescription("NOVAGENDA — escritorio")]
[assembly: System.Reflection.AssemblyCompany("NOVAGENDA")]
[assembly: System.Reflection.AssemblyProduct("NOVAGENDA")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]

internal static class Program
{
    private static string Root;
    private static string BaseUrl = "http://127.0.0.1:3000";
    private static Process Server;
    private static Form Window;
    private static WebView2 Browser;
    private static ToolStripStatusLabel Status;

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
        BaseUrl = ReadUrl();
        StartServerIfLocal();
        BuildWindow();
        Application.Run(Window);
    }

    private static string ReadUrl()
    {
        try
        {
            var file = Path.Combine(Root, "novagenda.url");
            if (!File.Exists(file)) return "http://127.0.0.1:3000";
            foreach (var raw in File.ReadAllLines(file))
            {
                var line = raw.Trim();
                if (line.Length > 0 && !line.StartsWith("#")) return line.TrimEnd('/');
            }
        }
        catch { }
        return "http://127.0.0.1:3000";
    }

    private static bool Health()
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(BaseUrl + "/api/health");
            req.Timeout = 1500;
            using (var res = (HttpWebResponse)req.GetResponse())
                return (int)res.StatusCode == 200;
        }
        catch { return false; }
    }

    private static void StartServerIfLocal()
    {
        if (!BaseUrl.Contains("127.0.0.1") && !BaseUrl.Contains("localhost")) return;
        if (Health()) return;
        try
        {
            var node = "node";
            var info = new ProcessStartInfo(node, "start.mjs --no-open")
            {
                WorkingDirectory = Root,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            Server = Process.Start(info);
            for (var i = 0; i < 40 && !Health(); i++) Thread.Sleep(500);
        }
        catch { }
    }

    private static void BuildWindow()
    {
        Window = new Form
        {
            Text = "NOVAGENDA",
            Width = 1440,
            Height = 920,
            MinimumSize = new Size(900, 600),
            StartPosition = FormStartPosition.CenterScreen,
            BackColor = Color.FromArgb(4, 16, 31),
            KeyPreview = true
        };
        try
        {
            var icon = Path.Combine(Root, "public", "assets", "novagenda.ico");
            if (File.Exists(icon)) Window.Icon = new Icon(icon);
        }
        catch { }

        var bar = new ToolStrip
        {
            GripStyle = ToolStripGripStyle.Hidden,
            BackColor = Color.FromArgb(8, 27, 49),
            ForeColor = Color.FromArgb(238, 245, 255),
            Padding = new Padding(8, 3, 8, 3),
            Renderer = new ToolStripProfessionalRenderer(new DarkColors())
        };
        var reload = new ToolStripButton("⟳  Recargar") { ForeColor = Color.FromArgb(238, 245, 255), Alignment = ToolStripItemAlignment.Left };
        reload.Click += delegate { if (Browser != null && Browser.CoreWebView2 != null) Browser.CoreWebView2.Reload(); };
        var external = new ToolStripButton("Abrir en navegador") { ForeColor = Color.FromArgb(238, 245, 255), Alignment = ToolStripItemAlignment.Right };
        external.Click += delegate { OpenExternal(BaseUrl); };
        var status = new ToolStripStatusLabel("Conectando…") { ForeColor = Color.FromArgb(182, 200, 226), Spring = true, TextAlign = ContentAlignment.MiddleRight };
        Status = status;
        bar.Items.Add(reload);
        bar.Items.Add(new ToolStripSeparator());
        bar.Items.Add(status);
        bar.Items.Add(external);

        Browser = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(4, 16, 31) };
        Window.Controls.Add(Browser);
        Window.Controls.Add(bar);

        Window.Shown += async delegate
        {
            try
            {
                var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NOVAGENDA", "WebView2");
                Directory.CreateDirectory(data);
                var env = await CoreWebView2Environment.CreateAsync(null, data);
                await Browser.EnsureCoreWebView2Async(env);
                Browser.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
                Browser.CoreWebView2.Settings.IsStatusBarEnabled = false;
                Browser.CoreWebView2.NavigationStarting += delegate (object sender, CoreWebView2NavigationStartingEventArgs e)
                {
                    if (e.Uri.StartsWith("https://accounts.google.com/", StringComparison.OrdinalIgnoreCase))
                    {
                        // Google bloquea OAuth dentro de WebView2: se abre en el navegador del sistema.
                        e.Cancel = true;
                        OpenExternal(e.Uri);
                    }
                };
                Browser.CoreWebView2.NavigationCompleted += delegate
                {
                    Status.Text = "Conectado · " + BaseUrl;
                };
                Browser.CoreWebView2.Navigate(BaseUrl);
            }
            catch (Exception ex)
            {
                Status.Text = "Error WebView2: " + ex.Message;
                MessageBox.Show("No se pudo iniciar WebView2.\n\n" + ex.Message, "NOVAGENDA", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        };
        Window.KeyDown += delegate (object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.F5 && Browser != null && Browser.CoreWebView2 != null) Browser.CoreWebView2.Reload();
            if (e.Control && e.KeyCode == Keys.R && Browser != null && Browser.CoreWebView2 != null) Browser.CoreWebView2.Reload();
        };
        Window.FormClosed += delegate { try { if (Server != null) Server.Kill(); } catch { } };
    }

    private static void OpenExternal(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    private sealed class DarkColors : ProfessionalColorTable
    {
        public override Color ToolStripDropDownBackground { get { return Color.FromArgb(8, 27, 49); } }
        public override Color MenuItemSelected { get { return Color.FromArgb(31, 111, 243); } }
        public override Color ButtonSelectedHighlight { get { return Color.FromArgb(31, 111, 243); } }
        public override Color ButtonSelectedBorder { get { return Color.FromArgb(31, 111, 243); } }
        public override Color ToolStripBorder { get { return Color.FromArgb(20, 55, 90); } }
        public override Color ToolStripGradientBegin { get { return Color.FromArgb(8, 27, 49); } }
        public override Color ToolStripGradientMiddle { get { return Color.FromArgb(8, 27, 49); } }
        public override Color ToolStripGradientEnd { get { return Color.FromArgb(8, 27, 49); } }
    }
}

