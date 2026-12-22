using System;
using System.Collections.Generic;
using System.Drawing;
using System.Numerics;

namespace FrameRefine;

// What the selected video looked like and where it was. It outlives a change of
// the window size, so entering or leaving fullscreen keeps the same video, also
// when it is paused. A small brightness grid, never saved.
sealed class VideoMemory
{
    internal const int Columns=32,Lines=18;
    internal byte[]? Look;
    internal double Shape;
    internal readonly Dictionary<Size,Rectangle> Places=new();
    long seen;
    internal void Touch()=>seen=Environment.TickCount64;
    internal bool Fresh=>Look!=null && Environment.TickCount64-seen<10000;
    internal void Forget(){Look=null;Places.Clear();}
}

// Finds a playing video in a browser window from its pixels alone. A page is
// bit-for-bit still between frames, so repeated change marks moving pictures.
// The rectangle then snaps to the step between the picture and the page. A
// slightly wrong rectangle is harmless: the same pixels return to the same place.
sealed unsafe class VideoLocator
{
    const int Cell=8, Block=16, History=12;
    int width,height,cols,rows,ticks,stable,idle;
    // Sides that end at a real step or the window. Quality 2 is a player shape
    // with four such sides, 1 is likely, 0 is rejected.
    int sure,quality,shownQuality;
    long hurry;
    Rectangle? outline;
    int outlineTick;
    // Shift+Alt+S: accept the first likely rectangle.
    public void Hurry()=>hurry=Environment.TickCount64+3000;
    byte[] previous=[];
    ushort[] bits=[];
    Rectangle candidate;
    byte* data;
    int pitch;
    byte[] ring=[];
    // The rectangle comes from the black bars of a fullscreen video.
    bool barred;
    int broken;
    public Rectangle? Current {get;private set;}

    public VideoMemory? Memory;
    // Checks left to look for the remembered video.
    int carry,shownFor;
    public string Reason {get;private set;}="";

    public void Reset(){width=0;Current=null;}

    // BGRA pixels. Green stands in for brightness.
    int Luma(int x,int y)=>data[(long)y*pitch+x*4+1];

