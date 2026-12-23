'use strict';

const { AppError, int } = require('./common.cjs');

const LINUX_COLLECT_SCRIPT = String.raw`export LC_ALL=C
printf '__SHELLSCOPE_META__\n'
uname -s 2>/dev/null
hostname 2>/dev/null
cat /proc/uptime 2>/dev/null
uname -r 2>/dev/null
. /etc/os-release 2>/dev/null; printf '%s\n' "$PRETTY_NAME"
printf '__SHELLSCOPE_CPU__\n'
cpu_snapshot() { awk '/^cpu / { total=0; for (i=2; i<=NF; i++) total += $i; print total, $5+$6, $2+$3, $4+$7+$8 }' /proc/stat 2>/dev/null; }
read cpu_total_1 cpu_idle_1 cpu_user_1 cpu_sys_1 <<CPU1
$(cpu_snapshot)
CPU1
sleep 1
read cpu_total_2 cpu_idle_2 cpu_user_2 cpu_sys_2 <<CPU2
$(cpu_snapshot)
CPU2
awk -v t1="$cpu_total_1" -v i1="$cpu_idle_1" -v u1="$cpu_user_1" -v s1="$cpu_sys_1" -v t2="$cpu_total_2" -v i2="$cpu_idle_2" -v u2="$cpu_user_2" -v s2="$cpu_sys_2" 'BEGIN { dt=t2-t1; di=i2-i1; if (dt>0) { printf "%.2f\n", (dt-di)*100/dt; printf "%.2f\n", (u2-u1)*100/dt; printf "%.2f\n", (s2-s1)*100/dt } else { print "0"; print "0"; print "0" } }'
nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null
cat /proc/loadavg 2>/dev/null
printf '__SHELLSCOPE_MEMORY__\n'
free -b 2>/dev/null
printf '__SHELLSCOPE_DISK__\n'
df -P -B1 2>/dev/null
printf '__SHELLSCOPE_NETWORK__\n'
cat /proc/net/dev 2>/dev/null
printf '__SHELLSCOPE_GPU__\n'
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null
else
  gpu_index=0
  for card in /sys/class/drm/card*; do
    card_name=$(basename "$card")
    case "$card_name" in card[0-9]|card[0-9][0-9]|card[0-9][0-9][0-9]) ;; *) continue ;; esac
    [ -e "$card/device/gpu_busy_percent" ] || continue
    busy=$(cat "$card/device/gpu_busy_percent" 2>/dev/null || echo 0)
    vram_used=$(cat "$card/device/mem_info_vram_used" 2>/dev/null || echo 0)
    vram_total=$(cat "$card/device/mem_info_vram_total" 2>/dev/null || echo 0)
    vram_temp=$(cat "$card"/device/hwmon/hwmon*/temp1_input 2>/dev/null | head -1)
    printf '%s,%s,%s,%s,%s,%s\n' "$gpu_index" 'AMD GPU' "$busy" "$(awk -v v="$vram_used" 'BEGIN{printf "%.0f", v/1048576}')" "$(awk -v v="$vram_total" 'BEGIN{printf "%.0f", v/1048576}')" "$(awk -v t="$vram_temp" 'BEGIN{printf "%.0f", t/1000}')"
    gpu_index=$((gpu_index+1))
  done
fi
printf '__SHELLSCOPE_GPU_EXTRA__\n'
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=index,power.draw --format=csv,noheader,nounits 2>/dev/null | sed 's/^/power,/'
  nvidia-smi --query-gpu=index,utilization.memory --format=csv,noheader,nounits 2>/dev/null | sed 's/^/memutil,/'
  nvidia-smi --query-gpu=index,fan.speed --format=csv,noheader,nounits 2>/dev/null | sed 's/^/fan,/'
  nvidia-smi --query-gpu=index,gpu_uuid --format=csv,noheader 2>/dev/null | sed 's/^/uuid,/'
else
  gpu_index=0
  for card in /sys/class/drm/card*; do
    card_name=$(basename "$card")
    case "$card_name" in card[0-9]|card[0-9][0-9]|card[0-9][0-9][0-9]) ;; *) continue ;; esac
    [ -e "$card/device/gpu_busy_percent" ] || continue
    vram_used=$(cat "$card/device/mem_info_vram_used" 2>/dev/null || echo 0)
    vram_total=$(cat "$card/device/mem_info_vram_total" 2>/dev/null || echo 0)
    printf 'memutil,%s,%s\n' "$gpu_index" "$(awk -v v="$vram_used" -v t="$vram_total" 'BEGIN{printf "%.0f", ((t>0)?(v/t*100):(0))}')"
    gpu_index=$((gpu_index+1))
  done
fi
printf '__SHELLSCOPE_GPU_PROCS__\n'
if command -v nvidia-smi >/dev/null 2>&1; then
  gpu_procs=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null)
  if [ -z "$gpu_procs" ]; then
    gpu_procs=$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null)
  fi
  printf '%s\n' "$gpu_procs"
fi
printf '__SHELLSCOPE_GPU_INFO__\n'
lspci 2>/dev/null | grep -iE 'vga|3d|display'
printf '__SHELLSCOPE_END__\n'
`;

