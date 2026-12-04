const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

// Human-friendly Apple ProductType -> Marketing Name map (common iPhones & iPads)
const APPLE_MODELS = {
  'iPhone13,1': 'iPhone 12 mini', 'iPhone13,2': 'iPhone 12', 'iPhone13,3': 'iPhone 12 Pro', 'iPhone13,4': 'iPhone 12 Pro Max',
  'iPhone14,2': 'iPhone 13 Pro', 'iPhone14,3': 'iPhone 13 Pro Max', 'iPhone14,4': 'iPhone 13 mini', 'iPhone14,5': 'iPhone 13',
  'iPhone14,6': 'iPhone SE (3rd gen)', 'iPhone14,7': 'iPhone 14', 'iPhone14,8': 'iPhone 14 Plus',
  'iPhone15,2': 'iPhone 14 Pro', 'iPhone15,3': 'iPhone 14 Pro Max',
  'iPhone15,4': 'iPhone 15', 'iPhone15,5': 'iPhone 15 Plus',
  'iPhone16,1': 'iPhone 15 Pro', 'iPhone16,2': 'iPhone 15 Pro Max',
  'iPhone17,1': 'iPhone 16 Pro', 'iPhone17,2': 'iPhone 16 Pro Max', 'iPhone17,3': 'iPhone 16', 'iPhone17,4': 'iPhone 16 Plus',
  'iPhone17,5': 'iPhone 16e',
};

// Android package -> iOS Bundle ID mapping for Quick Apps dock
const ANDROID_TO_IOS_BUNDLE = {
  'com.google.android.youtube': 'com.google.ios.youtube',
  'com.google.android.apps.youtube.creator': 'com.google.ios.ytcreator',
  'com.facebook.katana': 'com.facebook.Facebook',
  'com.instagram.android': 'com.burbn.instagram',
  'com.android.chrome': 'com.google.chrome.ios',
};

let cachedTool = null;
let uxplayProc = null;

function execAsync(bin, args, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || stdout || err.message).trim()));
      resolve((stdout || '').trim());
    });
  });
}

async function detectToolchain(forceRefresh = false) {
  if (cachedTool && !forceRefresh) return cachedTool;

  const result = {
    ready: false,
    backend: null, // 'pymobiledevice3' | 'libimobiledevice' | null
    cmd: null,
    baseArgs: [],
    uxplayBin: null,
    appleDriverRunning: false,
  };

  // 1. Check Apple Mobile Device Service / Process in parallel with pymobiledevice3 detection
  const svcPromise = execAsync('powershell', [
    '-NoProfile', '-Command',
    '$s=(Get-Service -Name "*Apple*" -ErrorAction SilentlyContinue | Where-Object {$_.Status -eq "Running"}); $p=(Get-Process -Name "*Apple*" -ErrorAction SilentlyContinue); if($s -or $p){"Running"}else{"Stopped"}'
  ], 4000).then((s) => /running/i.test(s)).catch(() => false);

  // 2. Check pymobiledevice3 — prefer direct python.exe or pymobiledevice3.exe (never py.exe launcher which flashes a console pop-up!)
  const pyLocalDir = path.join(process.env.LOCALAPPDATA || '', 'Python');
  const directCandidates = [];
  if (fs.existsSync(pyLocalDir)) {
    try {
      for (const d of fs.readdirSync(pyLocalDir)) {
        const pExe = path.join(pyLocalDir, d, 'python.exe');
        if (fs.existsSync(pExe)) directCandidates.push({ cmd: pExe, baseArgs: ['-m', 'pymobiledevice3'] });
      }
    } catch (_) {}
  }
  const pmdCandidates = [
    ...directCandidates,
    { cmd: 'pymobiledevice3', baseArgs: [] },
    { cmd: 'python', baseArgs: ['-m', 'pymobiledevice3'] },
  ];
  for (const c of pmdCandidates) {
    try {
      await execAsync(c.cmd, [...c.baseArgs, 'version'], 8000);
      result.ready = true;
      result.backend = 'pymobiledevice3';
      result.cmd = c.cmd;
      result.baseArgs = c.baseArgs;
      break;
    } catch (_) {}
  }

  result.appleDriverRunning = await svcPromise;

  // 3. Fallback: check libimobiledevice (idevice_id)
  if (!result.ready) {
    try {
      await execAsync('idevice_id', ['-h'], 3000);
      result.ready = true;
      result.backend = 'libimobiledevice';
      result.cmd = 'idevice_id';
      result.baseArgs = [];
    } catch (_) {}
  }

  // 4. Optional AirPlay Mirroring receiver (UxPlay)
  const uxCandidates = [
    path.join(__dirname, 'tools', 'uxplay', 'uxplay-windows.exe'),
    path.join(__dirname, 'tools', 'uxplay', 'uxplay.exe'),
    path.join(__dirname, 'tools', 'uxplay.exe'),
    'uxplay-windows',
    'uxplay',
    'C:\\uxplay\\uxplay.exe',
  ];
  for (const u of uxCandidates) {
    if (u.includes('\\') && !fs.existsSync(u)) continue;
    try {
      await execAsync(u, ['-v'], 2500);
      result.uxplayBin = u;
      break;
    } catch (_) {
      if (u.includes('\\') && fs.existsSync(u)) {
        result.uxplayBin = u;
        break;
      }
    }
  }

  cachedTool = result;
  return result;
}

