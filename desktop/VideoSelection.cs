using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace FrameRefine;

// Global shortcuts explicitly target one foreground client area. Nothing
// follows focus to the next app and no pixels are retained on disk.
sealed class VideoSelection : NativeWindow, IDisposable
{
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hwnd,int id,uint mods,uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hwnd,int id);
    readonly Coordinator owner;
    PlayerTarget? target;
    RegionPicker? picker;
    readonly bool box,window;
    public VideoSelection(Coordinator coordinator)
    {
        owner=coordinator;
        CreateHandle(new CreateParams {Parent=new IntPtr(-3)});
        box=RegisterHotKey(Handle,1,0x4003,(uint)Keys.F9);
        window=RegisterHotKey(Handle,2,0x4003,(uint)Keys.F10);
        owner.CaptureHint=box && window?
            "Ctrl + Alt + F9   Select video area      ·      Ctrl + Alt + F10   Entire window      ·      Repeat to stop":
            (box?"Ctrl + Alt + F9   Select video area   ·   Repeat to stop":
            window?"Ctrl + Alt + F10   Entire window   ·   Repeat to stop":"Video shortcuts are in use by another app.");
    }
    public PlayerTarget? Current
    {
        get{
            if(target!=null && (!target.Foreground || !owner.PowerAllowed || !owner.Settings.Players))target=null;
            return target;
        }
    }
    [StructLayout(LayoutKind.Sequential)]
    struct GuiInfo {
        public int size,flags;
        public IntPtr active,focus,capture,menu,move,caret;
        public Rectangle caretRect;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint id,ref GuiInfo info);
    static bool InPlayer(PlayerTarget? player)
    {
        var gui=new GuiInfo { size=Marshal.SizeOf<GuiInfo>() };
        return player?.Foreground==true && GetGUIThreadInfo(0,ref gui) && gui.caret==IntPtr.Zero && gui.menu==IntPtr.Zero;
    }
    PlayerTarget? focused;
    bool xRegistered,fRegistered,pairRegistered;
    public void UpdateFocus(PlayerTarget? player)
    {
        focused=player;
        if(InPlayer(player) || owner.BrowserShortcut){
            if(!pairRegistered)pairRegistered=RegisterHotKey(Handle,5,0x4005,(uint)Keys.S);
        }else if(pairRegistered){
            UnregisterHotKey(Handle,5);
            pairRegistered=false;
        }
        if(InPlayer(player)){
            if(!xRegistered)xRegistered=RegisterHotKey(Handle,3,0x4006,(uint)Keys.X);
            if(!fRegistered)fRegistered=RegisterHotKey(Handle,4,0x4006,(uint)Keys.F);
        }else{
            if(xRegistered)UnregisterHotKey(Handle,3);
            if(fRegistered)UnregisterHotKey(Handle,4);
            xRegistered=fRegistered=false;
        }
    }
    protected override void WndProc(ref System.Windows.Forms.Message m)
    {
        if(m.Msg!=0x312){base.WndProc(ref m);return;}
        try{
            if((int)m.WParam==5){if(InPlayer(focused) || owner.BrowserShortcut)owner.TogglePair();return;}
            if((int)m.WParam is 3 or 4){
                if(InPlayer(focused))owner.Toggle((int)m.WParam==4);
                return;
            }
            if(picker!=null){picker.Close();return;}
            if(Current!=null){target=null;return;}
            if(!owner.Enabled || !owner.Settings.Players)return;
            var active=PlayerTarget.WindowTarget();
            if(active==null)return;
            if((int)m.WParam==2){target=active;return;}
            var select=new RegionPicker(active.Video);
            picker=select;
            select.FormClosed+=(_,_)=>{
                picker=null;
                if(select.Result is Rectangle crop)target=active with {Video=crop};
            };
            select.Show();
            select.Activate();
        }catch(Exception e){Players.Trace(e.Message);}
    }
    public void Dispose()
    {
        UpdateFocus(null);
        if(pairRegistered)UnregisterHotKey(Handle,5);
        picker?.Close();
        if(box)UnregisterHotKey(Handle,1);
        if(window)UnregisterHotKey(Handle,2);
        DestroyHandle();
    }

    sealed class RegionPicker : Form
    {
        Point start;
        Rectangle selection;
        bool drawing;
        public Rectangle? Result {get;private set;}
        public RegionPicker(Rectangle bounds)
        {
            FormBorderStyle=FormBorderStyle.None;
            StartPosition=FormStartPosition.Manual;
            ShowInTaskbar=false;
            AutoScaleMode=AutoScaleMode.None;
            TopMost=true;
            Bounds=bounds;
            BackColor=Color.FromArgb(5,12,22);
            Opacity=.52;
            DoubleBuffered=true;
            Cursor=Cursors.Cross;
            KeyDown+=(_,e)=>{if(e.KeyCode==Keys.Escape)Close();};
            Deactivate+=(_,_)=>Close();
            MouseDown+=(_,e)=>{
                if(e.Button!=MouseButtons.Left){Close();return;}
                start=e.Location;
                drawing=true;
                Capture=true;
            };
            MouseMove+=(_,e)=>{if(drawing)UpdateBox(e.Location);};
            MouseUp+=(_,e)=>{
                if(!drawing)return;
                UpdateBox(e.Location);
                drawing=false;
                Capture=false;
                if(selection.Width>=100 && selection.Height>=64)
                    Result=RectangleToScreen(selection);
                Close();
            };
        }
        void UpdateBox(Point end)
        {
            selection=Rectangle.FromLTRB(Math.Min(start.X,end.X),Math.Min(start.Y,end.Y),
                Math.Max(start.X,end.X),Math.Max(start.Y,end.Y));
            selection.Intersect(ClientRectangle);
            Invalidate();
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using var pen=new Pen(Color.Aquamarine,4);
            if(drawing)e.Graphics.DrawRectangle(pen,selection);
            using var font=new Font("Segoe UI",14,FontStyle.Bold);
            e.Graphics.DrawString("FrameRefine    /    Drag over the video    ·    Esc to cancel",font,Brushes.White,20,20);
        }
    }
}