const WINDOWS_COLLECT_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$cpus = @(Get-CimInstance Win32_Processor)
$cpuUsage = 0
if ($cpus.Count -gt 0) { $cpuUsage = [math]::Round((($cpus | Measure-Object -Property LoadPercentage -Average).Average), 2) }
$totalMemory = [uint64]$os.TotalVisibleMemorySize * 1024
$freeMemory = [uint64]$os.FreePhysicalMemory * 1024
$usedMemory = $totalMemory - $freeMemory
$disks = @()
try {
  $disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
    $size = [uint64]$_.Size
    $free = [uint64]$_.FreeSpace
    [pscustomobject]@{ filesystem=$_.FileSystem; mount=$_.DeviceID; total=$size; used=($size-$free); available=$free; percent=$(if ($size -gt 0) { [math]::Round(($size-$free)*100/$size,2) } else { 0 }) }
  })
} catch {}
$interfaces = @()
try {
  $interfaces = @(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface | Where-Object { $_.Name -ne 'Loopback Pseudo-Interface 1' } | ForEach-Object {
    [pscustomobject]@{ name=$_.Name; rx=[uint64]$_.BytesReceivedPersec; tx=[uint64]$_.BytesSentPersec }
  })
} catch {}
$gpuText = ''
$gpuExtraText = ''
$gpuProcText = ''
try {
  $gpuCommand = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if ($gpuCommand) {
    $gpuText = (& nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>$null) -join [Environment]::NewLine
    $extraLines = @()
    $fields = [ordered]@{ power='power.draw'; memutil='utilization.memory'; fan='fan.speed' }
    foreach ($entry in $fields.GetEnumerator()) {
      try {
        $rows = @(& nvidia-smi --query-gpu=('index,' + $entry.Value) --format=csv,noheader,nounits 2>$null)
        foreach ($row in $rows) { if ($row) { $extraLines += ($entry.Key + ',' + $row) } }
      } catch {}
    }
    $gpuExtraText = $extraLines -join [Environment]::NewLine
    $uuidRows = @(& nvidia-smi --query-gpu=index,gpu_uuid --format=csv,noheader 2>$null)
    $uuidLines = @($uuidRows | ForEach-Object { if ($_) { 'uuid,' + $_ } })
    $gpuExtraText = (@($gpuExtraText) + $uuidLines) -join [Environment]::NewLine
    $procRows = @(& nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>$null)
    if ((($procRows | Where-Object { $_ }) -join '') -eq '') {
      $procRows = @(& nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits 2>$null)
    }
    $gpuProcText = $procRows -join [Environment]::NewLine
  }
} catch {}
$gpuInfoText = ''
try {
  $gpuInfoText = @(Get-CimInstance Win32_VideoController -ErrorAction Stop | ForEach-Object { "$($_.Name) [$($_.AdapterCompatibility)] $([math]::Round($_.AdapterRAM/1GB, 1)) GB" }) -join [Environment]::NewLine
} catch {}
[pscustomobject]@{
  kind='windows'
  hostname=$env:COMPUTERNAME
  uptime=[math]::Round(((Get-Date) - $os.LastBootUpTime).TotalSeconds, 0)
  cpu=@{ usage=$cpuUsage; cores=$cpus.Count; load=@() }
  memory=@{ used=[uint64]$usedMemory; total=[uint64]$totalMemory; free=[uint64]$freeMemory; available=[uint64]$freeMemory; percent=$(if ($totalMemory -gt 0) { [math]::Round($usedMemory*100/$totalMemory,2) } else { 0 }) }
  disk=@{ used=[uint64](($disks | Measure-Object -Property used -Sum).Sum); total=[uint64](($disks | Measure-Object -Property total -Sum).Sum); percent=0; partitions=$disks }
  network=@{ rx=[uint64](($interfaces | Measure-Object -Property rx -Sum).Sum); tx=[uint64](($interfaces | Measure-Object -Property tx -Sum).Sum); interfaces=$interfaces }
  gpuText=$gpuText
  gpuExtraText=$gpuExtraText
  gpuProcText=$gpuProcText
  gpuInfoText=$gpuInfoText
} | ConvertTo-Json -Depth 8 -Compress
`;

const WINDOWS_PROCESSES_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
@(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, @{Name='memory';Expression={[uint64]$_.WorkingSetSize}}, CommandLine) | ConvertTo-Json -Depth 4 -Compress
`;

