$ErrorActionPreference = 'SilentlyContinue'
# 机器上可能同时跑着好几个 java.exe（别的工具、第二个服务端）。以前这里取"第一个 java"，
# 而 Node 侧的 javaProc() 取的是 tasklist 的第一个，两边可能不是同一个进程 ——
# 轮换过 RCON 密码后 creds() 拿 pid 一比就误判，表现成面板所有指令静默失效。
# 所以：多于一个 java 时按命令行里有没有本项目路径来认。
$root = Split-Path -Parent $PSScriptRoot
$all = @(Get-Process -Name java)
$p = $null
if ($all.Count -eq 0) { Write-Output '{"java":false}'; exit }
if ($all.Count -eq 1) {
  $p = $all[0]
} else {
  $needle = '\' + (Split-Path -Leaf $root) + '\'
  foreach ($c in Get-CimInstance Win32_Process -Filter "Name='java.exe'") {
    if ($c.CommandLine -and $c.CommandLine -like "*$needle*") {
      $p = Get-Process -Id $c.ProcessId
      break
    }
  }
  if ($null -eq $p) { $p = Get-Process -Id ($all | Sort-Object WorkingSet64 -Descending | Select-Object -First 1).Id }
}
if ($null -eq $p) { Write-Output '{"java":false}'; exit }
$os = Get-CimInstance Win32_OperatingSystem
$out = [ordered]@{
  java          = $true
  pid           = $p.Id
  cpuSeconds    = [math]::Round($p.CPU, 2)
  workingSetMB  = [math]::Round($p.WorkingSet64 / 1MB)
  privateMB     = [math]::Round($p.PrivateMemorySize64 / 1MB)
  threads       = $p.Threads.Count
  started       = $p.StartTime.ToString('yyyy-MM-dd HH:mm:ss')
  uptimeSec     = [math]::Round(((Get-Date) - $p.StartTime).TotalSeconds)
  freeMB        = [math]::Round($os.FreePhysicalMemory / 1KB)
}
$json = $out | ConvertTo-Json -Compress
Write-Output $json
