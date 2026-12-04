const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const os = require('os');
const fbBuilder = require('./fb-apk-builder');
const nativeCloner = require('./native-apk-cloner');
const iosBridge = require('./ios-bridge');
const proFeatures = require('./pro-features');

const PORT = 3847;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');
const PULLED_FILES_DIR = path.join(__dirname, 'pulled_files');
fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
fs.mkdirSync(PULLED_FILES_DIR, { recursive: true });

function findScrcpyDir() {
  const candidates = [
    path.join(
      process.env.LOCALAPPDATA || '',
      'Microsoft', 'WinGet', 'Packages',
      'Genymobile.scrcpy_Microsoft.Winget.Source_8wekyb3d8bbwe',
      'scrcpy-win64-v5.0.1'
    ),
    'C:\\scrcpy',
    path.join(os.homedir(), 'scrcpy'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'adb.exe')) && fs.existsSync(path.join(dir, 'scrcpy.exe'))) {
      return dir;
    }
  }
  const wingetDir = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  if (fs.existsSync(wingetDir)) {
    for (const e of fs.readdirSync(wingetDir)) {
      if (e.toLowerCase().includes('scrcpy')) {
        const sub = path.join(wingetDir, e);
        for (const s of fs.readdirSync(sub)) {
          const full = path.join(sub, s);
          if (fs.existsSync(path.join(full, 'adb.exe'))) return full;
        }
        if (fs.existsSync(path.join(sub, 'adb.exe'))) return sub;
      }
    }
  }
  return '';
}

const SCRCPY_DIR = findScrcpyDir();
const ADB_BIN = SCRCPY_DIR ? path.join(SCRCPY_DIR, 'adb.exe') : 'adb';
const SCRCPY_BIN = SCRCPY_DIR ? path.join(SCRCPY_DIR, 'scrcpy.exe') : 'scrcpy';
const SCRCPY_NOCONSOLE_VBS = SCRCPY_DIR ? path.join(SCRCPY_DIR, 'scrcpy-noconsole.vbs') : '';

// Track active scrcpy mirror processes: key (deviceKey) -> { proc, serial }
const mirrors = new Map();
let cachedScreens = [{ id: 0, label: 'Screen 1 (1920x1080) [Primary]', x: 0, y: 0, width: 1920, height: 1080 }];
let darkModeState = false;

function runAdb(args, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    execFile(ADB_BIN, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || stdout || err.message).trim()));
      resolve((stdout || '').trim());
    });
  });
}