function section(output, name, nextName) {
  const start = output.indexOf(`__SHELLSCOPE_${name}__\n`);
  if (start < 0) return '';
  const from = start + `__SHELLSCOPE_${name}__\n`.length;
  const end = nextName ? output.indexOf(`__SHELLSCOPE_${nextName}__\n`, from) : output.indexOf('__SHELLSCOPE_END__\n', from);
  return output.slice(from, end < 0 ? output.length : end).trim();
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function percent(used, total) {
  return total > 0 ? Math.round(used / total * 1000) / 10 : 0;
}

function csvCells(text) {
  return String(text || '').trim() ? String(text).trim().split(/\r?\n/) : [];
}

function gpuNumber(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed || /^\[?N\/A\]?$/i.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// nvidia-smi keeps the device name free of commas, but lspci style names may contain them,
// so the trailing numeric columns are read from the end and the name is whatever is left.
function parseGpuDevices(text) {
  return csvCells(text).flatMap((line) => {
    const cells = line.split(',').map((cell) => cell.trim());
    if (cells.length < 6) return [];
    const numeric = cells.slice(-4);
    return [{
      index: gpuNumber(cells[0]),
      name: cells.slice(1, cells.length - 4).join(', ') || 'GPU',
      usage: gpuNumber(numeric[0]),
      memoryUsed: (gpuNumber(numeric[1]) || 0) * 1024 * 1024,
      memoryTotal: (gpuNumber(numeric[2]) || 0) * 1024 * 1024,
      temperature: gpuNumber(numeric[3])
    }];
  });
}

// nvidia-smi aborts the whole query when a single field is unsupported, so power,
// memory utilization and fan speed are fetched as separate tagged lines and merged by index.
function applyGpuExtras(devices, extraText) {
  const fields = { power: 'power', memutil: 'memoryUsage', fan: 'fanSpeed' };
  const uuids = new Map();
  csvCells(extraText).forEach((line) => {
    const cells = line.split(',').map((cell) => cell.trim());
    if (cells[0] === 'uuid') {
      if (cells[2]) uuids.set(cells[2], Number(cells[1]));
      return;
    }
    const field = fields[cells[0]];
    if (!field || cells.length < 2) return;
    const position = Number(cells[1]);
    const device = devices.find((item, index) => (item.index ?? index) === position);
    if (device) device[field] = gpuNumber(cells[2]);
  });
  return { devices, uuids };
}

function parseGpuProcesses(text, uuids = new Map()) {
  return csvCells(text).flatMap((line) => {
    const cells = line.split(',').map((cell) => cell.trim());
    const withUuid = /^GPU-/i.test(cells[0]);
    const pidIndex = withUuid ? 1 : 0;
    if (cells.length < pidIndex + 3) return [];
    const pid = Number(cells[pidIndex]);
    if (!Number.isSafeInteger(pid) || pid < 1) return [];
    const gpuUuid = withUuid ? cells[0] : '';
    return [{
      pid,
      gpuIndex: gpuUuid && uuids.has(gpuUuid) ? uuids.get(gpuUuid) : undefined,
      name: cells.slice(pidIndex + 1, cells.length - 1).join(', ') || '未知进程',
      memoryUsed: (gpuNumber(cells[cells.length - 1]) || 0) * 1024 * 1024
    }];
  });
}

function parseGpu(text, extraText, processText, infoText) {
  const extras = applyGpuExtras(parseGpuDevices(text), extraText);
  const devices = extras.devices;
  const processes = parseGpuProcesses(processText, extras.uuids);
  const detected = csvCells(infoText);
  if (!devices.length && !processes.length && !detected.length) return undefined;
  return { available: devices.length > 0, devices, processes, detected };
}

function parseLinux(output) {
  const meta = section(output, 'META', 'CPU').split(/\r?\n/);
  const cpu = section(output, 'CPU', 'MEMORY').split(/\r?\n/);
  const memory = section(output, 'MEMORY', 'DISK').split(/\r?\n/);
  const disk = section(output, 'DISK', 'NETWORK').split(/\r?\n/);
  const network = section(output, 'NETWORK', 'GPU').split(/\r?\n/);
  const gpu = parseGpu(
    section(output, 'GPU', 'GPU_EXTRA'),
    section(output, 'GPU_EXTRA', 'GPU_PROCS'),
    section(output, 'GPU_PROCS', 'GPU_INFO'),
    section(output, 'GPU_INFO', 'END')
  );
  let mem = { used: 0, total: 0, percent: 0, free: 0, available: 0, cached: 0, swapTotal: 0, swapUsed: 0 };
  const memLine = memory.find((line) => /^(Mem|内存|Memory)[：:]/.test(line.trim()));
  if (memLine) {
    const fields = memLine.split(/\s+/);
    const total = number(fields[1]);
    const available = fields.length > 6 ? number(fields[6]) : number(fields[3]) + number(fields[5]) + number(fields[6]);
    const used = Math.max(0, total - available);
    mem = { used, total, percent: percent(used, total), free: number(fields[3]), available, cached: number(fields[5]) };
  }
  const swapLine = memory.find((line) => /^(Swap|交换)[：:]/.test(line.trim()));
  if (swapLine) {
    const fields = swapLine.split(/\s+/);
    mem.swapTotal = number(fields[1]);
    mem.swapUsed = number(fields[2]);
  }
  const partitions = disk.slice(1).map((line) => {
    const match = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/);
    if (!match) return null;
    const total = number(match[2]);
    const used = number(match[3]);
    return { filesystem: match[1], total, used, available: number(match[4]), percent: percent(used, total), mount: match[6] };
  }).filter(Boolean);
  const interfaces = network.slice(2).map((line) => {
    const match = line.match(/^\s*([^:]+):\s*(.+)$/);
    if (!match) return null;
    const fields = match[2].trim().split(/\s+/);
    if (fields.length < 9) return null;
    return { name: match[1].trim(), rx: number(fields[0]), tx: number(fields[8]) };
  }).filter(Boolean);
  const nonLoopback = interfaces.filter((item) => item.name !== 'lo');
  const totals = (nonLoopback.length ? nonLoopback : interfaces).reduce((sum, item) => ({ rx: sum.rx + item.rx, tx: sum.tx + item.tx }), { rx: 0, tx: 0 });
  const diskTotal = partitions.reduce((sum, item) => sum + item.total, 0);
  const diskUsed = partitions.reduce((sum, item) => sum + item.used, 0);
  const load = (cpu[4] || '').split(/\s+/).slice(0, 3).map(number);
  return {
    os: 'linux',
    hostname: meta[1] || 'unknown',
    distro: meta[4] || '',
    kernel: meta[3] || '',
    uptime: number((meta[2] || '').split(/\s+/)[0]),
    cpu: { usage: number(cpu[0]), user: number(cpu[1]), system: number(cpu[2]), cores: Math.max(1, number(cpu[3], 1)), load },
    memory: mem,
    disk: { used: diskUsed, total: diskTotal, percent: percent(diskUsed, diskTotal), partitions },
    network: { ...totals, interfaces },
    ...(gpu ? { gpu } : {})
  };
}

function powershell(command) {
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(command, 'utf16le').toString('base64')}`;
}

function parseWindows(output) {
  const value = JSON.parse(output.trim());
  const disk = value.disk || {};
  const network = value.network || {};
  const result = {
    os: 'windows',
    hostname: String(value.hostname || 'unknown'),
    uptime: number(value.uptime),
    cpu: {
      usage: number(value.cpu?.usage),
      cores: Math.max(1, number(value.cpu?.cores, 1)),
      load: []
    },
    memory: { used: number(value.memory?.used), total: number(value.memory?.total), percent: number(value.memory?.percent, percent(number(value.memory?.used), number(value.memory?.total))), free: number(value.memory?.free), available: number(value.memory?.available), cached: 0, swapTotal: 0, swapUsed: 0 },
    disk: {
      used: number(disk.used),
      total: number(disk.total),
      percent: percent(number(disk.used), number(disk.total)),
      partitions: Array.isArray(disk.partitions) ? disk.partitions.map((item) => ({
        filesystem: String(item.filesystem || ''), mount: String(item.mount || ''), total: number(item.total), used: number(item.used), available: number(item.available), percent: number(item.percent)
      })) : []
    },
    network: {
      rx: number(network.rx),
      tx: number(network.tx),
      interfaces: Array.isArray(network.interfaces) ? network.interfaces.map((item) => ({ name: String(item.name || ''), rx: number(item.rx), tx: number(item.tx) })) : []
    }
  };
  const gpu = parseGpu(value.gpuText || '', value.gpuExtraText || '', value.gpuProcText || '', value.gpuInfoText || '');
  if (gpu) result.gpu = gpu;
  return result;
}

async function capture(run, command, timeout = 20000, allowFailure = false) {
  const result = await run(command, timeout);
  if (!allowFailure && result.code !== 0) throw new AppError(result.stderr.trim() || `Remote command failed with code ${result.code}`, 'MONITOR_COMMAND_FAILED');
  return result;
}

async function detectOS(run) {
  const osResult = await capture(run, 'uname -s 2>/dev/null || ver', 10000, true);
  const osName = osResult.stdout.trim().toLowerCase();
  if (osName.includes('linux')) return 'linux';
  if (osName.includes('windows') || osName.includes('microsoft')) return 'windows';
  throw new AppError('Remote monitoring supports only Linux and Windows', 'UNSUPPORTED_REMOTE_OS');
}

async function collectMonitor(run) {
  if (await detectOS(run) === 'linux') {
    const result = await capture(run, LINUX_COLLECT_SCRIPT, 30000);
    return parseLinux(result.stdout);
  }
  const result = await capture(run, powershell(WINDOWS_COLLECT_SCRIPT), 30000);
  return parseWindows(result.stdout);
}

async function listProcesses(run, limit) {
  const maxRows = int(limit, 'limit', { min: 1, max: 2000 });
  if (await detectOS(run) === 'linux') {
    const result = await capture(run, 'ps -eo pid=,ppid=,user=,pcpu=,pmem=,etime=,comm=,args=', 15000);
    return result.stdout.split(/\r?\n/).map((line) => {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8) return null;
      const pid = number(fields[0]);
      if (!Number.isSafeInteger(pid) || pid < 1) return null;
      return {
        pid,
        ppid: number(fields[1]),
        user: fields[2],
        cpu: number(fields[3]),
        memoryPercent: number(fields[4]),
        uptime: fields[5],
        name: fields[6],
        command: fields.slice(7).join(' ')
      };
    }).filter(Boolean).sort((a, b) => b.cpu - a.cpu || b.memoryPercent - a.memoryPercent).slice(0, maxRows);
  }
  const result = await capture(run, powershell(WINDOWS_PROCESSES_SCRIPT), 20000);
  const parsed = JSON.parse(result.stdout.trim() || '[]');
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter((item) => item && Number.isSafeInteger(Number(item.ProcessId))).map((item) => ({
    pid: Number(item.ProcessId),
    ppid: Number(item.ParentProcessId || 0),
    user: '',
    cpu: 0,
    memory: number(item.memory),
    memoryPercent: 0,
    uptime: '',
    name: String(item.Name || ''),
    command: String(item.CommandLine || '')
  })).sort((a, b) => b.memory - a.memory).slice(0, maxRows);
}

async function killProcess(run, pid) {
  const processId = int(pid, 'pid', { min: 2, max: 2147483647 });
  const windows = await detectOS(run) === 'windows';
  const command = windows
    ? powershell(`$ErrorActionPreference='Stop'; Stop-Process -Id ${processId} -Force; 'ok'`)
    : `kill -- ${processId}`;
  const result = await capture(run, command, 10000);
  return { pid: processId, killed: result.code === 0 };
}

module.exports = { collectMonitor, listProcesses, killProcess, parseLinux, parseWindows };