    public Rectangle? Update(IntPtr pixels,int rowPitch,int w,int h,bool playing,bool screen=false)
    {
        data=(byte*)pixels;pitch=rowPitch;
        if(w!=width || h!=height){
            width=w;height=h;cols=w/Cell;rows=h/Cell;ticks=stable=idle=0;
            previous=new byte[cols*rows*2];bits=new ushort[cols*rows];
            Current=null;candidate=default;outline=null;outlineTick=0;barred=false;broken=0;
            carry=Memory?.Fresh==true?40:0;Reason="size";
        }
        if(cols<20 || rows<12)return Current=null;
        bool inside=false;
        for(int y=0,i=0;y<rows;y++)for(int x=0;x<cols;x++,i++){
            byte a=(byte)Luma(x*Cell+2,y*Cell+3),b=(byte)Luma(x*Cell+6,y*Cell+7);
            bool changed=ticks>0 && (a!=previous[2*i] || b!=previous[2*i+1]);
            previous[2*i]=a;previous[2*i+1]=b;
            bits[i]=(ushort)((bits[i]<<1 | (changed?1:0)) & ((1<<History)-1));
            if(changed && Current is {} v && v.Contains(x*Cell+4,y*Cell+4))inside=true;
        }
        ticks++;
        bool fast=Environment.TickCount64<hurry;
        if(Current==null && carry>0){
            carry--;
            if(Recall(screen) is {} back && (screen || !Whole(back))){
                stable=Near(back,candidate,3)?stable+1:0;
                candidate=back;
                if(stable>=1){
                    quality=2;Publish(back,"remembered");
                    barred=screen && Middle(back) && Bars(back);
                }
                return Current;
            }
        }
        // The browser covers the monitor. Bars around the picture give its
        // place at once, whatever the player draws over it.
        if(screen){
            if(barred && Current is {} kept){
                idle=inside?0:idle+1;
                broken=Bars(kept)?0:broken+1;
                if(broken>=2){Restart("bars gone");return null;}
                if(!playing && idle>250){Memory?.Forget();Restart("still");return null;}
                if(broken==0)Remember(kept);
                return Current;
            }
            // The remembered shape goes first. A dark scene can look narrower.
            if(Centred() is {} centred && (carry<=30 || Alike(centred.Size)) && (playing || fast || Moves(centred))){
                stable=Near(centred,candidate,2)?stable+1:0;
                candidate=centred;
                if(stable>=1){
                    quality=2;
                    if(Current is not {} same || !Near(same,centred,3))Publish(centred,"bars");
                    barred=true;
                }
                return Current;
            }
            // A picture with a dark rim has no clear step to the bars.
            if(Current==null && Filled() is {} filled){
                stable=Near(filled,candidate,2)?stable+1:0;
                candidate=filled;
                if(stable>=1){quality=2;Publish(filled,"bars, movement");barred=true;}
                return Current;
            }
        }
        if(Current is {} shown){
            // Scrolling or a layout change moves the page around the picture.
            if(RingChanged(shown) && !InPlace(shown)){Restart("page moved");return null;}
            idle=inside?0:idle+1;
            if(!playing && idle>250){Memory?.Forget();Restart("still");return null;}
            Remember(shown);
        }
        if(ticks<(fast || carry>0 || screen?3:6))return Current;
        quality=0;
        var found=Find(playing || fast || carry>0 || screen);
        // Few changes are enough between black bars. Elsewhere ask for more.
        bool framed=screen && found is {} m && Middle(m) && Bars(m);
        if(screen && !framed && !(playing || fast || carry>0)){
            quality=0;
            found=ticks<6?null:Find(false);
        }
        // The page is back, but its window still shows the fullscreen picture.
        if(!screen && carry>0 && found is {} all && Whole(all))found=null;
        if(screen && found is {} odd && (Uneven(odd) || carry>32 && !Middle(odd) && odd.Width<width-4))found=null;
        if(fast && !playing && found==null && Current==null)found=FindStill();
        // Slides, test patterns and talks can hold one picture for minutes. Once
        // the browser reports playback, look for the shape of a player instead.
        if(found==null && Current==null && playing && ticks>=10 && ticks%5==0)found=FindStill();
        else if(found==null && Current==null && playing && ticks>=10)return null;
        if(found is not {} next){stable=0;return Current;}
        if(quality==0)quality=2;
        stable=Near(next,candidate,3)?stable+1:0;
        candidate=next;
        bool known=carry>0 && quality==2 && Alike(next.Size);
        if(Current is {} old){
            // Only grow, after the larger area has settled. Quiet scenes would
            // otherwise shrink the rectangle around whatever still moves.
            bool grows=next.Width>=old.Width-4 && next.Height>=old.Height-4 &&
                (next.Width>old.Width+12 || next.Height>old.Height+12);
            bool shrinks=(long)next.Width*next.Height<.7*old.Width*old.Height;
            // A page that scrolled or loaded can leave a loose rectangle behind.
            bool better=quality==2 && shownQuality<2 && !Near(next,old,6);
            if(grows && stable>=5 && quality>=shownQuality || shrinks && stable>=(quality==2?6:16) || better && stable>=3)Publish(next,"adjusted");
        }else if(stable>=(fast || known?1:quality<2?8:playing || framed?2:6))Publish(next,fast?"shortcut":"movement");
        return Current;
    }
    void Restart(string reason)
    {
        Reason=reason;
        carry=Memory?.Fresh==true?40:0;
        Current=null;stable=0;idle=0;ticks=0;candidate=default;outline=null;outlineTick=0;barred=false;broken=0;
        Array.Clear(bits);
    }

