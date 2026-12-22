; Inno Setup 6 script for OtsAV Shoutcast Streamer (DevJoven)
; Build with build.ps1 (it prepares the "build" folder first).

[Setup]
AppId={{AE227499-48B6-42BA-83B9-C0F5E6BDC948}
AppName=OtsAV Shoutcast Streamer
AppVersion=1.0.0
AppPublisher=DevJoven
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
; the first three are also used while the wizard is open, so keep them at the top
Source: "build\otsav-streamer.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "build\setup.cjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "radio-website\provision.py"; DestDir: "{app}\website"; Flags: ignoreversion
Source: "radio-website\server.py"; DestDir: "{app}\website"; Flags: ignoreversion
Source: "radio-website\site\*"; DestDir: "{app}\website\site"; Flags: ignoreversion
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
Filename: "{app}\Dashboard.url"; Section: "InternetShortcut"; Key: "URL"; String: "http://127.0.0.1:9690/"
Filename: "{app}\Dashboard.url"; Section: "InternetShortcut"; Key: "IconFile"; String: "{app}\app.ico"
Filename: "{app}\Dashboard.url"; Section: "InternetShortcut"; Key: "IconIndex"; String: "0"
Filename: "{app}\Settings.url"; Section: "InternetShortcut"; Key: "URL"; String: "http://127.0.0.1:9690/settings"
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
// ---------- station and website pages ----------
// The answers go to setup.cjs (see setup.ts), which saves config.json and sets up the VPS.
const
  MODE_KEEP = 0;
  MODE_WEBSITE = 2;

var
  ModePage: TInputOptionWizardPage;
  StationPage, ShoutPage, SitePage: TInputQueryWizardPage;
  BusyPage: TOutputProgressWizardPage;
  HasConfig, Prefilled, HasSourcePassword: Boolean;
  Fingerprint, CheckedKey: String;

function ResultFile(): String;
begin
  Result := ExpandConstant('{tmp}\setup-out.ini');
end;

function ResultStr(Key: String): String;
begin
  Result := GetIniString('r', Key, '', ResultFile());
  StringChangeEx(Result, '\n', #13#10, True);
end;

function ModeName(): String;
begin
  case ModePage.SelectedValueIndex of
    MODE_KEEP: Result := 'keep';
    MODE_WEBSITE: Result := 'website';
  else
    Result := 'station';
  end;
end;

procedure WriteAnswers(FileName, AppDir: String);
var L: TArrayOfString;
begin
  SetArrayLength(L, 16);
  L[0] := 'mode=' + ModeName();
  L[1] := 'stationName=' + StationPage.Values[0];
  L[2] := 'stationGenre=' + StationPage.Values[1];
  L[3] := 'facebookUrl=' + StationPage.Values[2];
  L[4] := 'host=' + Trim(ShoutPage.Values[0]);
  L[5] := 'sourcePort=' + ShoutPage.Values[1];
  L[6] := 'adminPort=' + ShoutPage.Values[2];
  L[7] := 'sourcePassword=' + ShoutPage.Values[3];
  L[8] := 'adminPassword=' + ShoutPage.Values[4];
  L[9] := 'domain=' + SitePage.Values[0];
  L[10] := 'vpsHost=' + Trim(SitePage.Values[1]);
  L[11] := 'sshPort=' + SitePage.Values[2];
  L[12] := 'sshUser=' + SitePage.Values[3];
  L[13] := 'sshPassword=' + SitePage.Values[4];
  L[14] := 'fingerprint=' + Fingerprint;
  L[15] := 'appDir=' + AppDir;
  SaveStringsToUTF8File(FileName, L, False);
end;

// Runs one setup.cjs command. On failure, ResultStr('error') says why.
function RunSetup(Cmd, Dir, AppDir: String): Boolean;
var
  rc: Integer;
  InFile: String;
begin
  InFile := ExpandConstant('{tmp}\setup-in.txt');
  DeleteFile(ResultFile());
  if Cmd <> 'dump' then WriteAnswers(InFile, AppDir);
  if not Exec(Dir + '\otsav-streamer.exe',
              Format('"%s\setup.cjs" %s "%s" "%s"', [Dir, Cmd, InFile, ResultFile()]),
              Dir, SW_HIDE, ewWaitUntilTerminated, rc) or not FileExists(ResultFile()) then
    SetIniString('r', 'error', 'The setup helper could not run.', ResultFile());
  DeleteFile(InFile);
  Result := ResultStr('ok') = '1';
end;

function RunInWizard(Cmd, Status: String): Boolean;
begin
  BusyPage.SetText(Status, 'This can take a moment.');
  BusyPage.SetProgress(0, 0);
  BusyPage.Show;
  try
    if not FileExists(ExpandConstant('{tmp}\otsav-streamer.exe')) then
    begin
      ExtractTemporaryFile('otsav-streamer.exe');
      ExtractTemporaryFile('setup.cjs');
      ExtractTemporaryFile('provision.py');
    end;
    Result := RunSetup(Cmd, ExpandConstant('{tmp}'), '');
  finally
    BusyPage.Hide;
  end;
end;

procedure InitializeWizard();
begin
  HasConfig := FileExists(GetEnv('APPDATA') + '\OtsavStreamer\config.json');

  ModePage := CreateInputOptionPage(wpSelectTasks, 'Station setup',
    'What should the installer set up?', '', True, False);
  if HasConfig then
    ModePage.Add('Keep my current settings')
  else
    ModePage.Add('Nothing now, I will use the Settings page later');
  ModePage.Add('This station (name and Shoutcast server)');
  ModePage.Add('This station and its public website on my VPS');
  if HasConfig or WizardSilent() then
    ModePage.SelectedValueIndex := MODE_KEEP
  else
    ModePage.SelectedValueIndex := MODE_WEBSITE;

  StationPage := CreateInputQueryPage(ModePage.ID, 'Station', 'What listeners see', '');
  StationPage.Add('Station name:', False);
  StationPage.Add('Genre:', False);
  StationPage.Add('Facebook page link (optional):', False);
  StationPage.Values[1] := 'Various';

  ShoutPage := CreateInputQueryPage(StationPage.ID, 'Shoutcast server', 'Where the audio is sent', '');
  ShoutPage.Add('Host or IP address:', False);
  ShoutPage.Add('Source port (usually the listener port + 1):', False);
  ShoutPage.Add('Listener / admin port:', False);
  ShoutPage.Add('Source password:', True);
  ShoutPage.Add('Admin password (for song titles):', True);
  ShoutPage.Values[1] := '8001';
  ShoutPage.Values[2] := '8000';

  SitePage := CreateInputQueryPage(ShoutPage.ID, 'Public website',
    'Point the domain to the VPS first. The SSH password is used now and is not saved.', '');
  SitePage.Add('Domain (example: mystation.duckdns.org):', False);
  SitePage.Add('VPS IP address:', False);
  SitePage.Add('SSH port:', False);
  SitePage.Add('SSH username:', False);
  SitePage.Add('SSH password:', True);
  SitePage.Values[2] := '22';
  SitePage.Values[3] := 'root';

  BusyPage := CreateOutputProgressPage('Station setup', 'Please wait');
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if (PageID = StationPage.ID) or (PageID = ShoutPage.ID) then
    Result := ModePage.SelectedValueIndex = MODE_KEEP;
  if PageID = SitePage.ID then
    Result := ModePage.SelectedValueIndex <> MODE_WEBSITE;
end;

procedure Prefill();
begin
  Prefilled := True;
  if not RunInWizard('dump', 'Reading the current settings...') then exit;
  StationPage.Values[0] := ResultStr('stationName');
  StationPage.Values[1] := ResultStr('stationGenre');
  StationPage.Values[2] := ResultStr('facebookUrl');
  ShoutPage.Values[0] := ResultStr('host');
  ShoutPage.Values[1] := ResultStr('sourcePort');
  ShoutPage.Values[2] := ResultStr('adminPort');
  SitePage.Values[0] := ResultStr('domain');
  HasSourcePassword := ResultStr('sourcePasswordSet') = '1';
  if HasSourcePassword then
  begin
    ShoutPage.PromptLabels[3].Caption := 'Source password (blank = keep the saved one):';
    ShoutPage.PromptLabels[4].Caption := 'Admin password (blank = keep the saved one):';
  end;
end;

function ValidPort(S: String): Boolean;
begin
  Result := (StrToIntDef(Trim(S), 0) >= 1) and (StrToIntDef(Trim(S), 0) <= 65535);
end;

function Complain(Msg: String): Boolean;
begin
  MsgBox(Msg, mbError, MB_OK);
  Result := False;
end;

// Confirms DNS and the server's identity, then logs in and looks. Changes nothing on the VPS.
function CheckWebsite(): Boolean;
var
  Trust: String;
  i: Integer;
  Key: String;
begin
  Key := '';
  for i := 0 to 4 do Key := Key + ShoutPage.Values[i] + #13 + SitePage.Values[i] + #13;
  Key := Key + StationPage.Values[0] + #13 + StationPage.Values[2];
  Result := Key = CheckedKey;
  if Result then exit;

  Fingerprint := '';
  if not RunInWizard('probe', 'Looking for the VPS and the domain...') then
  begin
    Result := Complain(ResultStr('error'));
    exit;
  end;

  if ResultStr('dnsOk') <> '1' then
    if MsgBox(ResultStr('domain') + ' does not point to this VPS yet.' + #13#10 + #13#10 +
              'It should point to: ' + ResultStr('vpsIp') + #13#10 +
              'It points to: ' + ResultStr('dnsNow') + #13#10 + #13#10 +
              'Fix the A record where you manage the domain, then press Next again. Without it the ' +
              'website gets no HTTPS certificate. Continue anyway?',
              mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then exit;

  Trust := ResultStr('trust');
  if Trust = 'new' then
    if MsgBox('First connection to this VPS (' + ResultStr('vpsIp') + '). Its fingerprint is:' + #13#10 + #13#10 +
              ResultStr('fingerprint') + #13#10 + #13#10 +
              'Is this your server? Your SSH password is sent only if you choose Yes.',
              mbConfirmation, MB_YESNO) <> IDYES then exit;
  if Trust = 'changed' then
    if MsgBox('WARNING: this VPS has a different fingerprint than last time:' + #13#10 + #13#10 +
              ResultStr('fingerprint') + #13#10 + #13#10 +
              'This is normal only if you reinstalled the server. Otherwise someone may be ' +
              'intercepting the connection. Send your SSH password anyway?',
              mbError, MB_YESNO or MB_DEFBUTTON2) <> IDYES then exit;
  Fingerprint := ResultStr('fingerprint');

  if not RunInWizard('check', 'Logging in to the VPS...') then
  begin
    Result := Complain(ResultStr('error'));
    exit;
  end;
  CheckedKey := Key;
  Result := True;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (CurPageID = ModePage.ID) and HasConfig and not Prefilled and
     (ModePage.SelectedValueIndex <> MODE_KEEP) then
    Prefill();
  if CurPageID = StationPage.ID then
    if Trim(StationPage.Values[0]) = '' then
      Result := Complain('Enter the station name.');
  if CurPageID = ShoutPage.ID then
  begin
    if Trim(ShoutPage.Values[0]) = '' then
      Result := Complain('Enter the Shoutcast host or IP address.')
    else if not ValidPort(ShoutPage.Values[1]) or not ValidPort(ShoutPage.Values[2]) then
      Result := Complain('The ports must be numbers from 1 to 65535.')
    else if (ShoutPage.Values[3] = '') and not HasSourcePassword then
      Result := Complain('Enter the source password.');
  end;
  if CurPageID = SitePage.ID then
    Result := CheckWebsite();
end;

procedure ApplySetup();
begin
  if ModePage.SelectedValueIndex = MODE_WEBSITE then
    WizardForm.StatusLabel.Caption := 'Setting up the website on the VPS. This can take a few minutes...'
  else
    WizardForm.StatusLabel.Caption := 'Saving the station settings...';
  WizardForm.Refresh;
  if not RunSetup('apply', ExpandConstant('{app}'), ExpandConstant('{app}')) then
    SuppressibleMsgBox('The app is installed, but the station setup did not finish:' + #13#10 + #13#10 +
      ResultStr('error') + #13#10 + #13#10 + 'Run this installer again to retry.', mbError, MB_OK, IDOK)
  else if ResultStr('url') <> '' then
  begin
    if ResultStr('warning') <> '' then
      MsgBox('The website is set up at ' + ResultStr('url') + #13#10 + #13#10 +
             'Please check:' + #13#10 + ResultStr('warning'), mbInformation, MB_OK)
    else
      MsgBox('The website is live at ' + ResultStr('url'), mbInformation, MB_OK);
  end;
end;

// ---------- install ----------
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
  begin
    ApplySetup();
    if (not FileExists(ExpandConstant('{app}\ffmpeg.exe'))) and (not FfmpegOnPath()) then
      MsgBox('FFmpeg was not found on this PC. The streamer needs it to capture audio.' + #13#10 + #13#10 +
             'Install it with this command in PowerShell:' + #13#10 + 'winget install Gyan.FFmpeg' + #13#10 + #13#10 +
             'Then restart the streamer. Your audio source (for example VB-Cable) must also be installed.',
             mbInformation, MB_OK);
  end;
end;
