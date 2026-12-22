using System;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace FrameRefine;

record Release(Version Version,string Url,long Size,string Sha256);

// Reads the project's GitHub releases and downloads the installer. Nothing is
// sent apart from the request itself.
static class UpdateFeed
{
    public const string Api="https://api.github.com/repos/Tanmaym0607/FrameRefine/releases?per_page=15";
    const string Downloads="https://github.com/Tanmaym0607/FrameRefine/releases/download/";
    const string Asset="FrameRefine-Setup.exe";
    const long Limit=600L<<20;

    // The highest version above the current one. Previews count, drafts do not.
    // A release without GitHub's SHA-256 digest is never installed.
    public static Release? Newest(string json,Version current,string downloads=Downloads)
    {
        using var document=JsonDocument.Parse(json);
        Release? best=null;
        foreach(var item in document.RootElement.EnumerateArray()){
            if(item.GetProperty("draft").GetBoolean())continue;
            var tag=item.GetProperty("tag_name").GetString()??"";
            if(!tag.StartsWith('v') || !Version.TryParse(tag[1..],out var version) || version.Build<0 || version<=Plain(current))continue;
            if(best!=null && version<=best.Version)continue;
            foreach(var asset in item.GetProperty("assets").EnumerateArray()){
                if(asset.GetProperty("name").GetString()!=Asset)continue;
                string url=asset.GetProperty("browser_download_url").GetString()??"";
                string digest=asset.TryGetProperty("digest",out var d) && d.ValueKind==JsonValueKind.String?d.GetString()!:"";
                long size=asset.GetProperty("size").GetInt64();
                if(!url.StartsWith(downloads,StringComparison.Ordinal) || size is <1 or >Limit)continue;
                if(!digest.StartsWith("sha256:",StringComparison.Ordinal) || digest.Length!=71 || !digest[7..].All(char.IsAsciiHexDigit))continue;
                best=new(version,url,size,digest[7..].ToLowerInvariant());
            }
        }
        return best;
    }
    public static Version Plain(Version v)=>new(v.Major,v.Minor,Math.Max(0,v.Build));

    public static string FileFor(Release release,string folder)=>Path.Combine(folder,$"FrameRefine-Setup-{release.Version}.exe");

    public static bool Verified(Stream file,Release release)
    {
        if(file.Length!=release.Size)return false;
        file.Position=0;
        return Convert.ToHexStringLower(SHA256.HashData(file))==release.Sha256;
    }

    public static async Task<string> Download(HttpClient client,Release release,string folder,Action<int> progress,CancellationToken token)
    {
        Directory.CreateDirectory(folder);
        string file=FileFor(release,folder),part=file+".part";
        if(File.Exists(file)){
            using(var ready=File.OpenRead(file))if(Verified(ready,release))return file;
            File.Delete(file);
        }
        using(var response=await client.GetAsync(release.Url,HttpCompletionOption.ResponseHeadersRead,token).ConfigureAwait(false)){
            response.EnsureSuccessStatusCode();
            using var input=await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
            using var output=File.Create(part);
            var buffer=new byte[1<<17];
            long total=0;int last=-1;
            while(await input.ReadAsync(buffer,token).ConfigureAwait(false) is int count && count>0){
                total+=count;
                if(total>release.Size)throw new InvalidDataException("The download is larger than announced.");
                await output.WriteAsync(buffer.AsMemory(0,count),token).ConfigureAwait(false);
                int percent=(int)(100*total/release.Size);
                if(percent!=last)progress(last=percent);
            }
        }
        bool good;
        using(var check=File.OpenRead(part))good=Verified(check,release);
        if(!good){File.Delete(part);throw new InvalidDataException("The download did not match its checksum.");}
        File.Move(part,file,true);
        return file;
    }
}
