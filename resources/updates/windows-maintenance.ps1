# 安装、卸载与退出换包共用 Windows 自带的 PowerShell，无需 Node 或正在运行的应用。
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('configure', 'remove', 'watch')]
  [string]$Operation,
  [Parameter(Mandatory = $true, Position = 1)]
  [string]$Target
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Utf8 = [Text.UTF8Encoding]::new($false)
$Ownership = 'com.velaros.workbench:data:1'

function Get-Entry([string]$Path) {
  try { [IO.File]::GetAttributes($Path) }
  catch {
    $cause = $_.Exception.GetBaseException()
    if ($cause -is [IO.DirectoryNotFoundException] -or $cause -is [IO.FileNotFoundException]) { return $null }
    throw
  }
}

function Assert-Directory([string]$Path) {
  $flags = Get-Entry $Path
  if ($null -eq $flags -or -not ($flags -band [IO.FileAttributes]::Directory) -or
      ($flags -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Expected a real directory: $Path"
  }
}

function Assert-File([string]$Path) {
  $flags = Get-Entry $Path
  if ($null -eq $flags -or ($flags -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint))) {
    throw "Expected a regular file: $Path"
  }
}

function Remove-DataTree([string]$Path) {
  $flags = Get-Entry $Path
  if ($null -eq $flags) { return }
  if (-not ($flags -band [IO.FileAttributes]::Directory)) {
    [IO.File]::Delete($Path)
    return
  }
  if (-not ($flags -band [IO.FileAttributes]::ReparsePoint)) {
    foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($Path)) { Remove-DataTree $child }
  }
  [IO.Directory]::Delete($Path, $false)
}

function Manage-Data([string]$InstallRoot) {
  Assert-Directory $InstallRoot
  $root = Join-Path $InstallRoot 'data'
  $marker = Join-Path $root '.velaros-workbench-data'
  if ($Operation -eq 'configure') {
    [IO.Directory]::CreateDirectory($root) | Out-Null
  } elseif ($null -eq (Get-Entry $root)) { return }
  Assert-Directory $root
  $owned = $false
  if ($null -ne (Get-Entry $marker)) {
    Assert-File $marker
    $owned = [IO.File]::ReadAllText($marker) -ceq $Ownership
  }
  if ($Operation -eq 'remove') {
    if (-not $owned) { throw 'The data directory is not owned by VelarOS.' }
    Remove-DataTree $root
  } elseif (-not $owned) {
    if ([IO.Directory]::GetFileSystemEntries($root).Length -ne 0) {
      throw 'The data directory contains files from another application.'
    }
    $stream = [IO.File]::Open($marker, [IO.FileMode]::CreateNew)
    try {
      $bytes = $Utf8.GetBytes($Ownership)
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush($true)
    } finally { $stream.Dispose() }
  }
}

function Read-Json([string]$Path) {
  Assert-File $Path
  [IO.File]::ReadAllText($Path, $Utf8) | ConvertFrom-Json
}

function Write-Json([string]$Path, $Value) {
  $temporary = $Path + '.tmp'
  [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 8 -Compress), $Utf8)
  [IO.File]::Move($temporary, $Path)
}