function detectScreens() {
  return new Promise((resolve) => {
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$i = 1
[System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  $b = $_.WorkingArea
  [PSCustomObject]@{
    id = $i - 1
    label = "Screen $i ($($_.Bounds.Width)x$($_.Bounds.Height))" + $(if ($_.Primary) { " [Primary]" } else { " [" + $i + "nd]" })
    x = $b.X
    y = $b.Y
    width = $b.Width
    height = $b.Height
  }
  $i++
} | ConvertTo-Json -Compress
`;
    execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 6000, windowsHide: true }, (err, stdout) => {
      if (!err && stdout.trim()) {
        try {
          const parsed = JSON.parse(stdout.trim());
          cachedScreens = Array.isArray(parsed) ? parsed : [parsed];
        } catch (_) {}
      }
      resolve(cachedScreens);
    });
  });
}

function getPcIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        ips.push({ iface: name, ip: net.address });
      }
    }
  }
  return ips;
}

function parseRam(meminfo) {
  const totM = meminfo.match(/MemTotal:\s+(\d+)\s+kB/i);
  const availM = meminfo.match(/MemAvailable:\s+(\d+)\s+kB/i) || meminfo.match(/MemFree:\s+(\d+)\s+kB/i);
  if (!totM || !availM) return '—';
  const totGb = (parseInt(totM[1], 10) / 1048576);
  const freeGb = (parseInt(availM[1], 10) / 1048576);
  return `${freeGb.toFixed(1)}/${Math.round(totGb)}GB`;
}

function parseStorage(dfOut) {
  const lines = dfOut.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return '—';
  const parts = lines[lines.length - 1].trim().split(/\s+/);
  // Filesystem Size Used Avail Use% Mounted
  if (parts.length >= 4) {
    const size = parts[1];
    const avail = parts[3];
    return `${avail}/${size}`;
  }
  return '—';
}

async function inspectTransport(serial, state, meta) {
  const isWifi = serial.includes(':');
  const info = {
    serial,
    hwSerial: serial,
    state,
    isWifi,
    model: (meta.model || serial).replace(/_/g, ' '),
    android: '—',
    battery: null,
    charging: false,
    wifiIp: isWifi ? serial : null,
    ram: '—',
    storage: '—',
  };

  if (state !== 'device') return info;

  try {
    const shellCmd = [
      'echo "===SN==="; getprop ro.serialno',
      'echo "===MODEL==="; getprop ro.product.model',
      'echo "===BRAND==="; getprop ro.product.brand',
      'echo "===VER==="; getprop ro.build.version.release',
      'echo "===BAT==="; dumpsys battery',
      'echo "===MEM==="; head -n 5 /proc/meminfo',
      'echo "===DF==="; df -h /data',
      'echo "===IP==="; ip -f inet addr show wlan0',
    ].join('; ');

    const out = await runAdb(['-s', serial, 'shell', shellCmd], 7000);
    const getSection = (name) => {
      const rx = new RegExp(`===${name}===\\r?\\n([\\s\\S]*?)(?=\\r?\\n===|$)`);
      const m = out.match(rx);
      return m ? m[1].trim() : '';
    };

    const sn = getSection('SN');
    if (sn) info.hwSerial = sn;

    const brand = getSection('BRAND');
    const model = getSection('MODEL');
    if (model) {
      const b = brand ? brand.charAt(0).toUpperCase() + brand.slice(1) : '';
      info.model = model.toLowerCase().startsWith(b.toLowerCase()) ? model : `${b} ${model}`.trim();
    }

    const ver = getSection('VER');
    if (ver) info.android = ver;

    const bat = getSection('BAT');
    const levelM = bat.match(/level:\s*(\d+)/i);
    if (levelM) info.battery = parseInt(levelM[1], 10);
    const tempM = bat.match(/temperature:\s*(\d+)/i);
    if (tempM) info.tempC = Math.round(parseInt(tempM[1], 10) / 10);
    info.charging = /USB powered:\s*true|AC powered:\s*true/i.test(bat);

    info.ram = parseRam(getSection('MEM'));
    info.storage = parseStorage(getSection('DF'));

    const ipSec = getSection('IP');
    const ipM = ipSec.match(/inet\s+(\d+\.\d+\.\d+\.\d+)\//);
    if (ipM && !isWifi) info.detectedWifiIp = `${ipM[1]}:5555`;
  } catch (_) {}

  return info;
}

async function listFleet() {
  await ensureAdbServerSilent();
  const [out, iosDevices] = await Promise.all([
    runAdb(['devices', '-l']).catch(() => ''),
    iosBridge.listIosFleet().catch(() => []),
  ]);
  const lines = out ? out.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean) : [];
  const rawList = lines.map((line) => {
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1] || 'unknown';
    const meta = {};
    for (let i = 2; i < parts.length; i++) {
      const [k, v] = parts[i].split(':');
      if (k && v) meta[k] = v;
    }
    return { serial, state, meta };
  });

  const inspected = await Promise.all(rawList.map((r) => inspectTransport(r.serial, r.state, r.meta)));

  // Merge USB + Wi-Fi entries for the same hardware serial
  const byKey = new Map();
  for (const item of inspected) {
    const key = item.hwSerial || item.serial;
    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        model: item.model,
        android: item.android,
        usbSerial: item.isWifi ? null : item.serial,
        usbState: item.isWifi ? 'Offline' : (item.state === 'device' ? 'Online' : item.state),
        wifiSerial: item.isWifi ? item.serial : null,
        wifiState: item.isWifi ? (item.state === 'device' ? 'Online' : item.state) : 'Offline',
        detectedWifiIp: item.detectedWifiIp || (item.isWifi ? item.serial : null),
        battery: item.battery,
        tempC: item.tempC ?? null,
        charging: item.charging,
        ram: item.ram,
        storage: item.storage,
        online: item.state === 'device',
        display: mirrors.has(key) ? 'Live' : 'Stopped',
      });
    } else {
      const existing = byKey.get(key);
      if (item.isWifi) {
        existing.wifiSerial = item.serial;
        existing.wifiState = item.state === 'device' ? 'Online' : item.state;
        existing.detectedWifiIp = item.serial;
      } else {
        existing.usbSerial = item.serial;
        existing.usbState = item.state === 'device' ? 'Online' : item.state;
        if (item.detectedWifiIp && !existing.detectedWifiIp) existing.detectedWifiIp = item.detectedWifiIp;
      }
      if (item.state === 'device') {
        existing.online = true;
        if (existing.model === existing.key && item.model) existing.model = item.model;
        if (existing.android === '—' && item.android !== '—') existing.android = item.android;
        if (existing.battery === null && item.battery !== null) existing.battery = item.battery;
        if (existing.ram === '—' && item.ram !== '—') existing.ram = item.ram;
        if (existing.storage === '—' && item.storage !== '—') existing.storage = item.storage;
      }
    }
  }

  // Sync live mirror state directly from running scrcpy.exe processes
  const liveSerials = await getRunningScrcpySerials();
  for (const [k, m] of mirrors.entries()) {
    const dev = byKey.get(k);
    if (!dev || !dev.online || !liveSerials.has(m.serial)) {
      mirrors.delete(k);
    }
  }
  for (const dev of byKey.values()) {
    if (dev.usbSerial && liveSerials.has(dev.usbSerial)) mirrors.set(dev.key, { serial: dev.usbSerial });
    else if (dev.wifiSerial && liveSerials.has(dev.wifiSerial)) mirrors.set(dev.key, { serial: dev.wifiSerial });
  }

  const androidDevices = Array.from(byKey.values()).map((d) => ({
    ...d,
    platform: 'android',
    display: mirrors.has(d.key) ? 'Live' : 'Stopped',
  }));

  const metaMap = proFeatures.loadDeviceMeta();
  const combined = [...androidDevices, ...iosDevices].map((d, idx) => {
    const m = metaMap[d.key] || {};
    return {
      ...d,
      nickname: m.nickname || '',
      group: m.group || '',
      displayName: m.nickname ? `${m.nickname} (${d.model})` : `Device ${idx + 1} (${d.model})`,
    };
  });

  return combined;
}

function pickSerial(device, mode) {
  if (mode === 'wifi' && device.wifiState === 'Online' && device.wifiSerial) return device.wifiSerial;
  if (mode === 'usb' && device.usbState === 'Online' && device.usbSerial) return device.usbSerial;
  if (device.wifiState === 'Online' && device.wifiSerial) return device.wifiSerial;
  if (device.usbState === 'Online' && device.usbSerial) return device.usbSerial;
  return null;
}

const QUALITY_PRESETS = {
  'ultra': { maxSize: 1440, bitRate: '8M', maxFps: 60 },
  'hd1080': { maxSize: 1080, bitRate: '3M', maxFps: 60 },
  'hd720': { maxSize: 720, bitRate: '2M', maxFps: 30 },
  'sd540': { maxSize: 540, bitRate: '1M', maxFps: 24 },
};

function killScrcpyBySerialAsync(serial) {
  return new Promise((resolve) => {
    if (!serial) return resolve();
    const safe = String(serial).replace(/'/g, "''");
    const ps = `Get-CimInstance Win32_Process -Filter "Name='scrcpy.exe'" | Where-Object { $_.CommandLine -like '*-s ${safe}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    execFile('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { timeout: 4000, windowsHide: true }, () => resolve());
  });
}