    // Share of a line that is not black. Bars are pure black in every player.
    double Lit(bool column,int line)
    {
        const int samples=96;
        int length=column?height:width,lit=0;
        for(int i=0;i<samples;i++){
            int at=(int)((i+.5)*length/samples);
            byte* p=data+(column?(long)at*pitch+line*4:(long)line*pitch+at*4);
            if(p[0]>6 || p[1]>6 || p[2]>6)lit++;
        }
        return lit/(double)samples;
    }
    static double Mean(double[] v,int from,int to)
    {
        from=Math.Max(0,from);
        double sum=0;
        for(int i=from;i<to;i++)sum+=v[i];
        return sum/(to-from);
    }
    // A fullscreen video sits between equal black bars. One clean edge is
    // enough, because controls, titles and shades cover the other one.
    Rectangle? Centred()
    {
        const int outside=12,inside=24;
        double best=0;
        Rectangle? found=null;
        foreach(bool column in new[]{false,true}){
            int size=column?width:height,reach=(int)(size*.36);
            var a=new double[reach+inside];var b=new double[a.Length];
            for(int i=0;i<a.Length;i++){a[i]=Lit(column,i);b[i]=Lit(column,size-1-i);}
            for(int bar=Math.Max(6,size/100);bar<reach;bar++){
                if(Math.Max(a[bar+1]-a[bar-2],b[bar+1]-b[bar-2])<.55)continue;
                double first=Math.Min(1-Mean(a,bar-outside,bar),Mean(a,bar,bar+inside));
                double second=Math.Min(1-Mean(b,bar-outside,bar),Mean(b,bar,bar+inside));
                double weak=Math.Min(first,second);
                // Side bars must also leave a usual picture shape. A page can
                // have a centred column on black.
                if(first+second<=best || first+second<1.1 || weak<(column?.6:.25) ||
                   Mean(a,0,bar)>.4 || Mean(b,0,bar)>.4)continue;
                double shape=(size-2*bar)/(double)height;
                if(column && !Array.Exists(Shapes,s=>Math.Abs(shape/s-1)<.012))continue;
                best=first+second;
                int from=bar+(bar&1),to=size-from;
                found=column?Rectangle.FromLTRB(from,0,to,height):Rectangle.FromLTRB(0,from,width,to);
            }
        }
        return found;
    }
    // Controls cover a part of a bar. A page or a taller picture fills it.
    bool Bars(Rectangle r)
    {
        bool column=r.Left>0;
        int bar=column?r.Left:r.Top,size=column?width:height,n=0;
        double near=0,far=0;
        for(int i=0;i<bar;i+=3,n++){near+=Lit(column,i);far+=Lit(column,size-1-i);}
        return near<n*.6 && far<n*.6;
    }
    // Movement that ends on both sides exactly where a usual picture shape does,
    // with still black bars beyond.
    Rectangle? Filled()
    {
        if(ticks<3)return null;
        foreach(double shape in Shapes){
            var r=Fitted(shape);
            if(!Middle(r) || !Bars(r))continue;
            bool column=r.Left>0;
            int near=(column?r.Left:r.Top)/Cell,far=((column?r.Right:r.Bottom)+Cell-1)/Cell,size=column?cols:rows;
            if(near<3 || size-far<3)continue;
            if(Math.Min(Moving(column,near+1,near+4),Moving(column,far-4,far-1))>.15 &&
               Math.Max(Moving(column,near-3,near),Moving(column,far,far+3))<.02)return r;
        }
        return null;
    }
    // Share of a band of cells that changed twice or more lately.
    double Moving(bool column,int from,int to)
    {
        int length=column?rows:cols,n=0;
        for(int line=from;line<to;line++)for(int i=0;i<length;i++)
            if(BitOperations.PopCount((uint)bits[column?i*cols+line:line*cols+i])>=2)n++;
        return n/(double)((to-from)*length);
    }
    // Without a media session only movement tells a video from a picture.
    bool Moves(Rectangle r)
    {
        int moving=0,total=0;
        for(int y=r.Top/Cell;y<r.Bottom/Cell;y++)for(int x=r.Left/Cell;x<r.Right/Cell;x++,total++)
            if(BitOperations.PopCount((uint)bits[y*cols+x])>=2)moving++;
        return moving>total*.02;
    }
    bool Alike(Size s)=>Memory is {Look:not null} m && Math.Abs(s.Width/(double)s.Height/m.Shape-1)<.02;
    // Keep the look only after a few calm checks. The first ones can still show
    // the old layout.
    void Remember(Rectangle r)
    {
        if(Memory==null || ++shownFor<4)return;
        Memory.Look=Look(r);
        Memory.Shape=r.Width/(double)r.Height;
        // Screens and pages have few sizes. Dragging a window edge has many.
        if(Memory.Places.Count>8)Memory.Places.Clear();
        Memory.Places[new(width,height)]=r;
        Memory.Touch();
    }
    byte[] Look(Rectangle r)
    {
        // Uneven spacing, so fine patterns do not line up with the samples.
        const int n=8;
        var look=new byte[VideoMemory.Columns*VideoMemory.Lines];
        double w=r.Width/(double)(VideoMemory.Columns*n),h=r.Height/(double)(VideoMemory.Lines*n);
        for(int y=0,i=0;y<VideoMemory.Lines;y++)for(int x=0;x<VideoMemory.Columns;x++,i++){
            int sum=0;
            for(int b=0;b<n;b++)for(int a=0;a<n;a++)
                sum+=Luma(Math.Min(width-1,r.Left+(int)((x*n+a+(b*3%n+.5)/n)*w)),Math.Min(height-1,r.Top+(int)((y*n+b+(a*5%n+.5)/n)*h)));
            look[i]=(byte)(sum/(n*n));
        }
        return look;
    }
    // How well an area shows the remembered picture, up to 1. Leaves out the
    // top and the bottom, where players draw titles and controls.
    double Match(Rectangle r)
    {
        if(Memory?.Look is not {} old || r.Left<0 || r.Top<0 || r.Right>width || r.Bottom>height || r.Width<160 || r.Height<90)return 0;
        var now=Look(r);
        double a=0,b=0,aa=0,bb=0,ab=0;int n=0;
        for(int i=3*VideoMemory.Columns;i<13*VideoMemory.Columns;i++,n++){
            double p=old[i],q=now[i];
            a+=p;b+=q;aa+=p*p;bb+=q*q;ab+=p*q;
        }
        aa-=a*a/n;bb-=b*b/n;ab-=a*b/n;
        // A flat picture matches anything.
        return aa<n*6 || bb<n*6?0:ab/Math.Sqrt(aa*bb);
    }
    Rectangle Fitted(double shape)
    {
        // The tracked area can be a few pixels off.
        double nearest=.035,exact=shape;
        foreach(double s in Shapes)if(Math.Abs(shape/s-1)<nearest){nearest=Math.Abs(shape/s-1);exact=s;}
        double own=width/(double)height;
        if(Math.Abs(shape/own-1)<nearest)exact=own;
        shape=exact;
        int w=width,h=(int)Math.Round(width/shape);
        if(h>height){h=height;w=(int)Math.Round(height*shape);}
        if(width-w<4)w=width;
        if(height-h<4)h=height;
        int x=(width-w)/2,y=(height-h)/2;
        x+=x&1;y+=y&1;
        return Rectangle.FromLTRB(x,y,width-x,height-y);
    }
    bool Outlined(Rectangle r)
    {
        int held=0,open=0;
        for(int side=0;side<4;side++){
            int line=side switch{0=>r.Left,1=>r.Top,2=>r.Right,_=>r.Bottom};
            int inner=side<2?line+1:line-2, outer=side<2?line-2:line+1;
            if(outer<0 || outer>=Limit(side))continue;
            open++;
            int from=side%2==0?r.Top:r.Left,to=side%2==0?r.Bottom:r.Right;
            if(Step(side,inner,outer,from,to)>=.45 && Flat(side,outer,from,to))held++;
        }
        return open>1 && held>=Math.Min(open,3);
    }
    bool Whole(Rectangle r)=>r.Width>=width*.96 && r.Height>=height*.96;
    bool Middle(Rectangle r)=>(r.Left>4 || r.Top>4) && Math.Abs(r.Left-(width-r.Right))<=4 && Math.Abs(r.Top-(height-r.Bottom))<=4;
    // The remembered video in a window of another size.
    Rectangle? Recall(bool screen)
    {
        var memory=Memory!;
        if(memory.Look==null)return null;
        var places=new List<Rectangle>();
        Rectangle? fitted=null,before=null;
        if(memory.Places.TryGetValue(new(width,height),out var known)){before=known;places.Add(known);}
        if(screen){
            // Visible bars are exact. The remembered shape can be a little off.
            if(Centred() is {} centred && Math.Abs(centred.Width/(double)centred.Height/memory.Shape-1)<.06 &&
               (Match(centred)>.85 || Moves(centred)))return centred;
            fitted=Fitted(memory.Shape);
            places.Add(fitted.Value);
        }
        if(!candidate.IsEmpty)places.Add(candidate);
        Rectangle? best=null;
        double most=.93;
        foreach(var place in places){
            double match=Match(place);
            if(match>most+(best==null?0:.005)){most=match;best=place;}
        }
        if(best!=null)return best;
        // A playing video looks different by now. Its old place still counts
        // while its edges show there, and so does its shape between black bars.
        if(before is {} b && Moves(b) && Outlined(b))return b;
        if(fitted is {} f && (f.Left>4 || f.Top>4) && Moves(f) && Framed(f))return f;
        // Look for the still picture in the page. This takes a moment. A window
        // that just changed still shows the old layout for a few checks.
        return carry%3==0 && carry<=36?Search():null;
    }
    // Compares the remembered grid with every place and size, coarse first.
    Rectangle? Search()
    {
        const int cell=16,cx=16,cy=5;
        var look=Memory!.Look!;double shape=Memory.Shape;
        var want=new double[cx*cy];
        double a=0,aa=0;
        for(int y=0;y<cy;y++)for(int x=0;x<cx;x++){
            int i=(3+2*y)*VideoMemory.Columns+2*x;
            double v=(look[i]+look[i+1]+look[i+VideoMemory.Columns]+look[i+VideoMemory.Columns+1])/4.0;
            want[y*cx+x]=v;a+=v;aa+=v*v;
        }
        aa-=a*a/want.Length;
        if(aa<want.Length*6)return null;
        int gw=width/cell,gh=height/cell;
        var sum=new int[(gw+1)*(gh+1)];
        for(int y=0;y<gh;y++)for(int x=0,line=0;x<gw;x++){
            int v=0;
            for(int k=0;k<4;k++)for(int j=0;j<4;j++)v+=Luma(x*cell+j*4+k,y*cell+k*4+j);
            line+=v/16;
            sum[(y+1)*(gw+1)+x+1]=sum[y*(gw+1)+x+1]+line;
        }
        double most=.8;double fx=0,fy=0,fw=0;
        var left=new int[cx+1];var tops=new int[cy+1];
        for(double w=Math.Max(15,.2*gw);w<=gw+.5;w*=1.07){
            double h=w/shape;
            if(h>gh+.5)break;
            if(h<8)continue;
            int step=w>70?3:w>24?2:1;
            for(int y0=0;y0+h<=gh+.5;y0+=step){
                for(int k=0;k<=cy;k++)tops[k]=Math.Min(gh,(int)Math.Round(y0+h*(3+2*k)/VideoMemory.Lines))*(gw+1);
                for(int x0=0;x0+w<=gw+.5;x0+=step){
                    for(int k=0;k<=cx;k++)left[k]=Math.Min(gw,(int)Math.Round(x0+w*k/cx));
                    double b=0,bb=0,ab=0;
                    for(int y=0,i=0;y<cy;y++){
                        int t=tops[y],u=tops[y+1];
                        if(u==t)u=t+gw+1<sum.Length?t+gw+1:t;
                        for(int x=0;x<cx;x++,i++){
                            int l=left[x],r=left[x+1];
                            int area=(r-l)*((u-t)/(gw+1));
                            if(area==0)continue;
                            double v=(sum[u+r]-sum[u+l]-sum[t+r]+sum[t+l])/(double)area;
                            b+=v;bb+=v*v;ab+=v*want[i];
                        }
                    }
                    bb-=b*b/want.Length;ab-=a*b/want.Length;
                    if(bb<want.Length*6)continue;
                    double match=ab/Math.Sqrt(aa*bb);
                    if(match>most){most=match;fx=x0*cell;fy=y0*cell;fw=w*cell;}
                }
            }
        }
        if(fw==0)return null;
        // Then settle on the exact place.
        Rectangle At(double x,double y,double w)=>new((int)Math.Round(x),(int)Math.Round(y),(int)Math.Round(w),(int)Math.Round(w/shape));
        double score=-1;
        for(double d=16;d>=1;d/=2)for(bool better=true;better;){
            better=false;double sx=fx,sy=fy,sw=fw;
            foreach(var (x,y,w) in new[]{(0.0,0.0,0.0),(d,0,0),(-d,0,0),(0,d,0),(0,-d,0),(0,0,2*d),(0,0,-2*d),(-d,-d/shape,2*d),(d,d/shape,-2*d)}){
                double m=Match(At(sx+x,sy+y,sw+w));
                if(m>score+1e-6){score=m;fx=sx+x;fy=sy+y;fw=sw+w;better=true;}
            }
        }
        if(score<.96)return null;
        var found=At(fx,fy,fw);
        int[] edge=[found.Left,found.Top,found.Right,found.Bottom];
        int clear=0;
        for(int side=0;side<4;side++){
            int line=edge[side],from=side%2==0?found.Top:found.Left,to=side%2==0?found.Bottom:found.Right;
            if(side<2?line<=6:line>=Limit(side)-6){edge[side]=side<2?0:Limit(side);clear++;continue;}
            double strongest=.4;
            // A camera that pans moves the picture inside its frame.
            int reach=Math.Max(8,found.Width/50);
            for(int d=-reach;d<=reach;d++){
                int inner=side<2?line+d+1:line+d-2,outer=side<2?line+d-2:line+d+1;
                if(Math.Min(inner,outer)<0 || Math.Max(inner,outer)>=Limit(side) || !Flat(side,outer,from,to))continue;
                double s=Step(side,inner,outer,from,to);
                if(s>strongest+.02){strongest=s;edge[side]=line+d;}
            }
            if(strongest>.4)clear++;
        }
        // A playing video has moved on. Then only a full outline is exact.
        if(clear<4 && (score<.993 || Moves(found)))return null;
        if(Math.Abs((edge[2]-edge[0])/(double)(edge[3]-edge[1])/shape-1)>.03)return null;
        return Rectangle.FromLTRB(edge[0]+(edge[0]&1),edge[1]+(edge[1]&1),edge[2]&~1,edge[3]&~1);
    }
    // Black bars outside and a picture that reaches both ends inside.
    bool Framed(Rectangle r)
    {
        if(!Bars(r))return false;
        bool column=r.Left>0;
        int near=column?r.Left:r.Top,far=column?r.Right:r.Bottom,end=column?height:width;
        return Lit(column,near-4)<.3 && Math.Min(Lit(column,far+4),Lit(column,Math.Min(far+20,(column?width:height)-1)))<.3 &&
            Lit(!column,8)>.15 && Lit(!column,end-9)>.15;
    }
    // A dark scene between black bars. The whole picture would be centred.
    bool Uneven(Rectangle r)
    {
        bool column=r.Top<=2 && r.Bottom>=height-2, row=r.Left<=2 && r.Right>=width-2;
        if(column==row)return false;
        int near=column?r.Left:r.Top,size=column?width:height,far=column?r.Right:r.Bottom;
        if(Math.Abs(near-(size-far))<=8 || near<16 || size-far<16)return false;
        double a=0,b=0;int n=0,m=0;
        for(int i=0;i<near-3;i+=4,n++)a+=Lit(column,i);
        for(int i=far+3;i<size;i+=4,m++)b+=Lit(column,i);
        return a<n*.3 && b<m*.4;
    }
    void Publish(Rectangle r,string reason){Current=r;Reason=reason;shownFor=0;carry=0;shownQuality=quality;idle=0;stable=0;ring=Ring(r);}

