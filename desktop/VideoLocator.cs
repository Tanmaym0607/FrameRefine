using System;
using System.Collections.Generic;
using System.Drawing;
using System.Numerics;

namespace FrameRefine;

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
        // The browser covers the monitor. Bars around the picture give its
        // place at once, whatever the player draws over it.
        if(screen){
            if(barred && Current is {} kept){
                idle=inside?0:idle+1;
                broken=Bars(kept)?0:broken+1;
                if(broken>=2 || !playing && idle>250){Restart();return null;}
                return Current;
            }
            if(Centred() is {} centred && (playing || fast || Moves(centred))){
                stable=Near(centred,candidate,2)?stable+1:0;
                candidate=centred;
                if(stable>=1){
                    quality=2;
                    if(Current is not {} same || !Near(same,centred,3))Publish(centred);
                    barred=true;
                }
                return Current;
            }
        }
        if(Current is {} shown){
            // Scrolling or a layout change moves the page around the picture.
            if(RingChanged(shown) && !InPlace(shown)){Restart();return null;}
            idle=inside?0:idle+1;
            if(!playing && idle>250){Restart();return null;}
        }
        if(ticks<(fast?3:6))return Current;
        quality=0;
        var found=Find(playing || fast);
        if(fast && !playing && found==null && Current==null)found=FindStill();
        // Slides, test patterns and talks can hold one picture for minutes. Once
        // the browser reports playback, look for the shape of a player instead.
        if(found==null && Current==null && playing && ticks>=10 && ticks%5==0)found=FindStill();
        else if(found==null && Current==null && playing && ticks>=10)return null;
        if(found is not {} next){stable=0;return Current;}
        if(quality==0)quality=2;
        stable=Near(next,candidate,3)?stable+1:0;
        candidate=next;
        if(Current is {} old){
            // Only grow, after the larger area has settled. Quiet scenes would
            // otherwise shrink the rectangle around whatever still moves.
            bool grows=next.Width>=old.Width-4 && next.Height>=old.Height-4 &&
                (next.Width>old.Width+12 || next.Height>old.Height+12);
            bool shrinks=(long)next.Width*next.Height<.7*old.Width*old.Height;
            // A page that scrolled or loaded can leave a loose rectangle behind.
            bool better=quality==2 && shownQuality<2 && !Near(next,old,6);
            if(grows && stable>=5 && quality>=shownQuality || shrinks && stable>=(quality==2?6:16) || better && stable>=3)Publish(next);
        }else if(stable>=(fast?1:quality<2?8:playing?2:6))Publish(next);
        return Current;
    }
    void Restart()
    {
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
    // Without a media session only movement tells a video from a picture.
    bool Moves(Rectangle r)
    {
        int moving=0,total=0;
        for(int y=r.Top/Cell;y<r.Bottom/Cell;y++)for(int x=r.Left/Cell;x<r.Right/Cell;x++,total++)
            if(BitOperations.PopCount((uint)bits[y*cols+x])>=2)moving++;
        return moving>total*.02;
    }
    void Publish(Rectangle r){Current=r;shownQuality=quality;idle=0;stable=0;ring=Ring(r);}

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
    static readonly double[] Shapes=[16/9.0,4/3.0,21/9.0,2.39,1.85,2.0,1.0,9/16.0];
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
            if(runs.Count>700)break;
        }
        return runs;
    }
    Rectangle? FindStill(bool[]? active=null,int across=0)
    {
        var rows=Runs(false);
        if(rows.Count>700)return null;
        var tops=rows;var bottoms=rows;
        if(active!=null){
            // The page beside a player's edge is plain. This skips lines inside the picture.
            tops=rows.FindAll(r=>Plain(r,r.Line-3));
            bottoms=rows.FindAll(r=>Plain(r,r.Line+3));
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
