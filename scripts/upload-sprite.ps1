param(
  [string]$Org='e-t',
  [string]$Sprite='discord-pal-replay',
  [string]$InputPath=''
)
$ErrorActionPreference='Stop'
$projectRoot=Split-Path $PSScriptRoot -Parent
$spriteExecutable=Join-Path $projectRoot '.tools\sprites\bin\sprite.exe'
if(!(Test-Path -LiteralPath $spriteExecutable)){throw 'Install the official Sprite CLI in .tools/sprites/bin first; see README.md'}
$remoteRoot='/home/sprite/discord-pal'
& $spriteExecutable exec -o $Org -s $Sprite -- mkdir -p "$remoteRoot/media"
if($LASTEXITCODE -ne 0){throw 'Remote directory creation failed'}
$uploadFiles=@('package.json','package-lock.json','README.md','.env.example') | ForEach-Object {Get-Item -LiteralPath (Join-Path $projectRoot $_)}
$uploadFiles+=Get-ChildItem -LiteralPath (Join-Path $projectRoot 'src'),(Join-Path $projectRoot 'scripts'),(Join-Path $projectRoot 'test') -File -Recurse
foreach($uploadFile in $uploadFiles){
  $relativeUploadPath=[IO.Path]::GetRelativePath($projectRoot,$uploadFile.FullName).Replace('\','/')
  # rc48 on Windows mishandles existing remote directory destinations. An exact
  # POSIX file path with --parents works and avoids that directory-path check.
  & $spriteExecutable file push -o $Org -s $Sprite -p $uploadFile.FullName "$remoteRoot/$relativeUploadPath"
  if($LASTEXITCODE -ne 0){throw "Upload failed: $relativeUploadPath"}
}
if($InputPath){
  $recordingPath=(Resolve-Path -LiteralPath $InputPath).Path
  & $spriteExecutable file push -o $Org -s $Sprite -p $recordingPath "$remoteRoot/media/wardogs.mp4"
  if($LASTEXITCODE -ne 0){throw 'Recording upload failed'}
}
& $spriteExecutable exec -o $Org -s $Sprite --dir $remoteRoot -- npm ci
if($LASTEXITCODE -ne 0){throw 'Remote dependency installation failed'}
Write-Output "Uploaded project to ${Org}/${Sprite}:$remoteRoot"