    static bool Near(Rectangle a,Rectangle b,int d)=>Math.Abs(a.Left-b.Left)<=d && Math.Abs(a.Top-b.Top)<=d &&
        Math.Abs(a.Right-b.Right)<=d && Math.Abs(a.Bottom-b.Bottom)<=d;

    byte[] Ring(Rectangle r)
    {
        const int gap=4;
        var list=new List<byte>();
        for(int x=r.Left;x<r.Right;x+=16){
            if(r.Top>=gap)list.Add((byte)Luma(x,r.Top-gap));
            if(r.Bottom+gap<=height)list.Add((byte)Luma(x,r.Bottom+gap-1));
        }
        for(int y=r.Top;y<r.Bottom;y+=16){
            if(r.Left>=gap)list.Add((byte)Luma(r.Left-gap,y));
            if(r.Right+gap<=width)list.Add((byte)Luma(r.Right+gap-1,y));
        }
        return list.ToArray();
    }
    // A glow around the player can jump at a scene cut. The picture has not
    // moved while its edges still show at the same place.
    bool InPlace(Rectangle r)
    {
        int held=0,open=0;
        for(int side=0;side<4;side++){
            int line=side switch{0=>r.Left,1=>r.Top,2=>r.Right,_=>r.Bottom};
            int inner=side<2?line+1:line-2, outer=side<2?line-2:line+1;
            if(outer<0 || outer>=Limit(side))continue;
            open++;
            if(Step(side,inner,outer,side%2==0?r.Top:r.Left,side%2==0?r.Bottom:r.Right)>=.45)held++;
        }
        return open>0 && held>=Math.Max(open-1,Math.Min(open,2)) && (open<4 || held>=3);
    }
    bool RingChanged(Rectangle r)
    {
        var now=Ring(r);
        if(now.Length!=ring.Length)return true;
        int changed=0;
        for(int i=0;i<now.Length;i++)if(Math.Abs(now[i]-ring[i])>14)changed++;
        // Follow slow changes such as a glow around the player.
        ring=now;
        return now.Length>12 && changed>now.Length*.3;
    }