function Get-FileInventory([string]$Root, [string]$Prefix, $Files) {
  $directory = if ($Prefix) { Join-Path $Root $Prefix } else { $Root }
  Assert-Directory $directory
  foreach ($item in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
    $name = [IO.Path]::GetFileName($item)
    if ($Prefix) { $name = $Prefix + '/' + $name }
    $flags = Get-Entry $item
    if ($null -eq $flags -or ($flags -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Invalid update file: $item"
    }
    if ($flags -band [IO.FileAttributes]::Directory) { Get-FileInventory $Root $name $Files }
    else { $Files.Add($name, (Get-FileHash -LiteralPath $item -Algorithm SHA256).Hash.ToLowerInvariant()) }
  }
}

function Move-Entry([string]$Source, [string]$Destination) {
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  $flags = Get-Entry $Source
  if ($null -eq $flags) { throw "Update move source is missing: $Source" }
  do {
    try {
      if ($flags -band [IO.FileAttributes]::Directory) { [IO.Directory]::Move($Source, $Destination) }
      else { [IO.File]::Move($Source, $Destination) }
      return
    } catch {
      $cause = $_.Exception.GetBaseException()
      if (@(5, 32, 33, 145) -notcontains ($cause.HResult -band 65535) -or [DateTime]::UtcNow -ge $deadline) { throw }
      Start-Sleep -Milliseconds 250
    }
  } while ($true)
}

function Switch-Application($Job, $Prepared) {
  Assert-Directory $Job.appDir
  Assert-Directory $Job.workRoot
  $stage = Join-Path $Job.workRoot 'next'
  $backup = Join-Path $Job.workRoot 'previous'
  Assert-File (Join-Path $Job.appDir $Job.executable)
  $files = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
  Get-FileInventory $stage '' $files
  if ($files.Count -ne $Prepared.files.Count) { throw 'Prepared Windows update was modified.' }
  foreach ($record in $Prepared.files) {
    if ($record.Count -ne 2 -or -not $files.ContainsKey($record[0]) -or $files[$record[0]] -cne $record[1]) {
      throw 'Prepared Windows update was modified.'
    }
    $files.Remove($record[0]) | Out-Null
  }

  $managed = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($name in $Prepared.managedEntries) { $managed.Add($name) | Out-Null }
  $data = @(
    foreach ($path in [IO.Directory]::EnumerateFileSystemEntries($Job.appDir)) {
      $name = [IO.Path]::GetFileName($path)
      if ($name -ieq 'data' -or -not $managed.Contains($name)) {
        if ($null -ne (Get-Entry (Join-Path $stage $name))) { throw "Update would overwrite an unmanaged file: $name" }
        $name
      }
    }
  )
  $moved = [Collections.Generic.List[string]]::new()
  Move-Entry $Job.appDir $backup
  try {
    foreach ($name in $data) {
      Move-Entry (Join-Path $backup $name) (Join-Path $stage $name)
      $moved.Add($name)
    }
    Move-Entry $stage $Job.appDir
  } catch {
    $failure = $_.Exception.Message
    try {
      for ($index = $moved.Count - 1; $index -ge 0; $index--) {
        Move-Entry (Join-Path $stage $moved[$index]) (Join-Path $backup $moved[$index])
      }
      Move-Entry $backup $Job.appDir
    } catch { throw "Windows update replacement failed: $failure; rollback failed: $($_.Exception.Message)" }
    throw "Windows update replacement failed: $failure"
  }
}

function Assert-TaskOwner($Owner, $Job) {
  foreach ($field in @('jobId', 'helperDirectory', 'workRoot', 'appId', 'appDir', 'executable', 'userDataDir', 'version', 'pid')) {
    if ($Owner.$field -cne $Job.$field) { throw 'Windows update task ownership changed.' }
  }
}

function Read-Control([string]$Path, [string]$JobId) {
  if (-not [IO.File]::Exists($Path)) { return $null }
  $control = Read-Json $Path
  if ($control.jobId -cne $JobId -or $control.action -cnotin @('install', 'cancel') -or
      $control.restart -isnot [bool]) { throw 'Invalid Windows update control.' }
  $control
}

function Quote-WindowsArgument([string]$Value) {
  '"' + ($Value -creplace '(\\*)"', '$1$1\"' -creplace '(\\+)$', '$1$1') + '"'
}

function Restart-Application($Job, [string]$Helper, [bool]$Restart) {
  $relaunchPath = Join-Path $Helper 'relaunch.json'
  $arguments = @(Quote-WindowsArgument ('--user-data-dir=' + $Job.userDataDir))
  if ([IO.File]::Exists($relaunchPath)) {
    $relaunch = Read-Json $relaunchPath
    if ($relaunch.jobId -cne $Job.jobId -or $relaunch.paths -isnot [array]) {
      throw 'Windows update relaunch request does not own its task.'
    }
    foreach ($externalPath in $relaunch.paths) {
      if ($externalPath -isnot [string] -or -not [IO.Path]::IsPathRooted($externalPath)) {
        throw 'Invalid Windows update relaunch path.'
      }
      $arguments += Quote-WindowsArgument $externalPath
    }
    $Restart = $true
  }
  if ($Restart) {
    $exe = Join-Path $Job.appDir $Job.executable
    Start-Process -FilePath $exe -WorkingDirectory $Job.appDir -ArgumentList $arguments -WindowStyle Normal
  }
}

function Watch-Application([string]$Helper) {
  Assert-Directory $Helper
  $job = Read-Json (Join-Path $Helper 'job.json')
  $prepared = Read-Json (Join-Path $Helper 'prepared.json')
  if ($job.schema -ne 1 -or $job.jobId -cnotmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' -or
      [IO.Path]::GetFileName($Helper) -cne ('velaros-update-helper-' + $job.jobId) -or
      $Helper -ine $job.helperDirectory -or $prepared.jobId -cne $job.jobId -or
      $job.workRoot -cne $prepared.workRoot -or
      $job.workRoot -ine (Join-Path ([IO.Path]::GetDirectoryName($job.appDir)) ('.velaros-update-' + $job.jobId)) -or
      $job.version -cnotmatch '^\d+\.\d+\.\d+(?:-[\w.-]+)?$' -or
      [IO.Path]::GetFileName($job.executable) -cne $job.executable -or $job.executable -notmatch '\.exe$' -or
      $job.installOnExit -isnot [bool]) { throw 'Invalid Windows update handoff.' }

  $ownerPath = Join-Path $job.userDataDir 'windows-update-owner.json'
  Assert-TaskOwner (Read-Json $ownerPath) $job
  $controlPath = Join-Path $Helper 'control.json'
  $exe = Join-Path $job.appDir $job.executable
  $parent = [Diagnostics.Process]::GetProcessById($job.pid)
  try {
    $null = $parent.Handle
    if ($parent.HasExited -or $parent.MainModule.FileName -ine $exe) {
      throw 'Windows update parent does not match the installed application.'
    }
    Write-Json (Join-Path $Helper ('observer-ready-' + $job.jobId + '.json')) @{
      jobId = $job.jobId; workerPid = $PID
    }
    while (-not $parent.WaitForExit(100)) {
      $control = Read-Control $controlPath $job.jobId
      if ($null -ne $control -and $control.action -ceq 'cancel') { return }
    }
  } finally { $parent.Dispose() }

  Assert-TaskOwner (Read-Json $ownerPath) $job
  $control = Read-Control $controlPath $job.jobId
  if ($null -ne $control -and $control.action -ceq 'cancel') { return }
  $install = $job.installOnExit -or ($null -ne $control -and $control.action -ceq 'install')
  $restart = $null -ne $control -and $control.restart
  $receipt = [ordered]@{
    schema = 1; jobId = $job.jobId; helperDirectory = $Helper; workRoot = $job.workRoot
    version = $job.version; workerExited = $true; success = $false
    cancelled = -not $install; error = ''
  }
  if ($install) {
    try {
      Switch-Application $job $prepared
      $receipt.success = $true
    } catch { $receipt.error = $_.Exception.Message }
  }
  Write-Json (Join-Path $Helper 'terminal.json') @{
    jobId = $job.jobId; success = $receipt.success; cancelled = $receipt.cancelled
  }
  $resultPath = Join-Path $job.userDataDir ('windows-update-result-' + $job.jobId + '.json')
  Write-Json $resultPath $receipt
  if ($receipt.success -or $receipt.cancelled -or
      ($null -eq (Get-Entry (Join-Path $job.workRoot 'previous')) -and [IO.File]::Exists($exe))) {
    Restart-Application $job $Helper $restart
  }
}

if ($MyInvocation.InvocationName -ne '.') {
  try {
    $root = [IO.Path]::GetFullPath($Target)
    if ($Operation -eq 'watch') { Watch-Application $root }
    else { Manage-Data $root }
  } catch {
    if ($Operation -eq 'watch') {
      Write-Json (Join-Path $Target 'helper-error.json') @{ error = $_.Exception.Message }
    }
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
  }
}
