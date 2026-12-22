using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace FrameRefine;

// A short message near the top of the window in front, so the shortcut always
// answers. Clicks pass through and focus stays where it is.
sealed class Toast : Form
{
    static Toast? current;
    readonly string text;
    readonly Timer timer=new(){Interval=1800};
    readonly Font font;
    public static void Say(string text,Rectangle window)
    {
        current?.Close();
        current=new Toast(text,window);
        current.Show();
    }
    Toast(string message,Rectangle window)
    {
        text=message;
        FormBorderStyle=FormBorderStyle.None;
        ShowInTaskbar=false;
        StartPosition=FormStartPosition.Manual;
        AutoScaleMode=AutoScaleMode.None;
        BackColor=Color.FromArgb(18,22,31);
        DoubleBuffered=true;
        Opacity=.93;
        font=new Font("Segoe UI",11,FontStyle.Bold);
        var size=TextRenderer.MeasureText(text,font);
        size=new Size(size.Width+size.Height*2,size.Height*2);
        Bounds=new Rectangle(window.Left+(window.Width-size.Width)/2,window.Top+size.Height*2,size.Width,size.Height);
        using var shape=new GraphicsPath();
        shape.AddArc(0,0,size.Height,size.Height,90,180);
        shape.AddArc(size.Width-size.Height,0,size.Height,size.Height,270,180);
        shape.CloseFigure();
        Region=new Region(shape);
        timer.Tick+=(_,_)=>Close();
        timer.Start();
    }
    protected override bool ShowWithoutActivation=>true;
    protected override CreateParams CreateParams {
        get {
            var cp=base.CreateParams;
            // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOPMOST
            cp.ExStyle|=0x080800A8;
            return cp;
        }
    }
    protected override void OnPaint(PaintEventArgs e)=>
        TextRenderer.DrawText(e.Graphics,text,font,ClientRectangle,Color.White,TextFormatFlags.HorizontalCenter|TextFormatFlags.VerticalCenter);
    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        if(current==this)current=null;
        base.OnFormClosed(e);
    }
    protected override void Dispose(bool disposing)
    {
        if(disposing){timer.Dispose();font.Dispose();}
        base.Dispose(disposing);
    }
}