    Rectangle? Find(bool playing)
    {
        int bw=width/Block,bh=height/Block;
        var active=new bool[bw*bh];
        for(int y=0;y<bh;y++)for(int x=0;x<bw;x++){
            int most=0;
            for(int cy=0;cy<2;cy++)for(int cx=0;cx<2;cx++)
            {
                // Something that stopped moving, such as a scrolled page, is out.
                int seenBits=bits[(y*2+cy)*cols+x*2+cx];
                if((seenBits&7)!=0)most=Math.Max(most,BitOperations.PopCount((uint)seenBits));
            }
            active[y*bw+x]=most>=(playing?2:4);
        }
        var seen=new bool[active.Length];
        var queue=new Queue<int>();
        Rectangle best=default;
        for(int start=0;start<active.Length;start++){
            if(!active[start] || seen[start])continue;
            int left=bw,right=0,top=bh,bottom=0,count=0;
            seen[start]=true;queue.Enqueue(start);
            while(queue.TryDequeue(out int at)){
                int x=at%bw,y=at/bw;
                count++;
                left=Math.Min(left,x);right=Math.Max(right,x+1);
                top=Math.Min(top,y);bottom=Math.Max(bottom,y+1);
                for(int ny=Math.Max(0,y-2);ny<=Math.Min(bh-1,y+2);ny++)
                    for(int nx=Math.Max(0,x-2);nx<=Math.Min(bw-1,x+2);nx++){
                        int n=ny*bw+nx;
                        if(active[n] && !seen[n]){seen[n]=true;queue.Enqueue(n);}
                    }
            }
            var box=Rectangle.FromLTRB(left*Block,top*Block,right*Block,bottom*Block);
            double fill=count/(double)((right-left)*(bottom-top));
            if(box.Width<240 || box.Height<136 || fill<(playing?.1:.3))continue;
            // Hover previews and moving thumbnails are not the player.
            if((double)box.Width*box.Height<(playing?.05:.12)*width*height)continue;
            if((long)box.Width*box.Height>(long)best.Width*best.Height)best=box;
        }
        if(best.IsEmpty)return null;
        var r=Snap(best);
        double aspect=(double)r.Width/r.Height;
        bool shape=Array.Exists(Shapes,s=>Math.Abs(aspect/s-1)<.02);
        bool full=r.Left<=2 && r.Top<=2 && r.Right>=width-2 && r.Bottom>=height-2;
        if(full || shape && sure==4 && !Gutter(r)){quality=2;return r;}
        // Previews, comments or scrolling can join the picture. Look for a
        // player outline that holds most of the movement.
        // Refresh it every few checks, and never while the whole page moves.
        int moving=0;
        foreach(bool a in active)if(a)moving++;
        if(moving>active.Length*.75)outline=null;
        else if(ticks%4==0 || outline==null && outlineTick<ticks-3){outline=FindStill(active,bw);outlineTick=ticks;}
        if(outline is {} found){quality=2;return found;}
        if(r.Width<240 || r.Height<136 || aspect is not (>.4 and <4.6))return null;
        // Movement across most of the page without edges is the page itself.
        if(sure<3 && (long)r.Width*r.Height>.55*width*height)return null;
        quality=1;
        return r;
    }