async function runPmd(args, timeoutMs = 12000) {
  const tc = await detectToolchain();
  if (!tc.ready || tc.backend !== 'pymobiledevice3') {
    throw new Error('pymobiledevice3 is not installed. Run: pip install pymobiledevice3');
  }
  return execAsync(tc.cmd, [...tc.baseArgs, ...args], timeoutMs);
}

function fmtBytesGb(bytes) {
  if (!bytes || isNaN(bytes)) return null;
  const gb = bytes / (1024 ** 3);
  return gb >= 100 ? `${Math.round(gb)}G` : `${gb.toFixed(1)}G`;
}

async function inspectIosDevicePmd(udid, usbOnline, wifiOnline, baseMeta = {}) {
  const modelCode = baseMeta.ProductType || '';
  const friendlyModel = APPLE_MODELS[modelCode] || baseMeta.DeviceName || modelCode || 'Apple iPhone';
  const info = {
    key: `ios:${udid}`,
    platform: 'ios',
    udid,
    model: friendlyModel,
    deviceName: baseMeta.DeviceName || friendlyModel,
    android: baseMeta.ProductVersion ? `iOS ${baseMeta.ProductVersion}` : 'iOS',
    usbSerial: usbOnline ? udid : null,
    usbState: usbOnline ? 'Online' : 'Offline',
    wifiSerial: wifiOnline ? `${udid.slice(0, 8)}… (Wi-Fi)` : null,
    wifiState: wifiOnline ? 'Online' : 'Offline',
    detectedWifiIp: null,
    battery: null,
    charging: false,
    ram: '—',
    storage: '—',
    online: usbOnline || wifiOnline,
    display: uxplayProc ? 'Live' : 'Stopped',
  };

  // Fetch battery & disk usage in parallel (non-fatal if locked/unpaired)
  const [batRaw, diskRaw] = await Promise.all([
    runPmd(['diagnostics', 'battery', 'single', '--udid', udid], 5000).catch(() => ''),
    runPmd(['lockdown', 'get', 'com.apple.disk_usage', '--udid', udid], 5000).catch(() => ''),
  ]);

  if (batRaw) {
    try {
      const bat = JSON.parse(batRaw);
      if (typeof bat.BatteryCurrentCapacity === 'number') info.battery = bat.BatteryCurrentCapacity;
      info.charging = Boolean(bat.IsCharging || bat.ExternalConnected);
    } catch (_) {}
  }

  if (diskRaw) {
    try {
      const d = JSON.parse(diskRaw);
      const avail = fmtBytesGb(d.TotalDataAvailable || d.AmountDataAvailable);
      const total = fmtBytesGb(d.TotalDiskCapacity || d.TotalDataCapacity);
      if (avail && total) info.storage = `${avail}/${total}`;
    } catch (_) {}
  }

  return info;
}

