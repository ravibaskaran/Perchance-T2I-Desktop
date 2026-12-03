$ErrorActionPreference = 'Stop'
$launcherPath = Join-Path $PSScriptRoot 'portable-launcher.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($launcherPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw "Launcher parse failed: $($parseErrors[0].Message)" }
$function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-PythonCandidates' }, $true)
if (-not $function) { throw 'Get-PythonCandidates was not found in the launcher.' }
. ([scriptblock]::Create($function.Extent.Text))

function Test-Path { param($LiteralPath, $PathType) return $LiteralPath -eq 'C:\Program Files' }
function Get-ChildItem {
    param($LiteralPath, [switch]$Directory, $Filter, $ErrorAction)
    if ($LiteralPath -eq 'C:\Program Files') { [pscustomobject]@{ FullName = 'C:\Program Files\Python315' } }
}

$candidates = @(Get-PythonCandidates -InstallRoots @('C:\Program Files') -LauncherOutput @(
    ' -V:3.20 C:\Program Files\Future Python\python.exe'
))
if ($candidates -notcontains 'C:\Program Files\Python315\python.exe') { throw 'Python315 under Program Files was not discovered.' }
if ($candidates -notcontains 'C:\Program Files\Future Python\python.exe') { throw 'A future launcher-listed Python version was not discovered.' }
Write-Output 'PASS: Python315 install and future py launcher paths are discovered.'