    readonly record struct Run(int Line,int From,int To);
    static readonly double[] Shapes=[16/9.0,4/3.0,1.6,21/9.0,2.39,1.85,2.0,1.0,9/16.0];
    static readonly double[] Common=[16/9.0,4/3.0,9/16.0];
    // Compare across two pixels. Zoomed pages blend the edge itself.
    // Long straight steps: rows when across is false, columns when true.
    List<Run> Runs(bool across)
    {
        const int pitchAlong=8;
        int lines=(across?width:height)-1,length=across?height:width;
        var runs=new List<Run>();
        for(int line=2;line<lines;line++){
            int from=-1,last=-1;
            for(int a=2;a<=length+32;a+=pitchAlong){
                bool strong=a<length && (across?Math.Abs(Luma(line-2,a)-Luma(line+1,a)):Math.Abs(Luma(a,line-2)-Luma(a,line+1)))>5;
                if(strong){if(from<0)from=a;last=a;}
                else if(from>=0 && a-last>24){
                    if(last-from>=(across?170:300))runs.Add(new(line,from,last+pitchAlong));
                    from=-1;
                }
            }
            if(runs.Count>6000)break;
        }
        return runs;
    }
    Rectangle? FindStill(bool[]? active=null,int across=0)
    {
        var rows=Runs(false);
        if(rows.Count>6000)return null;
        var tops=rows;var bottoms=rows;
        // A detailed picture is full of lines of its own.
        if(active!=null || rows.Count>700){
            // The page beside a player's edge is plain. This skips lines inside the picture.
            tops=rows.FindAll(r=>Plain(r,r.Line-3));
            bottoms=rows.FindAll(r=>Plain(r,r.Line+3));
            if((long)tops.Count*bottoms.Count>490000)return null;
        }
        // Keep the largest outline. One with an empty line through it only
        // counts when there is no other. It may join the player and the page.
        Rectangle best=default,joined=default;
        foreach(var top in tops)foreach(var bottom in bottoms){
            int h=bottom.Line-top.Line;
            if(h<170)continue;
            // One line can run on into buttons beside the player. The sides and
            // the shape decide.
            int left=Math.Max(top.From,bottom.From),right=Math.Min(top.To,bottom.To);
            if(right-left<300 || (long)(right-left+48)*h<=(long)best.Width*best.Height)continue;
            if((long)(right-left)*h<.12*width*height)continue;
            int l=Side(left,top.Line,bottom.Line);
            if(l<0)continue;
            int r=Side(right,top.Line,bottom.Line);
            // Pictures beside the player can extend both lines. Try its shape.
            if(r<0 && active!=null)foreach(double s in Common){
                int x=l+(int)Math.Round(h*s);
                if(x<right && x>left+300 && (r=Side(x,top.Line,bottom.Line))>=0)break;
            }
            if(r<0 || r-l<300)continue;
            // Page background inside the top edge: the line belongs to the page.
            if(active!=null && l>=4 && Blank(1,top.Line+5,l+8,r-8) && Math.Abs(Luma(l-4,top.Line+5)-Luma(l+12,top.Line+5))<=2)continue;
            if(active!=null && !Holds(active,across,Rectangle.FromLTRB(l,top.Line,r,bottom.Line)))continue;
            double shape=(r-l)/(double)h;
            // With movement to go by, only the common shapes. Lines inside a
            // picture could match the rare ones.
            if(!Array.Exists(active!=null?Common:Shapes,s=>Math.Abs(shape/s-1)<.012))continue;
            var next=Rectangle.FromLTRB(l,top.Line,r,bottom.Line);
            if((long)(r-l)*h<=(long)best.Width*best.Height)continue;
            if(!Gutter(next))best=next;
            else if((long)(r-l)*h>(long)joined.Width*joined.Height)joined=next;
        }
        if(best.IsEmpty)best=joined;
        if(best.IsEmpty)return null;
        return Rectangle.FromLTRB(best.Left+(best.Left&1),best.Top+(best.Top&1),best.Right&~1,best.Bottom&~1);
    }
    // An empty column or row through the middle separates two things.
    // A page can shade it softly, so look for lines without any detail.
    bool Gutter(Rectangle r)=>Gutter(0,r.Left,r.Right,r.Top,r.Bottom) || Gutter(1,r.Top,r.Bottom,r.Left,r.Right);
    bool Gutter(int side,int first,int last,int from,int to)
    {
        bool before=false;int run=0;
        for(int line=first+8;line<last-8;line+=3){
            if(Flat(side,line,from+6,to-6))run+=3;
            else{if(before && run>=9)return true;run=0;before=true;}
        }
        return false;
    }
    bool Plain(Run r,int line)=>Flat(1,line,r.From+8,r.From+(int)((r.To-r.From)*.7));
    static bool Holds(bool[] active,int across,Rectangle r)
    {
        int inside=0,total=0;
        for(int i=0;i<active.Length;i++)if(active[i]){
            total++;
            if(r.Contains(i%across*Block+Block/2,i/across*Block+Block/2))inside++;
        }
        return inside>=total*.5 && inside*Block*Block>=.15*r.Width*r.Height;
    }
    // The vertical step near x that follows most of the height.
    int Side(int near,int top,int bottom)
    {
        if(near<=12)near=0;
        if(near>=width-12)return width;
        int found=-1;double strongest=.72;
        for(int x=Math.Max(2,near-28);x<=Math.Min(width-2,near+28);x++){
            double s=Step(0,x-2,x+1,top+16,bottom-16);
            if(s>strongest){strongest=s;found=x;}
        }
        return found<0 && near==0?0:found;
    }

