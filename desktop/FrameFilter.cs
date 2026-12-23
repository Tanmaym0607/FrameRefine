using System;

namespace FrameRefine;

// Tells new video frames from other updates of the captured window, which can
// come one or more refreshes after a frame and change only a little. Times are
// in ms. "share" is the part of the picture that differs from the last one sent.
// tests/frame-rate.cjs runs this file as JavaScript, so keep to plain arithmetic.
sealed class FrameFilter
{
    readonly double[] changes=new double[64];
    readonly double[] gaps=new double[31];
    int changeCount=0,gapCount=0;
    double strong=-1e9,sent=-1e9;
    // What a new frame changes, and the usual time between two of them. Both
    // come from the largest changes only, so that extra updates, however many
    // there are, do not shift them.
    public double Change=0,Period=0;

    // Clean: no picture was lost since the last one that was sent.
    public bool Extra(double time,double share,bool clean)
    {
        changes[changeCount++%changes.Length]=share;
        if(changeCount>=16 && changeCount%8==0)Change=Rank(changes,changeCount,.9);
        double gap=time-strong;
        if(Change>.02 && share<.25*Change){
            // Without a clear frame for this long the scene is quiet or the video
            // paused, and small changes are all there is.
            // Then the usual pace decides.
            if(Period>0 && (gap<1.5*Period || time-sent<.72*Period))return true;
            sent=time;
            return false;
        }
        strong=sent=time;
        if(clean && gap>0 && gap<200){
            gaps[gapCount++%gaps.Length]=gap;
            if(gapCount>=8)Period=Typical();
        }
        return false;
    }

    // How many of the pictures skipped in this gap were video frames.
    public double Missed(double gap,double skipped)
    {
        if(Period==0 || skipped==0)return skipped;
        return Math.Min(skipped,Math.Max(0,Math.Round(gap/Period)-1));
    }

    // The average without the odd long or short gap. Frames of a 60 FPS video
    // are 12 or 18 ms apart on a 165 Hz display, never 16.7.
    double Typical()
    {
        double middle=Rank(gaps,gapCount,.5),sum=0,used=0;
        for(int i=0;i<Math.Min(gapCount,gaps.Length);i++){
            if(gaps[i]>.45*middle && gaps[i]<1.7*middle){sum+=gaps[i];used++;}
        }
        return sum/used;
    }

    static double Rank(double[] values,int count,double share)
    {
        double[] sorted=values[..Math.Min(count,values.Length)];
        Array.Sort(sorted);
        return sorted[(int)(sorted.Length*share)];
    }
}
