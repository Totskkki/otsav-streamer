; Inno Setup 6 script for OtsAV Shoutcast Streamer (96.9 Radyo Astig)
; Build with build.ps1 (it prepares the "build" folder first).

[Setup]
AppId={{AE227499-48B6-42BA-83B9-C0F5E6BDC948}
AppName=OtsAV Shoutcast Streamer
AppVersion=1.0.0
AppPublisher=96.9 Energy FM Radyo Astig Koronadal
DefaultDirName={autopf}\OtsAV Streamer
DefaultGroupName=OtsAV Streamer
DisableProgramGroupPage=yes
OutputDir=output
OutputBaseFilename=OtsAV-Streamer-Setup
Compression=lzma2
SolidCompression=yes
PrivilegesRequired=lowest
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
; --- branding ---
SetupIconFile=assets\app.ico
WizardImageFile=assets\wizard.bmp
WizardSmallImageFile=assets\wizard-small.bmp
UninstallDisplayIcon={app}\app.ico

[Tasks]
Name: "autostart"; Description: "Start the streamer automatically when I sign in to Windows"; GroupDescription: "Options:"

[Files]
Source: "build\otsav-streamer.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "build\streamer.cjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "build\ffmpeg.exe"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
Source: "assets\app.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "start-hidden.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "stop-streamer.cmd"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\OtsAV Streamer\Dashboard"; Filename: "{app}\Dashboard.url"; IconFilename: "{app}\app.ico"
Name: "{autoprograms}\OtsAV Streamer\Settings"; Filename: "{app}\Settings.url"; IconFilename: "{app}\app.ico"
Name: "{autoprograms}\OtsAV Streamer\Start Streamer"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\start-hidden.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\app.ico"
Name: "{autoprograms}\OtsAV Streamer\Stop Streamer"; Filename: "{app}\stop-streamer.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\app.ico"
Name: "{autoprograms}\OtsAV Streamer\Uninstall"; Filename: "{uninstallexe}"
Name: "{userstartup}\OtsAV Streamer"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\start-hidden.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\app.ico"; Tasks: autostart

[INI]
Filename: "{app}\Dashboard.url"; Section: "InternetShortcut"; Key: "URL"; String: "http://127.0.0.1:3000/"
Filename: "{app}\Dashboard.url"; Section: "InternetShortcut"; Key: "IconFile"; String: "{app}\app.ico"
Filename: "{app}\Dashboard.url"; Section: "InternetShortcut"; Key: "IconIndex"; String: "0"
Filename: "{app}\Settings.url"; Section: "InternetShortcut"; Key: "URL"; String: "http://127.0.0.1:3000/settings"
Filename: "{app}\Settings.url"; Section: "InternetShortcut"; Key: "IconFile"; String: "{app}\app.ico"
Filename: "{app}\Settings.url"; Section: "InternetShortcut"; Key: "IconIndex"; String: "0"

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\start-hidden.vbs"""; WorkingDir: "{app}"; Description: "Start the streamer now"; Flags: postinstall nowait skipifsilent
Filename: "{app}\Settings.url"; Description: "Open the Settings page"; Flags: postinstall shellexec nowait skipifsilent

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM otsav-streamer.exe"; Flags: runhidden; RunOnceId: "StopStreamer"

[UninstallDelete]
Type: files; Name: "{app}\Dashboard.url"
Type: files; Name: "{app}\Settings.url"

[Code]
// Close a running copy before files are replaced (upgrade installs)
function PrepareToInstall(var NeedsRestart: Boolean): String;
var rc: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM otsav-streamer.exe', '', SW_HIDE, ewWaitUntilTerminated, rc);
  Result := '';
end;

function FfmpegOnPath(): Boolean;
var rc: Integer;
begin
  Result := Exec(ExpandConstant('{cmd}'), '/C where ffmpeg', '', SW_HIDE, ewWaitUntilTerminated, rc) and (rc = 0);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    if (not FileExists(ExpandConstant('{app}\ffmpeg.exe'))) and (not FfmpegOnPath()) then
      MsgBox('FFmpeg was not found on this PC. The streamer needs it to capture audio.' + #13#10 + #13#10 +
             'Install it with this command in PowerShell:' + #13#10 + 'winget install Gyan.FFmpeg' + #13#10 + #13#10 +
             'Then restart the streamer. Your audio source (for example VB-Cable) must also be installed.',
             mbInformation, MB_OK);
end;