    // Brightness of one line parallel to a side. Side: 0 left, 1 top, 2 right, 3 bottom.
    int At(int side,int line,int along)=>side%2==0?Luma(line,along):Luma(along,line);
    int Limit(int side)=>side%2==0?width:height;
    bool Flat(int side,int line,int from,int to)
    {
        if(line<0 || line>=Limit(side))return true;
        int rough=0,n=0;
        for(int a=from+4;a<to-8;a+=6,n++)if(Math.Abs(At(side,line,a)-At(side,line,a+4))>4)rough++;
        return rough<=n/40;
    }
    bool Blank(int side,int line,int from,int to)
    {
        int low=255,high=0;
        for(int a=from+4;a<to-4;a+=6){int v=At(side,line,a);low=Math.Min(low,v);high=Math.Max(high,v);}
        return high-low<=1;
    }
    double Step(int side,int inner,int outer,int from,int to)
    {
        int strong=0,n=0;
        for(int a=from+4;a<to-4;a+=6,n++)if(Math.Abs(At(side,inner,a)-At(side,outer,a))>5)strong++;
        return n==0?0:strong/(double)n;
    }
    Rectangle Snap(Rectangle box)
    {
        int[] edge=[box.Left,box.Top,box.Right,box.Bottom];
        sure=0;
        for(int pass=0;pass<2;pass++)for(int side=0;side<4;side++){
            int from=side%2==0?edge[1]:edge[0], to=side%2==0?edge[3]:edge[2];
            int dir=side<2?-1:1, limit=Limit(side);
            int size=side%2==0?box.Width:box.Height;
            int origin=side<2?(side==0?box.Left:box.Top):(side==2?box.Right:box.Bottom);
            int reach=Math.Max(48,size/2),result=-1,gap=0;bool firm=false;
            // Walk outwards from just inside the moving area to the page.
            for(int d=-40;d<=reach;d++){
                int line=origin+dir*d;
                int inner=side<2?line:line-1, outer=inner+dir;
                if(outer<0 || outer>=limit){if(d<=48){result=side<2?0:limit;firm=true;}break;}
                if(inner<0 || inner>=limit)continue;
                if(Step(side,inner,outer,from,to)>=.55 && Flat(side,outer,from,to) && Flat(side,outer+dir,from,to) &&
                   Flat(side,outer+2*dir,from,to)){result=line;firm=true;break;}
                // A dark picture on a dark page has no step. Stop at a blank gap.
                gap=d>0 && Blank(side,outer,from,to)?gap+1:0;
                if(gap>=6){result=line-dir*5;break;}
            }
            edge[side]=result<0?origin:result;
            if(pass==1 && firm)sure++;
        }
        int l=edge[0]+(edge[0]&1),t=edge[1]+(edge[1]&1),r=edge[2]&~1,b=edge[3]&~1;
        return Rectangle.FromLTRB(l,t,Math.Max(l,r),Math.Max(t,b));
    }
}
