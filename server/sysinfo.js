/* 1.7.158b 设备档案补全：中枢跑在宿主机器上，硬件档案由它自己补，
   比让客户端去猜（浏览器拿不到 CPU 型号 / 厂商）准得多。
   · osBuild：os.release()（Windows 上是 NT 内核版本，如 10.0.29728）
   · cpu / cores：os.cpus()
   · vendor / model：Windows 上查一次 Win32_ComputerSystem，进程内缓存（约 300ms，只查一次）
   只在「报告来自本机回环」时使用 —— 局域网另一台机器连过来时，这里读到的是宿主硬件，
   补上去等于写错档案，那种情况一律不补。 */

const os = require('os');
const { execFile } = require('child_process');

let hw = { vendor: '', model: '' };
let probed = false;
let probing = false;

function probeWindowsHardware() {
  if (probing || hw.vendor) return;
  probing = true;
  const ps = '(Get-CimInstance Win32_ComputerSystem | ForEach-Object { $_.Manufacturer + "|" + $_.Model })';
  try {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000, windowsHide: true },
      (err, stdout) => {
        probing = false;
        if (err || !stdout) return;
        const line = String(stdout).trim().split(/\r?\n/)[0] || '';
        const at = line.indexOf('|');
        if (at <= 0) return;
        hw = { vendor: line.slice(0, at).trim(), model: line.slice(at + 1).trim() };
      });
  } catch (e) { probing = false; }
}

/* 同步返回（vendor/model 首次可能还是空，后台查完下次就有） */
function collect() {
  if (!probed) { probed = true; if (process.platform === 'win32') probeWindowsHardware(); }
  const cpus = os.cpus() || [];
  return {
    osBuild: os.release(),
    cpu: String((cpus[0] && cpus[0].model) || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    cores: cpus.length,
    vendor: hw.vendor,
    model: hw.model
  };
}

/* ARM 自检：x64 包被 ARM64 Windows 以模拟方式跑起来时，process.arch 仍然是 x64，
   只查 process.arch 会漏判。真正的信号是系统级 PROCESSOR_ARCHITECTURE=ARM64。
   这个函数只做判断，不拦截（拦截在 NSIS 层做）。 */
function archCheck() {
  const sysArch = String(process.env.PROCESSOR_ARCHITECTURE || '').toUpperCase();
  const sysArchW6432 = String(process.env.PROCESSOR_ARCHITEW6432 || '').toUpperCase();
  const armSystem = sysArch === 'ARM64' || sysArchW6432 === 'ARM64';
  const runningX64 = process.arch === 'x64';
  return {
    processArch: process.arch,
    systemArch: sysArch || sysArchW6432 || 'unknown',
    armSystem: armSystem,
    emulated: armSystem && runningX64,
    note: armSystem
      ? (runningX64 ? 'ARM64 机器上跑的是 x64 包（模拟执行，性能和原生解码都可能打折）' : 'ARM64 原生包')
      : ''
  };
}

module.exports = { collect, archCheck };