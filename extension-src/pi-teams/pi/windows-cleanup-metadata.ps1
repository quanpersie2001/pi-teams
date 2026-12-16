param(
  [Parameter(Mandatory=$true)][string]$Path,
  [Parameter(Mandatory=$true)][ValidateSet('Root', 'Batch', 'Probe')][string]$Mode
)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
# Do not autoload a security module from the project or a user-controlled module path.
$trustedModules = Join-Path $PSHOME 'Modules'
$env:PSModulePath = $trustedModules
Import-Module -Name (Join-Path $trustedModules 'Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1') -ErrorAction Stop -Force
function Get-Sid([object]$Identity) {
  if ($Identity -is [string]) { $Identity = [Security.Principal.NTAccount]::new($Identity) }
  if ($Identity -is [Security.Principal.SecurityIdentifier]) { return $Identity.Value }
  return $Identity.Translate([Security.Principal.SecurityIdentifier]).Value
}
function Assert-PlainDirectory([string]$Target) {
  $attributes = [IO.File]::GetAttributes($Target)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse-point' }
  if (($attributes -band [IO.FileAttributes]::Directory) -eq 0) { throw 'non-directory' }
}
function Assert-Ancestors([string]$Target) {
  $volume = [IO.Path]::GetPathRoot($Target)
  if ([string]::IsNullOrWhiteSpace($volume)) { throw 'invalid-root' }
  $current = $volume
  Assert-PlainDirectory $current
  foreach ($part in $Target.Substring($volume.Length).Split([char[]]@([IO.Path]::DirectorySeparatorChar), [StringSplitOptions]::RemoveEmptyEntries)) {
    $current = [IO.Path]::Combine($current, $part)
    Assert-PlainDirectory $current
  }
}
function Assert-Acl([string]$Target, [bool]$Private, [bool]$AllowDefaultOwner = $false) {
  $acl = Get-Acl -LiteralPath $Target
  $ownerSid = Get-Sid $acl.Owner
  if ($ownerSid -ne $script:sid -and (($Private -and -not $AllowDefaultOwner) -or -not $script:adminDefaultOwner -or $ownerSid -ne $script:tokenOwnerSid)) { throw 'wrong-owner' }
  if ($Private -and -not $acl.AreAccessRulesProtected -and $Target -eq $script:gcPath) { throw 'unprotected-metadata-leaf' }
  $fullControl = $false
  $rules = @($acl.Access)
  if ($rules.Count -eq 0) { throw 'empty-or-null-dacl' }
  foreach ($rule in $rules) {
    $ruleSid = Get-Sid $rule.IdentityReference
    $allow = $rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow
    $full = (($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl)
    if ($Private) {
      if ($ruleSid -ne $script:sid -or -not $allow -or -not $full) { throw 'unsafe-metadata-ace' }
      $fullControl = $true
    } elseif ($allow -and $ruleSid -ne $script:sid -and $ruleSid -ne 'S-1-5-18' -and $ruleSid -ne 'S-1-5-32-544') {
      if (([int]$rule.FileSystemRights -band $script:writeMask) -ne 0) { throw 'untrusted-root-write-ace' }
    }
  }
  if ($Private -and -not $fullControl) { throw 'missing-user-full-control' }
}
function Get-UnixMilliseconds([DateTime]$Time) {
  # Decimal tick conversion avoids the millisecond-boundary rounding of TimeSpan.TotalMilliseconds.
  return [decimal]($Time.Ticks - [DateTime]::new(1970,1,1,0,0,0,[DateTimeKind]::Utc).Ticks) / 10000
}
function Repair-CreatedEntry([object]$Receipt) {
  if ($Receipt.path -isnot [string] -or $Receipt.dev -isnot [string] -or $Receipt.ino -isnot [string]) { throw 'invalid-creation-receipt' }
  $target = [IO.Path]::GetFullPath($Receipt.path)
  if (-not $target.StartsWith($script:gcPath + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'creation-outside-metadata' }
  Assert-Ancestors ([IO.Path]::GetDirectoryName($target))
  # Hold a no-follow, non-delete-sharing handle throughout owner normalization.
  $handle = [CleanupMetadataFileIdentity]::Open($target)
  try {
    $before = [CleanupMetadataFileIdentity]::Read($handle)
    if ($before[0] -ne $Receipt.dev -or $before[1] -ne $Receipt.ino -or (([uint32]$before[2] -band 1024) -ne 0)) { throw 'created-file-identity-mismatch' }
    $item = Get-Item -LiteralPath $target -Force
    if ($item.PSIsContainer -ne $Receipt.directory -or
        [Math]::Abs([double](Get-UnixMilliseconds $item.CreationTimeUtc) - [double]$Receipt.birthtimeMs) -gt 0.001 -or
        [Math]::Abs([double](Get-UnixMilliseconds $item.LastWriteTimeUtc) - [double]$Receipt.mtimeMs) -gt 0.001 -or
        (-not $item.PSIsContainer -and $item.Length -ne $Receipt.size)) { throw 'created-entry-changed' }
    Assert-Acl $target $true $true
    $acl = Get-Acl -LiteralPath $target
    if ((Get-Sid $acl.Owner) -ne $script:sid) {
      # Only the exact token-proven default owner is accepted above. Never edit the DACL.
      $acl.SetOwner($script:identity.User)
      Set-Acl -LiteralPath $target -AclObject $acl
    }
    Assert-Acl $target $true
    $after = [CleanupMetadataFileIdentity]::Read($handle)
    if ($before[0] -ne $after[0] -or $before[1] -ne $after[1] -or (([uint32]$after[2] -band 1024) -ne 0)) { throw 'created-file-changed' }
  } finally { $handle.Dispose() }
}
function Get-CallerPath([string]$Target) {
  # .NET Framework expands 8.3 aliases while Node retains the caller's spelling.
  # Access checks still use native paths; serialize only verified descendants
  # back into the original root namespace, never accept arbitrary aliases.
  if (-not $Target.Equals($script:fullPath, [StringComparison]::OrdinalIgnoreCase) -and
      -not $Target.StartsWith($script:fullPath + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'evidence-outside-root' }
  return [string]::Concat($script:inputRoot, $Target.Substring($script:fullPath.Length))
}
# Evidence is bounded globally, including optional runtime subtrees. Never follow a reparse point.
$observed = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
function Observe([string]$Target, [bool]$Private) {
  if ($observed.ContainsKey($Target)) { return }
  if ($observed.Count -ge 4096) { throw 'path-evidence-bound-exceeded' }
  $attributes = [IO.File]::GetAttributes($Target)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse-point' }
  if ($Private) { Assert-Acl $Target $true }
  $directory = (($attributes -band [IO.FileAttributes]::Directory) -ne 0)
  $item = Get-Item -LiteralPath $Target -Force
  $size = 0
  if (-not $directory) { $size = $item.Length }
  $observed.Add($Target, [pscustomobject]@{
    path=(Get-CallerPath $Target); reparsePoint=$false; directory=$directory
    birthtimeMs=(Get-UnixMilliseconds $item.CreationTimeUtc)
    mtimeMs=(Get-UnixMilliseconds $item.LastWriteTimeUtc)
    size=$size
  })
}
function Observe-Tree([string]$Target, [bool]$Private) {
  Observe $Target $Private
  $stack = [Collections.Generic.Stack[string]]::new()
  if (([IO.File]::GetAttributes($Target) -band [IO.FileAttributes]::Directory) -ne 0) { $stack.Push($Target) }
  while ($stack.Count -gt 0) {
    $directory = $stack.Pop()
    Assert-PlainDirectory $directory
    foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
      Observe $child $Private
      if (([IO.File]::GetAttributes($child) -band [IO.FileAttributes]::Directory) -ne 0) { $stack.Push($child) }
    }
  }
}
try {
  $inputRoot = $Path.TrimEnd([IO.Path]::DirectorySeparatorChar)
  $fullPath = [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar)
  if ($Mode -eq 'Probe') {
    Assert-Ancestors ([IO.Path]::GetDirectoryName($fullPath))
    $attributes = [IO.File]::GetAttributes($fullPath)
    [pscustomobject]@{ reparsePoint=(($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) } | ConvertTo-Json -Compress
    exit 0
  }
  Assert-Ancestors $fullPath
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $sid = $identity.User.Value
  $adminSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
  $tokenOwnerSid = Get-Sid $identity.Owner
  $adminDefaultOwner = ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole($adminSid) -and ($tokenOwnerSid -eq $adminSid.Value)
  $writeMask = [int]([Security.AccessControl.FileSystemRights]::WriteData -bor [Security.AccessControl.FileSystemRights]::AppendData -bor [Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor [Security.AccessControl.FileSystemRights]::WriteAttributes -bor [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [Security.AccessControl.FileSystemRights]::Delete -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor [Security.AccessControl.FileSystemRights]::TakeOwnership)
  Assert-Acl $fullPath $false
  if ($Mode -eq 'Batch') {
    $gcPath = [IO.Path]::Combine($fullPath, '.gc-v1')
    Assert-Ancestors $gcPath
    Assert-Acl $gcPath $true
    $inputJson = [Console]::In.ReadToEnd()
    if ([Text.Encoding]::UTF8.GetByteCount($inputJson) -gt 32768) { throw 'request-bound-exceeded' }
    $request = ConvertFrom-Json -InputObject $inputJson
    $requested = $request.paths
    $created = $request.created
    if ($requested.Count -gt 4096 -or $created.Count -gt 4096) { throw 'request-count-exceeded' }
    if ($created.Count -gt 0) {
      Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class CleanupMetadataFileIdentity {
  [StructLayout(LayoutKind.Sequential)] private struct Info {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  public static SafeFileHandle Open(string path) {
    SafeFileHandle handle = CreateFileW(path, 0x80, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (handle.IsInvalid) { handle.Dispose(); throw new Win32Exception(Marshal.GetLastWin32Error()); }
    return handle;
  }
  public static string[] Read(SafeFileHandle handle) {
    Info info;
    if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
    ulong index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
    return new string[] { info.Volume.ToString(CultureInfo.InvariantCulture), index.ToString(CultureInfo.InvariantCulture), info.Attributes.ToString(CultureInfo.InvariantCulture) };
  }
}
'@
      foreach ($receipt in $created) { Repair-CreatedEntry $receipt }
    }
    Observe $fullPath $false
    Observe-Tree $gcPath $true
    foreach ($requestedPath in $requested) {
      if ($requestedPath -isnot [string] -or -not [IO.Path]::IsPathRooted($requestedPath)) { throw 'invalid-request-path' }
      $target = [IO.Path]::GetFullPath($requestedPath)
      if ($target -eq $fullPath) { Observe-Tree $target $false; continue }
      if (-not $target.StartsWith($fullPath + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'request-outside-root' }
      $current = $fullPath
      $missing = $false
      foreach ($part in $target.Substring($fullPath.Length + 1).Split([IO.Path]::DirectorySeparatorChar)) {
        Assert-PlainDirectory $current
        $current = [IO.Path]::Combine($current, $part)
        if (-not (Test-Path -LiteralPath $current)) { $missing = $true; break }
        Observe $current $false
      }
      if (-not $missing) { Observe-Tree $target $false }
    }
  }
  Assert-Ancestors $fullPath
  Assert-Acl $fullPath $false
  $output = [pscustomobject]@{ safe=$true; paths=@($observed.Values) } | ConvertTo-Json -Depth 4 -Compress
  if ([Text.Encoding]::UTF8.GetByteCount($output) -gt 2097152) { throw 'output-bound-exceeded' }
  [Console]::Out.WriteLine($output)
} catch {
  [Console]::Error.WriteLine('Windows cleanup metadata safety proof failed.')
  exit 1
}