async function listIosFleet() {
  const tc = await detectToolchain();
  if (!tc.ready) return [];

  if (tc.backend === 'pymobiledevice3') {
    try {
      const raw = await runPmd(['usbmux', 'list'], 6000);
      const entries = JSON.parse(raw || '[]');
      if (!Array.isArray(entries) || !entries.length) return [];

      // Merge USB + Network (Wi-Fi) entries for the same UDID
      const byUdid = new Map();
      for (const e of entries) {
        const udid = e.UniqueDeviceID || e.Identifier;
        if (!udid) continue;
        const isWifi = String(e.ConnectionType || '').toLowerCase() === 'network';
        if (!byUdid.has(udid)) {
          byUdid.set(udid, { udid, usb: !isWifi, wifi: isWifi, meta: e });
        } else {
          const cur = byUdid.get(udid);
          if (isWifi) cur.wifi = true;
          else cur.usb = true;
          cur.meta = { ...cur.meta, ...e };
        }
      }

      return await Promise.all(
        Array.from(byUdid.values()).map((d) => inspectIosDevicePmd(d.udid, d.usb, d.wifi, d.meta))
      );
    } catch (_) {
      return [];
    }
  }

  if (tc.backend === 'libimobiledevice') {
    try {
      const [usbOut, netOut] = await Promise.all([
        execAsync('idevice_id', ['-l'], 4000).catch(() => ''),
        execAsync('idevice_id', ['-n'], 4000).catch(() => ''),
      ]);
      const usbSet = new Set(usbOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      const netSet = new Set(netOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      const all = new Set([...usbSet, ...netSet]);
      const devices = [];
      for (const udid of all) {
        let name = 'Apple iPhone';
        let ver = 'iOS';
        try {
          const infoOut = await execAsync('ideviceinfo', ['-u', udid], 4000);
          const nM = infoOut.match(/^DeviceName:\s*(.+)$/m);
          const pM = infoOut.match(/^ProductType:\s*(.+)$/m);
          const vM = infoOut.match(/^ProductVersion:\s*(.+)$/m);
          if (pM && APPLE_MODELS[pM[1].trim()]) name = APPLE_MODELS[pM[1].trim()];
          else if (nM) name = nM[1].trim();
          if (vM) ver = `iOS ${vM[1].trim()}`;
        } catch (_) {}
        devices.push({
          key: `ios:${udid}`,
          platform: 'ios',
          udid,
          model: name,
          deviceName: name,
          android: ver,
          usbSerial: usbSet.has(udid) ? udid : null,
          usbState: usbSet.has(udid) ? 'Online' : 'Offline',
          wifiSerial: netSet.has(udid) ? `${udid.slice(0, 8)}… (Wi-Fi)` : null,
          wifiState: netSet.has(udid) ? 'Online' : 'Offline',
          detectedWifiIp: null,
          battery: null,
          charging: false,
          ram: '—',
          storage: '—',
          online: true,
          display: uxplayProc ? 'Live' : 'Stopped',
        });
      }
      return devices;
    } catch (_) {
      return [];
    }
  }

  return [];
}

async function enableWifiSync(udid) {
  await runPmd(['lockdown', 'wifi-connections', '--udid', udid, 'on'], 8000);
  return 'Wi-Fi Sync enabled on iPhone (unplug USB on same Wi-Fi to stay connected)';
}

async function takeScreenshot(udid, outPath) {
  const tc = await detectToolchain();
  if (!tc.ready) throw new Error('iOS toolchain not installed (install pymobiledevice3 or libimobiledevice).');

  if (tc.backend === 'pymobiledevice3') {
    try {
      await runPmd(['developer', 'dvt', 'screenshot', '--udid', udid, outPath], 15000);
    } catch (_) {
      // Fallback for iOS <= 16
      await runPmd(['developer', 'screenshot', '--udid', udid, outPath], 15000);
    }
    return outPath;
  }

  await execAsync('idevicescreenshot', ['-u', udid, outPath], 15000);
  return outPath;
}

async function launchApp(udid, pkgOrBundle) {
  const bundleId = ANDROID_TO_IOS_BUNDLE[pkgOrBundle] || pkgOrBundle;
  await runPmd(['developer', 'dvt', 'launch', '--udid', udid, bundleId], 12000);
  return bundleId;
}

async function listApps(udid) {
  const out = await runPmd(['apps', 'list', '--udid', udid], 12000);
  const parsed = JSON.parse(out || '{}');
  return Object.keys(parsed).sort();
}

async function afcList(udid, remotePath = '/') {
  const safePath = remotePath.startsWith('/') ? remotePath : `/${remotePath}`;
  const out = await runPmd(['afc', 'ls', '-l', '--udid', udid, safePath], 12000);
  const items = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Handle both simple names and detailed lines
    const parts = trimmed.split(/\s+/);
    const name = parts[parts.length - 1];
    if (!name || name === '.' || name === '..') continue;
    const isDir = trimmed.startsWith('d') || name.endsWith('/');
    const cleanName = name.replace(/\/$/, '');
    const fullPath = safePath === '/' ? `/${cleanName}` : `${safePath.replace(/\/$/, '')}/${cleanName}`;
    items.push({ name: cleanName, path: fullPath, isDir, sizeBytes: 0, date: 'iOS AFC' });
  }
  return items;
}

async function afcPush(udid, localPath, remoteDir = '/Downloads') {
  const dest = `${remoteDir.replace(/\/$/, '')}/${path.basename(localPath)}`;
  await runPmd(['afc', 'push', '--udid', udid, localPath, dest], 120000);
  return dest;
}

async function afcPull(udid, remotePath, localDest) {
  await runPmd(['afc', 'pull', '--udid', udid, remotePath, localDest], 120000);
  return localDest;
}

async function afcDelete(udid, remotePath) {
  if (!remotePath || remotePath === '/' || remotePath.includes('..')) {
    throw new Error('Unsafe iOS path');
  }
  await runPmd(['afc', 'rm', '--udid', udid, remotePath], 15000);
}

async function startAirPlayMirror(deviceName = 'Mobile Control Studio') {
  const tc = await detectToolchain();
  if (!tc.uxplayBin) {
    return {
      ok: false,
      needsUxPlay: true,
      error: 'iOS screen mirroring on Windows requires AirPlay receiver (UxPlay). Install UxPlay or use Screenshot / AirPlay.',
    };
  }
  if (uxplayProc) return { ok: true, message: 'AirPlay Mirroring receiver already running. On iPhone open Control Center -> Screen Mirroring.' };
  const isGui = /uxplay-windows\.exe$/i.test(tc.uxplayBin);
  const child = spawn(tc.uxplayBin, isGui ? [] : ['-n', deviceName], {
    cwd: tc.uxplayBin.includes('\\') ? path.dirname(tc.uxplayBin) : undefined,
    detached: true,
    windowsHide: false,
    stdio: 'ignore',
  });
  uxplayProc = child;
  child.on('exit', () => { uxplayProc = null; });
  child.unref();
  return { ok: true, message: `AirPlay receiver "${deviceName}" started! On iPhone: Control Center -> Screen Mirroring.` };
}

function stopAirPlayMirror() {
  if (uxplayProc) {
    try { process.kill(uxplayProc.pid); } catch (_) {}
    uxplayProc = null;
    return true;
  }
  return false;
}

module.exports = {
  detectToolchain,
  listIosFleet,
  enableWifiSync,
  takeScreenshot,
  launchApp,
  listApps,
  afcList,
  afcPush,
  afcPull,
  afcDelete,
  startAirPlayMirror,
  stopAirPlayMirror,
  ANDROID_TO_IOS_BUNDLE,
};
