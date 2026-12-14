# Druckt das Deckblatt (deckblatt.html mit deckblatt.svg) als deckblatt.pdf, alles in diesem Ordner: Edge (oder
# Chrome) ohne Fenster, A4 ohne Rand, ohne Kopf- und Fußzeile des Browsers. Eine vorhandene PDF wird überschrieben.
#
#   powershell -ExecutionPolicy Bypass -File bin\deckblatt\deckblatt.ps1

$ErrorActionPreference = 'Stop'

$html = Join-Path $PSScriptRoot 'deckblatt.html'
$pdf = Join-Path $PSScriptRoot 'deckblatt.pdf'

# Erster vorhandener Browser.
$browser = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $browser) {
    Write-Error 'Weder Edge noch Chrome gefunden.'
}

$url = ([System.Uri]$html).AbsoluteUri
$before = if (Test-Path $pdf) { (Get-Item $pdf).LastWriteTime } else { $null }
# Über Start-Process: Edge meldet auf stderr, das wäre in PowerShell 5.1 hier ein Fehler.
Start-Process -FilePath $browser -Wait -WindowStyle Hidden -ArgumentList @(
    '--headless', '--disable-gpu', '--no-pdf-header-footer', "`"--print-to-pdf=$pdf`"", $url
)

if (-not (Test-Path $pdf) -or (Get-Item $pdf).LastWriteTime -eq $before) {
    Write-Error "PDF wurde nicht erzeugt: $pdf"
}
Write-Output "Geschrieben: $pdf"
