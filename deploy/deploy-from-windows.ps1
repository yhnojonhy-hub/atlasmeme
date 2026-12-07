# Empacotamento offline: -PackageOnly -ArchivePath C:\temp\atlas.tgz
[CmdletBinding(DefaultParameterSetName = 'Deploy')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Deploy')][Alias('Host')][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9.-]*$')][string]$RemoteHost,
  [Parameter(Mandatory, ParameterSetName = 'Deploy')][ValidatePattern('^[a-zA-Z0-9_][a-zA-Z0-9_-]*$')][string]$User,
  [Parameter(Mandatory, ParameterSetName = 'Package')][switch]$PackageOnly,
  [Parameter(Mandatory, ParameterSetName = 'Package')][string]$ArchivePath,
  [ValidateSet('Prod','Base','BaseCaddy')][string]$Mode = 'Prod',
  [ValidatePattern('^/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$')]
  [string]$RemoteDir = "/opt/farol",
  # Opcional: confira a porta publicada. Quem escolhe a porta e o volume é o manifesto.
  [ValidateRange(1,65535)][int]$Port
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$id = [Guid]::NewGuid().ToString("N")
$tmp = Join-Path ([IO.Path]::GetTempPath()) "atlas-$id.tgz"
$list = "$tmp.list"
function Invoke-Checked([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Exe falhou (codigo $LASTEXITCODE)." }
}
function Get-SourceFiles([string]$Directory, [string[]]$Extensions) {
  foreach ($item in (Get-ChildItem -LiteralPath $Directory -Force)) {
    if ($item.Name.StartsWith('.') -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    if ($item.PSIsContainer) { Get-SourceFiles $item.FullName $Extensions }
    elseif ($Extensions -contains $item.Extension) { $item.FullName.Substring($root.Length + 1).Replace('\','/') }
  }
}
try {
  $files = @('Dockerfile','.dockerignore','Caddyfile','docker-compose.yml','next.config.ts','tsconfig.json','package.json','package-lock.json',
    'deploy/docker-compose.prod.yml','deploy/activate.sh','deploy/entrypoint.sh','deploy/vm-setup.sh','deploy/nginx-farol.conf',
    'deploy/volume.py','deploy/seed/projects.json')
  foreach ($dir in @('src','public','deploy','deploy/seed')) {
    if ((Get-Item -LiteralPath (Join-Path $root $dir)).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Diretorio vinculado: $dir" }
  }
  $files += Get-SourceFiles (Join-Path $root 'src') @('.ts','.tsx','.css')
  $files += Get-SourceFiles (Join-Path $root 'public') @('.png','.svg','.webp','.jpg')
  foreach ($name in $files) {
    $item = Get-Item -LiteralPath (Join-Path $root $name) -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Arquivo invalido: $name" }
  }
  [IO.File]::WriteAllLines($list, [string[]]$files, [Text.UTF8Encoding]::new($false))
  Invoke-Checked tar @('-czf',$tmp,'-C',$root,'-T',$list)
  if ($PackageOnly) {
    [IO.File]::Copy($tmp, $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArchivePath), $false)
    Write-Output "Pacote local verificado: $ArchivePath (nenhuma conexao)."
    return
  }
  $target = "$User@$RemoteHost"
  $release = "$RemoteDir/releases/$id"
  Invoke-Checked ssh @($target,"umask 077 && test -s '$RemoteDir/.env' && mkdir -p '$RemoteDir/releases' && mkdir '$release'")
  Invoke-Checked scp @($tmp,"${target}:$release/source.tgz")
  Invoke-Checked ssh @($target,"set -eu; umask 077; cd '$release'; tar -xzf source.tgz; rm source.tgz; ln -s '$RemoteDir/.env' .env; bash deploy/activate.sh '$Mode' '$Port'")
  Write-Output "Deploy $Mode saudavel: $release. Acesso publico pelo proxy."
} finally {
  foreach ($file in @($list,$tmp)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
}
