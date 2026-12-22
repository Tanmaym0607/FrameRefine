using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

// Replaces the program's own files and leaves everything else in the folder
// alone: backups, the messaging host file and anything the user keeps there.
static class InPlace
{
    // Returns the number of replaced or added files. The replaced files stay in
    // previous. Any failure puts the old files back.
    public static int Apply(string stage,string root,string previous)
    {
        if(Directory.Exists(previous))Directory.Delete(previous,true);
        // A browser reloads the extension when its version changes, so the
        // manifest goes last.
        var files=Directory.EnumerateFiles(stage,"*",SearchOption.AllDirectories).Select(f=>Path.GetRelativePath(stage,f))
            .OrderBy(f=>Path.GetFileName(f)=="manifest.json").ThenBy(f=>f,StringComparer.Ordinal).ToList();
        var moved=new List<string>();
        var added=new List<string>();
        try {
            foreach(var name in files){
                string source=Path.Combine(stage,name),target=Path.Combine(root,name),old=Path.Combine(previous,name);
                if(File.Exists(target)){
                    if(Same(source,target))continue;
                    Directory.CreateDirectory(Path.GetDirectoryName(old)!);
                    File.Move(target,old);
                    moved.Add(name);
                }else{
                    Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                    added.Add(name);
                }
                File.Copy(source,target,true);
            }
            return moved.Count+added.Count;
        }catch{
            foreach(var name in added)try{File.Delete(Path.Combine(root,name));}catch(IOException){}catch(UnauthorizedAccessException){}
            foreach(var name in moved)File.Move(Path.Combine(previous,name),Path.Combine(root,name),true);
            throw;
        }
    }
    static bool Same(string a,string b)
    {
        using var x=File.OpenRead(a);
        using var y=File.OpenRead(b);
        if(x.Length!=y.Length)return false;
        var p=new byte[1<<16];var q=new byte[1<<16];
        while(true){
            int n=x.ReadAtLeast(p,p.Length,false),m=y.ReadAtLeast(q,q.Length,false);
            if(n!=m || !p.AsSpan(0,n).SequenceEqual(q.AsSpan(0,m)))return false;
            if(n==0)return true;
        }
    }
}
