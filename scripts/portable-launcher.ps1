# Portable folder launcher for Windows. Checks the WebView2 runtime without PATH lookup.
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

$app = Join-Path $PSScriptRoot 'perchance-t2i.exe'
if (-not (Test-Path -LiteralPath $app -PathType Leaf)) {
    Show-Notice "Could not find perchance-t2i.exe beside this launcher. Extract the complete portable package to one folder and try again."
    exit 1
}
Start-Process -FilePath $app -WorkingDirectory $PSScriptRoot
