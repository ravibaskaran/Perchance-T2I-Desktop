# Portable folder launcher for Windows. Checks WebView2 and Python without PATH lookup.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework

function Show-Notice([string]$Message) {
    [System.Windows.MessageBox]::Show($Message, 'Perchance T2I startup check', 'OK', 'Warning') | Out-Null
}

# Microsoft Edge Update's WebView2 Runtime client ID, in both registry views/scopes.
$webView2Id = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$webView2Found = $false
$registryPaths = @(
    "Registry::HKEY_CURRENT_USER\Software\Microsoft\EdgeUpdate\Clients\$webView2Id",
    "Registry::HKEY_LOCAL_MACHINE\Software\Microsoft\EdgeUpdate\Clients\$webView2Id",
    "Registry::HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\EdgeUpdate\Clients\$webView2Id"
)
foreach ($key in $registryPaths) {
    try {
        $pv = (Get-ItemProperty -LiteralPath $key -Name pv -ErrorAction Stop).pv
        if ($pv -and $pv -ne '0.0.0.0') { $webView2Found = $true; break }
    } catch { }
}
if (-not $webView2Found) {
    Show-Notice "Microsoft Edge WebView2 Runtime was not detected. Install the Evergreen WebView2 Runtime from Microsoft's official download page, then reopen this launcher.`n`nhttps://developer.microsoft.com/microsoft-edge/webview2/"
    exit 1
}

# Python 3.12+ is required by the bundled Colab bridge, but optional for other
# providers. Only probe absolute paths; never invoke executables found through PATH.
$python = $null
function Add-RootPath([System.Collections.Generic.List[string]]$Paths, [string]$Root, [string]$Child) {
    if ($Root) { $Paths.Add((Join-Path $Root $Child)) }
}
function Test-SupportedPython([string]$Executable) {
    try {
        $version = & $Executable -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>$null
        if ($LASTEXITCODE -eq 0 -and $version -match '^3\.(\d+)$' -and [int]$Matches[1] -ge 12) { return $true }
    } catch { }
    return $false
}

function Get-PythonCandidates([string[]]$InstallRoots, [string[]]$LauncherOutput) {
    $candidates = [System.Collections.Generic.List[string]]::new()
    foreach ($line in $LauncherOutput) {
        if ($line -match '(?i)(?<path>[A-Z]:\\.*?python(?:w)?\.exe)\s*$') {
            $candidates.Add($Matches.path)
        }
    }
    foreach ($root in $InstallRoots) {
        if (Test-Path -LiteralPath $root -PathType Container) {
            Get-ChildItem -LiteralPath $root -Directory -Filter 'Python*' -ErrorAction SilentlyContinue |
                ForEach-Object { $candidates.Add((Join-Path $_.FullName 'python.exe')) }
        }
    }
    return $candidates
}

$pythonCandidates = [System.Collections.Generic.List[string]]::new()
Add-RootPath $pythonCandidates $PSScriptRoot 'colabimageapi\.venv\Scripts\python.exe'
Add-RootPath $pythonCandidates $PSScriptRoot 'python\python.exe'
$windowsRoot = if ($env:WINDIR) { $env:WINDIR } else { [Environment]::GetFolderPath('Windows') }
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [Environment]::GetFolderPath('LocalApplicationData') }
$programFiles = if ($env:ProgramFiles) { $env:ProgramFiles } else { [Environment]::GetFolderPath('ProgramFiles') }
$programFilesX86 = if (${env:ProgramFiles(x86)}) { ${env:ProgramFiles(x86)} } else { [Environment]::GetFolderPath('ProgramFilesX86') }
$pyLaunchers = [System.Collections.Generic.List[string]]::new()
Add-RootPath $pyLaunchers $windowsRoot 'py.exe'
Add-RootPath $pyLaunchers $localAppData 'Programs\Python\Launcher\py.exe'
$launcherOutput = [System.Collections.Generic.List[string]]::new()
foreach ($launcher in $pyLaunchers) {
    if (Test-Path -LiteralPath $launcher -PathType Leaf) {
        try { & $launcher -0p 2>$null | ForEach-Object { $launcherOutput.Add([string]$_) } } catch { }
    }
}
$installRoots = [System.Collections.Generic.List[string]]::new()
Add-RootPath $installRoots $localAppData 'Programs\Python'
if ($programFiles) { $installRoots.Add($programFiles) }
if ($programFilesX86) { $installRoots.Add($programFilesX86) }
Get-PythonCandidates -InstallRoots $installRoots -LauncherOutput $launcherOutput |
    ForEach-Object { $pythonCandidates.Add($_) }
foreach ($candidate in $pythonCandidates) {
    if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and (Test-SupportedPython $candidate)) {
        $python = (Resolve-Path -LiteralPath $candidate).Path
        break
    }
}
if (-not $python) {
    $choice = [System.Windows.MessageBox]::Show(
        "Python 3.12 or newer was not detected. The Colab/local Python provider may not work until a supported Python is installed or bundled. Other providers can still run.`n`nContinue and open the app?",
        'Python not found', 'YesNo', 'Warning')
    if ($choice -ne 'Yes') { exit 1 }
} else {
    Write-Host "Supported Python interpreter detected at $python. This does not confirm the Colab bridge environment is complete."
}

$app = Join-Path $PSScriptRoot 'perchance-t2i.exe'
if (-not (Test-Path -LiteralPath $app -PathType Leaf)) {
    Show-Notice "Could not find perchance-t2i.exe beside this launcher. Extract the complete portable package to one folder and try again."
    exit 1
}
Start-Process -FilePath $app -WorkingDirectory $PSScriptRoot
