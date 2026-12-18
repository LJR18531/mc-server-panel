$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'server-panel' } | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force
  Write-Output ("killed " + $_.ProcessId)
}
