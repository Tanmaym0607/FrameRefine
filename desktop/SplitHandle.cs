using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace FrameRefine;

// The drag button of the split preview. The enhanced picture lets clicks through
// to the player, so this small window sits above it. It never takes focus.
sealed class SplitHandle : Form
{
    readonly Coordinator owner;
    Rectangle video;
    bool dragging;
    double at;
    // The position under the mouse, before it is saved.
    public double? Dragged=>dragging?at:null;
    public SplitHandle(Coordinator coordinator)
    {
        owner=coordinator;
        FormBorderStyle=FormBorderStyle.None;
        ShowInTaskbar=false;
        StartPosition=FormStartPosition.Manual;
        AutoScaleMode=AutoScaleMode.None;
        BackColor=Color.FromArgb(23,25,35);
        Cursor=Cursors.SizeWE;
        DoubleBuffered=true;
        TopMost=true;
        AccessibleName="Drag to compare original and enhanced video";
    }
    protected override bool ShowWithoutActivation=>true;
    protected override CreateParams CreateParams {
        get {
            var cp=base.CreateParams;
            // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST
            cp.ExStyle|=0x08000088;
            return cp;
        }
    }
    public void Follow(Rectangle bounds)
    {
        video=bounds;
        if(!dragging)Place(owner.SplitAt);
        if(!Visible)Show();
    }
    void Place(double split)
    {
        double scale=Math.Max(1,DeviceDpi/96.0);
        var size=new Size((int)(40*scale),(int)(32*scale));
        int x=video.Left+(int)Math.Round(video.Width*split/100.0)-size.Width/2;
        x=Math.Clamp(x,video.Left,Math.Max(video.Left,video.Right-size.Width));
        var next=new Rectangle(x,video.Top+(video.Height-size.Height)/2,size.Width,size.Height);
        if(next==Bounds)return;
        if(next.Size!=Size || Region==null){
            using var shape=Pill(new Rectangle(Point.Empty,size));
            Region=new Region(shape);
        }
        Bounds=next;
    }
    static GraphicsPath Pill(RectangleF r)
    {
        var path=new GraphicsPath();
        path.AddArc(r.X,r.Y,r.Height,r.Height,90,180);
        path.AddArc(r.Right-r.Height,r.Y,r.Height,r.Height,270,180);
        path.CloseFigure();
        return path;
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        var g=e.Graphics;
        g.SmoothingMode=SmoothingMode.AntiAlias;
        float s=Height/32f;
        using var line=new Pen(Color.FromArgb(140,251,224),2*s);
        using var edge=Pill(new RectangleF(s,s,Width-2*s-1,Height-2*s-1));
        g.DrawPath(line,edge);
        using var arrow=new Pen(Color.White,2*s){StartCap=LineCap.Round,EndCap=LineCap.Round};
        float y=Height/2f,l=11*s,r=Width-11*s,d=4*s;
        g.DrawLine(arrow,l,y,r,y);
        g.DrawLines(arrow,[new PointF(l+d,y-d),new PointF(l,y),new PointF(l+d,y+d)]);
        g.DrawLines(arrow,[new PointF(r-d,y-d),new PointF(r,y),new PointF(r-d,y+d)]);
    }
    protected override void OnMouseDown(MouseEventArgs e)
    {
        if(e.Button!=MouseButtons.Left)return;
        at=owner.SplitAt;
        dragging=Capture=true;
    }
    protected override void OnMouseMove(MouseEventArgs e)
    {
        if(!dragging || video.Width<1)return;
        // Move the line on the picture at once. Settings are saved on release.
        at=At();
        Place(at);
        owner.DragSplit(at,false);
    }
    double At()=>Math.Clamp(100.0*(MousePosition.X-video.Left)/video.Width,1,99);
    protected override void OnMouseUp(MouseEventArgs e)
    {
        if(!dragging)return;
        dragging=Capture=false;
        owner.DragSplit(At(),true);
    }
    // The picture can move away during a drag. Keep the chosen position.
    protected override void Dispose(bool disposing)
    {
        if(disposing && dragging){dragging=false;owner.DragSplit(at,true);}
        base.Dispose(disposing);
    }
    protected override void OnMouseCaptureChanged(EventArgs e){if(!Capture)dragging=false;base.OnMouseCaptureChanged(e);}
    protected override void WndProc(ref System.Windows.Forms.Message m)
    {
        // WM_MOUSEACTIVATE: keep the video window active.
        if(m.Msg==0x21){m.Result=3;return;}
        base.WndProc(ref m);
    }
}