function killScrcpyBySerial(serial) {
  killScrcpyBySerialAsync(serial);
}

function killAllScrcpy() {
  execFile('taskkill', ['/IM', 'scrcpy.exe', '/F'], { windowsHide: true }, () => {});
}

function getRunningScrcpySerials() {
  return new Promise((resolve) => {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='scrcpy.exe'" | Select-Object -ExpandProperty CommandLine`;
    execFile('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      const set = new Set();
      if (!err && stdout) {
        for (const line of stdout.split(/\r?\n/)) {
          const m = line.match(/-s\s+"?([^\s"]+)"?/);
          if (m) set.add(m[1]);
        }
      }
      resolve(set);
    });
  });
}

async function startMirrorForDevice(device, opts = {}) {
  const serial = pickSerial(device, opts.connectionMode || 'auto');
  if (!serial) return { ok: false, error: 'Device offline' };

  // Always kill any existing/zombie scrcpy for this serial first and wait for clean exit
  const oldSerial = mirrors.has(device.key) ? mirrors.get(device.key).serial : null;
  await killScrcpyBySerialAsync(serial);
  if (oldSerial && oldSerial !== serial) await killScrcpyBySerialAsync(oldSerial);
  mirrors.delete(device.key);
  await new Promise((r) => setTimeout(r, 250));

  const q = QUALITY_PRESETS[opts.quality || 'hd1080'] || QUALITY_PRESETS.hd1080;
  const args = [
    '-s', serial,
    '--stay-awake',
    '--no-audio',
    '--window-title', device.displayName,
    '-m', String(q.maxSize),
    '-b', q.bitRate,
    '--max-fps', String(q.maxFps),
  ];
  if (opts.screenOff) args.push('--turn-screen-off');
  if (typeof opts.x === 'number') args.push('--window-x', String(Math.round(opts.x)));
  if (typeof opts.y === 'number') args.push('--window-y', String(Math.round(opts.y)));
  if (typeof opts.width === 'number') args.push('--window-width', String(Math.round(opts.width)));
  if (typeof opts.height === 'number') args.push('--window-height', String(Math.round(opts.height)));

  // Launch scrcpy via ShellExecute (Start-Process wscript.exe scrcpy-noconsole.vbs): ZERO black console pop-up, 100% visible phone screen!
  mirrors.set(device.key, { serial });
  const psQuote = (a) => `"${String(a).replace(/"/g, '\\"')}"`;
  if (SCRCPY_NOCONSOLE_VBS && fs.existsSync(SCRCPY_NOCONSOLE_VBS)) {
    const argStr = [SCRCPY_NOCONSOLE_VBS, ...args].map(psQuote).join(' ');
    const psCmd = `Start-Process -FilePath 'wscript.exe' -ArgumentList '${argStr.replace(/'/g, "''")}' -WorkingDirectory '${SCRCPY_DIR.replace(/'/g, "''")}' -WindowStyle Normal`;
    execFile('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], { windowsHide: true }, () => {});
  } else {
    const child = spawn(SCRCPY_BIN, args, {
      cwd: SCRCPY_DIR || undefined,
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
    });
    child.unref();
  }
  return { ok: true };
}

function stopMirrorByKey(key) {
  const m = mirrors.get(key);
  if (m) {
    killScrcpyBySerial(m.serial);
    mirrors.delete(key);
    return true;
  }
  return false;
}

async function tileStart(devices, opts) {
  const screen = cachedScreens[opts.screenId || 0] || cachedScreens[0];
  const count = devices.length;
  if (!count) return { launched: 0, errors: [] };

  let perLine = parseInt(opts.perLine, 10);
  if (!perLine || isNaN(perLine)) {
    perLine = count <= 4 ? count : Math.ceil(Math.sqrt(count));
  }
  perLine = Math.max(1, Math.min(perLine, 8));
  const rows = Math.ceil(count / perLine);
  const gap = 10;
  const maxW = Math.floor((screen.width - gap * (perLine + 1)) / perLine);
  const maxH = Math.floor((screen.height - gap * (rows + 1)) / rows);
  const tileH = Math.min(maxH, 760);
  const tileW = Math.min(maxW, Math.round(tileH * 0.47));

  const results = await Promise.all(devices.map((dev, idx) => {
    const col = idx % perLine;
    const row = Math.floor(idx / perLine);
    return startMirrorForDevice(dev, {
      ...opts,
      x: screen.x + gap + col * (tileW + gap),
      y: screen.y + gap + row * (tileH + gap),
      width: tileW,
      height: tileH,
    });
  }));

  const launched = results.filter((r) => r.ok).length;
  const errors = results.filter((r) => !r.ok).map((r) => r.error);
  return { launched, errors };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 5 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (_) { reject(new Error('Invalid JSON')); }
    });
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  try {
    // Pro Command Suite routes (nicknames, broadcast text, sync pad, bulk apps, screen recorder, IP rotator, media distributor, reboot)
    if (pathname.startsWith('/api/pro/') || pathname === '/api/devices/meta') {
      const handled = await proFeatures.handleProRoute({
        pathname, method: req.method, req, res, readJsonBody, sendJson, listFleet, pickSerial, runAdb, ADB_BIN,
      });
      if (handled !== false) return;
    }

    if (pathname === '/api/fleet' && req.method === 'GET') {
      const [devices, iosToolchain] = await Promise.all([
        listFleet(),
        iosBridge.detectToolchain(),
      ]);
      return sendJson(res, 200, { devices, screens: cachedScreens, pcIps: getPcIps(), iosToolchain });
    }

    if (pathname === '/api/ios/status' && req.method === 'GET') {
      const iosToolchain = await iosBridge.detectToolchain(true);
      return sendJson(res, 200, { ok: true, iosToolchain });
    }

    if (pathname === '/api/display/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fleet = await listFleet();
      const targetKeys = body.all ? null : new Set(body.keys || []);
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      const androidTargets = targets.filter((d) => d.platform !== 'ios');
      const iosTargets = targets.filter((d) => d.platform === 'ios');

      const messages = [];
      let launched = 0;
      const errors = [];

      if (androidTargets.length) {
        const resA = await tileStart(androidTargets, body);
        launched += resA.launched;
        errors.push(...resA.errors);
        if (resA.launched) messages.push(`Started ${resA.launched} Android display(s)`);
      }
      if (iosTargets.length) {
        const resI = await iosBridge.startAirPlayMirror('Mobile Control Studio');
        if (resI.ok) {
          launched += iosTargets.length;
          messages.push(resI.message);
        } else {
          errors.push(resI.error);
        }
      }
      if (launched === 0 && errors.length) {
        return sendJson(res, 500, { ok: false, error: errors[0] });
      }
      return sendJson(res, 200, { ok: true, count: launched, message: messages.join(' | ') || `Started ${launched} display(s)` });
    }

    if (pathname === '/api/display/stop' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let stopped = 0;
      if (body.all) {
        stopped = mirrors.size;
        mirrors.clear();
        killAllScrcpy();
        if (iosBridge.stopAirPlayMirror()) stopped++;
      } else {
        for (const k of (body.keys || [])) {
          if (String(k).startsWith('ios:')) {
            if (iosBridge.stopAirPlayMirror()) stopped++;
          } else if (stopMirrorByKey(k)) {
            stopped++;
          }
        }
      }
      return sendJson(res, 200, { ok: true, stopped, message: `Stopped ${stopped} display(s)` });
    }

    if (pathname === '/api/tools/link-wifi' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.usbState === 'Online' && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) {
        return sendJson(res, 400, { error: 'Koi USB-connected phone online nahi hai.' });
      }
      const pcIps = getPcIps().map((p) => p.ip);
      const results = [];
      for (const dev of targets) {
        if (dev.platform === 'ios') {
          try {
            const msg = await iosBridge.enableWifiSync(dev.udid);
            results.push(`${dev.model}: ${msg}`);
          } catch (e) {
            results.push(`${dev.model}: ${e.message}`);
          }
          continue;
        }
        const ip = dev.detectedWifiIp ? dev.detectedWifiIp.split(':')[0] : null;
        if (!ip) {
          results.push(`${dev.model}: Phone Wi-Fi off hai`);
          continue;
        }
        await runAdb(['-s', dev.usbSerial, 'tcpip', '5555']).catch(() => {});
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const out = await runAdb(['connect', `${ip}:5555`], 6000);
          if (out.toLowerCase().includes('connected')) {
            results.push(`${dev.model}: Linked (${ip}:5555)`);
          } else {
            throw new Error(out);
          }
        } catch (_) {
          const subnet = ip.split('.').slice(0, 3).join('.');
          const same = pcIps.some((p) => p.split('.').slice(0, 3).join('.') === subnet);
          results.push(same
            ? `${dev.model}: Failed (${ip}:5555)`
            : `${dev.model}: Different Wi-Fi! Phone=${ip}, PC=${pcIps.join('/')}`);
        }
      }
      return sendJson(res, 200, { ok: true, message: results.join(' | ') });
    }

    if (pathname === '/api/tools/connect-ip' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const raw = (body.address || '').trim();
      if (!raw) return sendJson(res, 400, { error: 'IP address required' });
      const addr = raw.includes(':') ? raw : `${raw}:5555`;
      const out = await runAdb(['connect', addr], 8000);
      const ok = out.toLowerCase().includes('connected');
      return sendJson(res, ok ? 200 : 400, { ok, message: out, error: ok ? undefined : out });
    }

    if (pathname === '/api/tools/pro' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const { action, keys, value } = body;
      const fleet = await listFleet();
      const targetKeys = (keys && keys.length) ? new Set(keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'No online target devices.' });

      const androidTargets = targets.filter((d) => d.platform !== 'ios');

      if (action === 'mute_all') {
        if (!androidTargets.length) return sendJson(res, 400, { error: 'Mute is Android-only (iOS restricts volume control over USB/Wi-Fi).' });
        await Promise.all(androidTargets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          await runAdb(['-s', s, 'shell', 'media volume --stream 3 --set 0; media volume --stream 2 --set 0; input keyevent 164']).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Muted ${androidTargets.length} Android device(s)` });
      }

      if (action === 'screens_off') {
        if (!androidTargets.length) return sendJson(res, 400, { error: 'Remote Sleep is Android-only (iOS does not expose lock-screen API without MDM).' });
        await Promise.all(androidTargets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          await runAdb(['-s', s, 'shell', 'input keyevent KEYCODE_SLEEP']).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Screen OFF sent to ${androidTargets.length} Android device(s)` });
      }

      if (action === 'dark_mode') {
        if (!androidTargets.length) return sendJson(res, 400, { error: 'Dark Mode toggle is Android-only.' });
        darkModeState = !darkModeState;
        const modeVal = darkModeState ? 'yes' : 'no';
        await Promise.all(androidTargets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          await runAdb(['-s', s, 'shell', `cmd uimode night ${modeVal}`]).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Dark Mode ${darkModeState ? 'ON' : 'OFF'} on ${androidTargets.length} Android device(s)` });
      }

      if (action === 'wake_unlock') {
        if (!androidTargets.length) return sendJson(res, 400, { error: 'Wake & Unlock is Android-only.' });
        const pin = String(value || '').trim().replace(/[^a-zA-Z0-9!@#$%^&*._-]/g, '');
        const warnings = [];
        await Promise.all(androidTargets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          try {
            // Detect actual screen resolution so swipe works on MI / Redmi / Samsung / any aspect ratio
            const wmOut = await runAdb(['-s', s, 'shell', 'wm size'], 4000).catch(() => '');
            const m = wmOut.match(/(\d+)x(\d+)/);
            const w = m ? parseInt(m[1], 10) : 1080;
            const h = m ? parseInt(m[2], 10) : 2340;
            const cx = Math.round(w * 0.5);
            const y1 = Math.round(h * 0.85);
            const y2 = Math.round(h * 0.22);

            let cmd = `input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; sleep 0.45; input swipe ${cx} ${y1} ${cx} ${y2} 300`;
            if (pin) {
              cmd += `; sleep 0.45; input text ${pin}; sleep 0.2; input keyevent KEYCODE_ENTER`;
            }
            const out = await runAdb(['-s', s, 'shell', cmd], 8000);
            if (/INJECT_EVENTS|SecurityException/i.test(out)) {
              warnings.push(`${d.model}: MI/Xiaomi mein Developer options -> "USB debugging (Security settings)" ON karein.`);
            }
          } catch (e) {
            if (/INJECT_EVENTS|SecurityException/i.test(e.message)) {
              warnings.push(`${d.model}: MI/Xiaomi mein Developer options -> "USB debugging (Security settings)" ON karein.`);
            }
          }
        }));
        if (warnings.length) {
          return sendJson(res, 400, { error: warnings.join(' | ') });
        }
        return sendJson(res, 200, {
          ok: true,
          message: pin
            ? `Wake + PIN Unlock sent to ${androidTargets.length} Android device(s)`
            : `Wake & Unlock sent to ${androidTargets.length} Android device(s)`,
        });
      }

      if (action === 'push_file') {
        const localPath = (value || '').trim().replace(/^"|"$/g, '');
        if (!localPath || !fs.existsSync(localPath)) {
          return sendJson(res, 400, { error: 'PC file path invalid ya file exist nahi karti.' });
        }
        const fileName = path.basename(localPath);
        const dest = `/sdcard/Download/${fileName}`;
        await Promise.all(targets.map(async (d) => {
          if (d.platform === 'ios') {
            await iosBridge.afcPush(d.udid, localPath, '/Downloads');
            return;
          }
          const s = pickSerial(d, 'auto');
          await runAdb(['-s', s, 'push', localPath, dest], 120000);
          await runAdb(['-s', s, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${dest}`]).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Pushed "${fileName}" to ${targets.length} device(s)` });
      }

      if (action === 'fix_fb_crash') {
        if (!androidTargets.length) return sendJson(res, 400, { error: 'Fix FB Crash is Android-only.' });
        await Promise.all(androidTargets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          // Safely force-stop FB & trim cache without wiping user login data
          await runAdb(['-s', s, 'shell', 'am force-stop com.facebook.katana; am force-stop com.facebook.lite; pm trim-caches 256M']).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Reset Facebook & trimmed cache on ${androidTargets.length} Android device(s) (logins safe)` });
      }

      if (action === 'launch_app') {
        const pkg = (value || '').trim();
        if (!pkg || !/^[a-zA-Z0-9_.-]+$/.test(pkg)) return sendJson(res, 400, { error: 'Valid package/bundle ID required' });
        await Promise.all(targets.map(async (d) => {
          if (d.platform === 'ios') {
            await iosBridge.launchApp(d.udid, pkg).catch(() => {});
            return;
          }
          const s = pickSerial(d, 'auto');
          await runAdb(['-s', s, 'shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`]).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Launched ${pkg} on ${targets.length} device(s)` });
      }

      if (action === 'screenshot') {
        const d = targets[0];
        const safeName = `${d.key.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}.png`;
        const localFile = path.join(SCREENSHOTS_DIR, safeName);
        if (d.platform === 'ios') {
          await iosBridge.takeScreenshot(d.udid, localFile);
        } else {
          const s = pickSerial(d, 'auto');
          const remoteFile = `/sdcard/tmp_hub_shot_${Date.now()}.png`;
          await runAdb(['-s', s, 'shell', `screencap -p ${remoteFile}`], 10000);
          await runAdb(['-s', s, 'pull', remoteFile, localFile], 10000);
          await runAdb(['-s', s, 'shell', `rm -f ${remoteFile}`], 5000).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, url: `/screenshots/${safeName}`, device: d.displayName, message: `Screenshot captured from ${d.displayName}` });
      }

      if (action === 'get_accounts') {
        const d = targets[0];
        if (d.platform === 'ios') {
          return sendJson(res, 400, { error: 'Gmail account listing is Android-only (iOS sandboxes accounts).' });
        }
        const s = pickSerial(d, 'auto');
        const out = await runAdb(['-s', s, 'shell', "dumpsys account | grep 'Account {'"], 8000);
        const accounts = [];
        for (const line of out.split(/\r?\n/)) {
          const m = line.match(/Account \{name=([^,]+),\s*type=com\.google\}/);
          if (m) accounts.push(m[1].trim());
        }
        return sendJson(res, 200, { ok: true, device: d.displayName, accounts, message: `Found ${accounts.length} Google account(s) on ${d.displayName}` });
      }

      return sendJson(res, 400, { error: 'Unknown action' });
    }

    // --- FB Clone APK Builder & Native APK Cloner Endpoints ---
    if (pathname === '/api/fb-clones' && req.method === 'GET') {
      return sendJson(res, 200, {
        toolchain: fbBuilder.getToolchainStatus(),
        nativeToolchain: nativeCloner.getNativeToolchain(),
        apks: fbBuilder.listBuiltApks(),
        dir: fbBuilder.BUILT_APKS_DIR,
      });
    }

    if (pathname === '/api/native-cloner/phone-apps' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'Koi online device connected nahi hai.' });
      const dev = targets[0];
      const serial = pickSerial(dev, 'auto');
      const packages = await nativeCloner.listPhoneApps(ADB_BIN, serial);
      return sendJson(res, 200, { ok: true, device: dev.displayName, serial, packages });
    }

    if (pathname === '/api/native-cloner/clone' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let serial = null;
      if (!body.localApkPath) {
        const fleet = await listFleet();
        const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
        const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
        if (!targets.length) return sendJson(res, 400, { error: 'Koi online device select nahi hai.' });
        serial = pickSerial(targets[0], 'auto');
      }
      const { built, splitWarning } = await nativeCloner.cloneNativeBatch({
        adbBin: ADB_BIN,
        serial,
        packageName: body.packageName,
        localApkPath: body.localApkPath,
        namePrefix: body.namePrefix,
        startNum: body.startNum,
        count: body.count,
        badgeColor: body.badgeColor,
      });
      return sendJson(res, 200, {
        ok: true,
        built,
        splitWarning,
        apks: fbBuilder.listBuiltApks(),
        message: `Cloned ${built.length} Native APK(s): ${built.map((b) => b.fileName).join(', ')}${splitWarning ? ' · ' + splitWarning : ''}`,
      });
    }

    if (pathname === '/api/fb-clones/build' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let built = [];
      if (body.single) {
        const one = await fbBuilder.buildSingleClone(body);
        built = [one];
      } else {
        built = await fbBuilder.buildBatchClones(body);
      }
      return sendJson(res, 200, {
        ok: true,
        built,
        apks: fbBuilder.listBuiltApks(),
        message: `Built ${built.length} FB Clone APK(s): ${built.map((b) => b.fileName).join(', ')}`,
      });
    }

    if (pathname === '/api/fb-clones/install' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fileNames = Array.isArray(body.fileNames) ? body.fileNames : (body.fileName ? [body.fileName] : []);
      if (!fileNames.length) return sendJson(res, 400, { error: 'Select at least one APK to install.' });

      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'Koi online device select nahi hai.' });

      let okCount = 0;
      const errors = [];
      const manifestList = fbBuilder.listBuiltApks();
      for (const fn of fileNames) {
        const safeFn = path.basename(fn);
        const apkPath = path.join(fbBuilder.BUILT_APKS_DIR, safeFn);
        if (!fs.existsSync(apkPath)) {
          errors.push(`${fn}: file missing`);
          continue;
        }
        const meta = manifestList.find((m) => m.fileName === safeFn);
        const splits = (meta && Array.isArray(meta.splitFiles)) ? meta.splitFiles.filter((p) => fs.existsSync(p)) : [];

        await Promise.all(targets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          try {
            const args = splits.length
              ? ['-s', s, 'install-multiple', '--no-incremental', '--user', '0', '-r', apkPath, ...splits]
              : ['-s', s, 'install', '--no-incremental', '--user', '0', '-r', apkPath];
            const out = await runAdb(args, 120000);
            if (out.toLowerCase().includes('success')) okCount++;
            else errors.push(`${d.model}/${fn}: ${out}`);
          } catch (e) {
            errors.push(`${d.model}/${fn}: ${e.message}`);
          }
        }));
      }
      return sendJson(res, 200, {
        ok: errors.length === 0,
        installed: okCount,
        errors,
        message: errors.length
          ? `Installed ${okCount}, ${errors.length} failed (${errors[0]})`
          : `Installed ${fileNames.length} APK(s) on ${targets.length} device(s) successfully!`,
      });
    }

    if (pathname === '/api/fb-clones/launch' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const pkg = (body.packageName || '').trim();
      if (!pkg) return sendJson(res, 400, { error: 'Package name required' });
      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'No online target devices.' });
      await Promise.all(targets.map(async (d) => {
        const s = pickSerial(d, 'auto');
        await runAdb(['-s', s, 'shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`]).catch(() => {});
      }));
      return sendJson(res, 200, { ok: true, message: `Launched ${pkg} on ${targets.length} device(s)` });
    }

    if (pathname === '/api/fb-clones/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.fileName) return sendJson(res, 400, { error: 'fileName required' });
      fbBuilder.deleteBuiltApk(body.fileName);
      return sendJson(res, 200, { ok: true, apks: fbBuilder.listBuiltApks(), message: `Deleted ${body.fileName}` });
    }

    if (pathname === '/api/fb-clones/open-folder' && req.method === 'POST') {
      spawn('explorer.exe', [fbBuilder.BUILT_APKS_DIR], { detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true, message: 'Opened built_apks folder' });
    }

    // --- Storage Analyzer, File Explorer & Safe Cache Cleaner ---
    if (pathname === '/api/storage/analyze' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'Koi online device select nahi hai.' });
      const dev = targets[0];
      if (dev.platform === 'ios') {
        return sendJson(res, 200, {
          ok: true,
          device: dev.displayName,
          platform: 'ios',
          summary: { totalMb: 0, usedMb: 0, freeMb: 0, pct: 0, thumbsMb: 0, apksMb: 0 },
          folders: [{ path: '/', name: 'iOS Media Root (AFC)', mb: 0, kb: 0 }, { path: '/DCIM', name: 'DCIM (Photos)', mb: 0, kb: 0 }, { path: '/Downloads', name: 'Downloads', mb: 0, kb: 0 }],
          largeFiles: [],
          leftoverApks: [],
        });
      }
      const s = pickSerial(dev, 'auto');

      const cmd = [
        'echo "===DF==="; df -k /data | tail -n 1',
        'echo "===FOLDERS==="; du -sk /sdcard/* 2>/dev/null | sort -rn | head -n 16',
        'echo "===LARGE==="; find /sdcard -type f -size +30M -exec du -sk {} + 2>/dev/null | sort -rn | head -n 25',
        'echo "===APKS==="; find /sdcard/Download -maxdepth 2 -type f -name "*.apk" -exec du -sk {} + 2>/dev/null | sort -rn',
        'echo "===THUMBS==="; du -sk /sdcard/DCIM/.thumbnails /sdcard/Pictures/.thumbnails 2>/dev/null',
        'true',
      ].join('; ');

      const out = await runAdb(['-s', s, 'shell', cmd], 25000);
      const getSec = (name) => {
        const m = out.match(new RegExp(`===${name}===\\r?\\n([\\s\\S]*?)(?=\\r?\\n===|$)`));
        return m ? m[1].trim() : '';
      };

      // Parse df -k /data
      const dfParts = getSec('DF').split(/\s+/);
      let totalMb = 0, usedMb = 0, freeMb = 0, pct = 0;
      if (dfParts.length >= 5) {
        totalMb = Math.round(parseInt(dfParts[1], 10) / 1024);
        usedMb = Math.round(parseInt(dfParts[2], 10) / 1024);
        freeMb = Math.round(parseInt(dfParts[3], 10) / 1024);
        pct = parseInt(String(dfParts[4]).replace('%', ''), 10) || (totalMb ? Math.round((usedMb / totalMb) * 100) : 0);
      }

      const parseSizeLines = (raw) => raw.split(/\r?\n/).filter(Boolean).map((line) => {
        const m = line.match(/^(\d+)\s+(.+)$/);
        if (!m) return null;
        const kb = parseInt(m[1], 10);
        const p = m[2].trim();
        return { path: p, name: path.posix.basename(p), mb: Math.round((kb / 1024) * 10) / 10, kb };
      }).filter(Boolean);

      const folders = parseSizeLines(getSec('FOLDERS'));
      const largeFiles = parseSizeLines(getSec('LARGE'));
      const leftoverApks = parseSizeLines(getSec('APKS'));
      const thumbs = parseSizeLines(getSec('THUMBS'));
      const thumbsMb = Math.round(thumbs.reduce((a, b) => a + b.mb, 0) * 10) / 10;
      const apksMb = Math.round(leftoverApks.reduce((a, b) => a + b.mb, 0) * 10) / 10;

      return sendJson(res, 200, {
        ok: true,
        device: dev.displayName,
        summary: { totalMb, usedMb, freeMb, pct, thumbsMb, apksMb },
        folders,
        largeFiles,
        leftoverApks,
      });
    }

    if (pathname === '/api/storage/list' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'Koi online device select nahi hai.' });
      const dev = targets[0];
      if (dev.platform === 'ios') {
        const reqPath = (body.path && body.path !== '/sdcard') ? String(body.path) : '/';
        const items = await iosBridge.afcList(dev.udid, reqPath);
        return sendJson(res, 200, { ok: true, path: reqPath, items, platform: 'ios' });
      }
      const s = pickSerial(dev, 'auto');
      let reqPath = String(body.path || '/sdcard').replace(/\\/g, '/').replace(/\/+/g, '/');
      if (!reqPath.startsWith('/sdcard')) reqPath = '/sdcard';
      const safeEsc = reqPath.replace(/'/g, "'\\''");
      const out = await runAdb(['-s', s, 'shell', `ls -la '${safeEsc}' 2>/dev/null`], 12000);

      const items = [];
      for (const line of out.split(/\r?\n/)) {
        // drwxrwx--- 2 root everybody 4096 2026-12-03 18:26 FolderName
        const m = line.match(/^([d\-l])[rwxstST\-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(.+)$/);
        if (!m) continue;
        const isDir = m[1] === 'd';
        const sizeBytes = parseInt(m[2], 10) || 0;
        const date = m[3];
        const name = m[4].trim();
        if (name === '.' || name === '..') continue;
        const fullPath = reqPath === '/' ? `/${name}` : `${reqPath.replace(/\/$/, '')}/${name}`;
        items.push({ name, path: fullPath, isDir, sizeBytes, date });
      }
      items.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : b.sizeBytes - a.sizeBytes));
      return sendJson(res, 200, { ok: true, path: reqPath, items });
    }

    if (pathname === '/api/storage/clean' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'Koi online device select nahi hai.' });

      const { mode, filePath } = body;

      if (mode === 'trim_cache') {
        await Promise.all(targets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          await runAdb(['-s', s, 'shell', 'pm trim-caches 999999999999; rm -rf /sdcard/DCIM/.thumbnails/* /sdcard/Pictures/.thumbnails/* 2>/dev/null'], 25000).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Cleaned app caches & thumbnails on ${targets.length} device(s) (logins & photos safe!)` });
      }

      if (mode === 'clean_apks') {
        await Promise.all(targets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          await runAdb(['-s', s, 'shell', 'find /sdcard/Download -maxdepth 2 -type f -name "*.apk" -delete 2>/dev/null'], 20000).catch(() => {});
        }));
        return sendJson(res, 200, { ok: true, message: `Deleted leftover .apk installers from /sdcard/Download on ${targets.length} device(s)!` });
      }

      if (mode === 'delete_file') {
        const dev = targets[0];
        const targetFile = String(filePath || '').replace(/\\/g, '/');
        if (dev.platform === 'ios') {
          await iosBridge.afcDelete(dev.udid, targetFile);
          return sendJson(res, 200, { ok: true, message: `Deleted ${path.posix.basename(targetFile)} (iOS)` });
        }
        if (!targetFile.startsWith('/sdcard/') || targetFile.includes('..') || targetFile === '/sdcard/') {
          return sendJson(res, 400, { error: 'Invalid or unsafe file path (must be inside /sdcard/).' });
        }
        const s = pickSerial(dev, 'auto');
        const safeEsc = targetFile.replace(/'/g, "'\\''");
        await runAdb(['-s', s, 'shell', `rm -rf '${safeEsc}'`], 15000);
        return sendJson(res, 200, { ok: true, message: `Deleted ${path.posix.basename(targetFile)}` });
      }

      return sendJson(res, 400, { error: 'Unknown clean mode' });
    }

    if (pathname === '/api/storage/pull' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const fleet = await listFleet();
      const targetKeys = (body.keys && body.keys.length) ? new Set(body.keys) : null;
      const targets = fleet.filter((d) => d.online && (!targetKeys || targetKeys.has(d.key)));
      if (!targets.length) return sendJson(res, 400, { error: 'Koi online device select nahi hai.' });
      const dev = targets[0];
      const targetFile = String(body.filePath || '').replace(/\\/g, '/');
      const localDest = path.join(PULLED_FILES_DIR, path.posix.basename(targetFile));
      if (dev.platform === 'ios') {
        await iosBridge.afcPull(dev.udid, targetFile, localDest);
        spawn('explorer.exe', ['/select,', localDest], { detached: true, stdio: 'ignore' }).unref();
        return sendJson(res, 200, { ok: true, localDest, message: `Saved from iOS to PC: ${path.basename(localDest)}` });
      }
      if (!targetFile.startsWith('/sdcard/')) return sendJson(res, 400, { error: 'Must be inside /sdcard/' });
      const s = pickSerial(dev, 'auto');
      await runAdb(['-s', s, 'pull', targetFile, localDest], 120000);
      spawn('explorer.exe', ['/select,', localDest], { detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true, localDest, message: `Saved to PC: ${path.basename(localDest)}` });
    }

    // Download built APKs
    if (pathname.startsWith('/built_apks/')) {
      const safeName = path.basename(pathname);
      const file = path.join(fbBuilder.BUILT_APKS_DIR, safeName);
      if (fs.existsSync(file) && safeName.toLowerCase().endsWith('.apk')) {
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': `attachment; filename="${safeName}"`,
        });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404);
      return res.end('Not Found');
    }

    // Serve captured screenshots
    if (pathname.startsWith('/screenshots/')) {
      const file = path.join(SCREENSHOTS_DIR, path.basename(pathname));
      if (fs.existsSync(file)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404);
      return res.end('Not Found');
    }

    // Static files
    const filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const mime = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css',
        '.js': 'application/javascript',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
      }[ext] || 'text/plain';
      res.writeHead(200, { 'Content-Type': mime });
      return fs.createReadStream(filePath).pipe(res);
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

function ensureAdbServerSilent() {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: 5037 });
    sock.setTimeout(500);
    sock.on('connect', () => {
      sock.destroy();
      resolve();
    });
    const startSilent = () => {
      sock.destroy();
      try {
        const child = spawn(ADB_BIN, ['-P', '5037', 'nodaemon', 'server'], {
          cwd: SCRCPY_DIR || undefined,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        });
        child.unref();
      } catch (_) {}
      setTimeout(resolve, 600);
    };
    sock.on('error', startSilent);
    sock.on('timeout', startSilent);
  });
}

Promise.all([
  detectScreens(),
  ensureAdbServerSilent(),
]).finally(() => {
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 600000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Mobile Control Studio Pro running at http://127.0.0.1:${PORT}`);
  });
});
