// Starting the app never begins scaling. Only Scale and the shortcuts do.
// dotnet run --project tests/startup
using System;
using System.IO;
using System.Text.Json;
using FrameRefine;

string folder=Directory.CreateTempSubdirectory("framerefine").FullName;
Environment.SetEnvironmentVariable("FR_TEST_DATA",folder);
void Is(bool good,string what){if(!good)throw new Exception(what);}
// A session that was scaling when the app closed or was updated.
Coordinator Start(string more="")
{
    File.WriteAllText(Path.Combine(folder,"settings.json"),"{\"power\":\"always\",\"upscale\":true,\"frames\":3,\"suspended\":false"+more+"}");
    return new();
}
JsonElement Json(string text)=>JsonDocument.Parse(text).RootElement;

try{
    var app=Start();
    Is(!app.Enabled && !app.Scaling,"started on its own");
    Is(app.Settings is {Upscale:true,Frames:3},"lost the settings");
    Is(File.ReadAllText(Bridge.Prefs).Contains("\"suspended\":false"),"starting wrote the settings");

    // Settings and switches wait for the next Scale.
    app.Change("mode",Json("\"aggressive\""));
    app.Change("frames",Json("2"));
    app.Toggle(false);app.Toggle(false);
    Is(!app.Enabled && app.Settings is {Mode:"aggressive",Frames:2,Upscale:true},"a changed setting started scaling");
    Is(app.Resume() && app.Settings is {Mode:"aggressive",Frames:2},"Scale did not start");
    app.Suspend();
    Is(!app.Enabled,"Unscale did not stop");

    // With both effects off Scale turns upscaling on.
    app=Start();
    app.Change("upscale",Json("false"));app.Change("frames",Json("1"));
    Is(app.Resume() && app.Settings is {Upscale:true,Frames:1},"Scale with both effects off");

    // The shortcuts of one effect start that effect, and turn it off again.
    foreach(bool generation in new[]{false,true}){
        app=Start();
        app.Toggle(generation,true);
        Is(app.Enabled && app.Settings is {Upscale:true,Frames:3},"the shortcut did not start its effect");
        app.Toggle(generation,true);
        Is(generation?app.Settings.Frames==1:!app.Settings.Upscale,"the shortcut did not stop its effect");
    }

    // One press can arrive from Windows and from the page. It counts once.
    app=Start();
    int presses=0;
    app.PairPressed+=()=>{presses++;if(app.Enabled)app.Suspend();else app.Resume();};
    app.PressPair();app.PressPair();app.TogglePair();
    Is(presses==1 && app.Enabled,"one press counted twice");
    System.Threading.Thread.Sleep(250);
    app.PressPair();
    Is(presses==2 && !app.Enabled,"the second press did not stop");
    Console.WriteLine("PASS startup");
}finally{Directory.Delete(folder,true);}
