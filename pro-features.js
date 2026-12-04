const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HUB_DIR = __dirname;
const META_PATH = path.join(HUB_DIR, 'device_meta.json');
const RECORDINGS_DIR = path.join(HUB_DIR, 'recordings');
fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

// Active screenrecord sessions: deviceKey -> { serial, remotePath, localPath, proc, startedAt }
const activeRecordings = new Map();
// Cached screen dimensions: serial -> { w, h }
const sizeCache = new Map();

function loadDeviceMeta() {
  try {
    if (fs.existsSync(META_PATH)) return JSON.parse(fs.readFileSync(META_PATH, 'utf8')) || {};
  } catch (_) {}
  return {};
}

function saveDeviceMeta(meta) {
  fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2), 'utf8');
}

function setDeviceMeta(key, { nickname, group }) {
  const all = loadDeviceMeta();
  const cleanNick = String(nickname || '').trim();
  const cleanGroup = String(group || '').trim();
  if (!cleanNick && !cleanGroup) delete all[key];
  else all[key] = { nickname: cleanNick, group: cleanGroup };
  saveDeviceMeta(all);
  return all;
}

async function getScreenSize(runAdb, serial) {
  if (sizeCache.has(serial)) return sizeCache.get(serial);
  const out = await runAdb(['-s', serial, 'shell', 'wm size'], 4000).catch(() => '');
  const m = out.match(/(\d+)x(\d+)/);
  const dims = m ? { w: parseInt(m[1], 10), h: parseInt(m[2], 10) } : { w: 1080, h: 2340 };
  sizeCache.set(serial, dims);
  return dims;
}

function escapeAdbInputText(text) {
  // adb shell input text expects %s for spaces and shell-escaped specials
  return String(text || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/([()<>|;&$"'`*?~])/g, '\\$1')
    .replace(/ /g, '%s');
}

function listRecordings() {
  try {
    return fs.readdirSync(RECORDINGS_DIR)
      .filter((f) => f.toLowerCase().endsWith('.mp4'))
      .map((f) => {
        const full = path.join(RECORDINGS_DIR, f);
        const st = fs.statSync(full);
        return { fileName: f, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  } catch (_) {
    return [];
  }
}

async function handleProRoute({ pathname, method, req, res, readJsonBody, sendJson, listFleet, pickSerial, runAdb, ADB_BIN }) {
  // 1. Custom Device Nicknames & Groups
  if (pathname === '/api/devices/meta' && method === 'GET') {
    return sendJson(res, 200, { ok: true, meta: loadDeviceMeta() });
  }
  if (pathname === '/api/devices/meta' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.key) return sendJson(res, 400, { error: 'Device key required' });
    const meta = setDeviceMeta(body.key, { nickname: body.nickname, group: body.group });
    return sendJson(res, 200, { ok: true, meta, message: `Saved label for ${body.key}` });
  }

  // Helper to resolve online Android targets
  async function getAndroidTargets(keys) {
    const fleet = await listFleet();
    const targetKeys = (keys && keys.length) ? new Set(keys) : null;
    return fleet.filter((d) => d.online && d.platform !== 'ios' && (!targetKeys || targetKeys.has(d.key)));
  }

  // 2. Broadcast Clipboard & Auto-Type
  if (pathname === '/api/pro/broadcast-text' && method === 'POST') {
    const body = await readJsonBody(req);
    const text = String(body.text || '');
    const mode = body.mode || 'type'; // 'type' | 'clipboard'
    if (!text.trim()) return sendJson(res, 400, { error: 'Text cannot be empty.' });
    const targets = await getAndroidTargets(body.keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });

    await Promise.all(targets.map(async (d) => {
      const s = pickSerial(d, 'auto');
      if (mode === 'clipboard') {
        const safe = text.replace(/'/g, "'\\''");
        await runAdb(['-s', s, 'shell', `cmd clipboard set-text '${safe}' 2>/dev/null || service call clipboard 2 i32 1 s16 '${safe}'`], 8000).catch(() => {});
      } else {
        const escaped = escapeAdbInputText(text);
        await runAdb(['-s', s, 'shell', `input text "${escaped}"`], 10000).catch(() => {});
        if (body.pressEnter) {
          await runAdb(['-s', s, 'shell', 'input keyevent KEYCODE_ENTER'], 4000).catch(() => {});
        }
      }
    }));
    return sendJson(res, 200, {
      ok: true,
      message: mode === 'clipboard'
        ? `Copied to clipboard on ${targets.length} device(s)`
        : `Typed text on ${targets.length} device(s)`,
    });
  }

  // 3. Master Sync Pad (Synchronized Multi-Phone Controls)
  if (pathname === '/api/pro/sync-action' && method === 'POST') {
    const body = await readJsonBody(req);
    const act = body.action;
    const targets = await getAndroidTargets(body.keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });

    await Promise.all(targets.map(async (d) => {
      const s = pickSerial(d, 'auto');
      const { w, h } = await getScreenSize(runAdb, s);
      const cx = Math.round(w * 0.5);
      const cy = Math.round(h * 0.5);

      const cmds = {
        home: 'input keyevent KEYCODE_HOME',
        back: 'input keyevent KEYCODE_BACK',
        recents: 'input keyevent KEYCODE_APP_SWITCH',
        enter: 'input keyevent KEYCODE_ENTER',
        vol_up: 'input keyevent KEYCODE_VOLUME_UP',
        vol_down: 'input keyevent KEYCODE_VOLUME_DOWN',
        scroll_down: `input swipe ${cx} ${Math.round(h * 0.78)} ${cx} ${Math.round(h * 0.24)} 260`,
        scroll_up: `input swipe ${cx} ${Math.round(h * 0.26)} ${cx} ${Math.round(h * 0.78)} 260`,
        swipe_left: `input swipe ${Math.round(w * 0.85)} ${cy} ${Math.round(w * 0.15)} ${cy} 240`,
        swipe_right: `input swipe ${Math.round(w * 0.15)} ${cy} ${Math.round(w * 0.85)} ${cy} 240`,
        tap_center: `input tap ${cx} ${cy}`,
        double_tap: `input tap ${cx} ${cy}; sleep 0.08; input tap ${cx} ${cy}`,
      };
      const cmd = cmds[act];
      if (cmd) await runAdb(['-s', s, 'shell', cmd], 8000).catch(() => {});
    }));
    return sendJson(res, 200, { ok: true, message: `Synced "${act}" across ${targets.length} device(s)` });
  }

  // 4. Bulk App Manager (Install PC APK / Uninstall / Force-Stop / Clear Cache / Clear Data)
  if (pathname === '/api/pro/apps/action' && method === 'POST') {
    const body = await readJsonBody(req);
    const { action, packageName, apkPath, keys } = body;
    const targets = await getAndroidTargets(keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });

    if (action === 'install_apk') {
      const local = String(apkPath || '').trim().replace(/^"|"$/g, '');
      if (!local || !fs.existsSync(local)) return sendJson(res, 400, { error: 'Valid PC .apk path required.' });
      const results = await Promise.all(targets.map(async (d) => {
        const s = pickSerial(d, 'auto');
        try {
          const out = await runAdb(['-s', s, 'install', '--no-incremental', '--user', '0', '-r', local], 120000);
          return out.toLowerCase().includes('success') ? `${d.model}: OK` : `${d.model}: ${out}`;
        } catch (e) {
          return `${d.model}: ${e.message}`;
        }
      }));
      return sendJson(res, 200, { ok: true, message: results.join(' | ') });
    }

    const pkg = String(packageName || '').trim();
    if (!pkg) return sendJson(res, 400, { error: 'Package name required.' });

    await Promise.all(targets.map(async (d) => {
      const s = pickSerial(d, 'auto');
      if (action === 'force_stop') await runAdb(['-s', s, 'shell', `am force-stop ${pkg}`], 8000).catch(() => {});
      else if (action === 'clear_data') await runAdb(['-s', s, 'shell', `pm clear ${pkg}`], 10000).catch(() => {});
      else if (action === 'uninstall') await runAdb(['-s', s, 'shell', `pm uninstall --user 0 ${pkg}`], 15000).catch(() => {});
      else if (action === 'launch') await runAdb(['-s', s, 'shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`], 8000).catch(() => {});
    }));
    return sendJson(res, 200, { ok: true, message: `Ran ${action} on ${pkg} across ${targets.length} device(s)` });
  }

  // 5. 1-Click HD Screen Recorder
  if (pathname === '/api/pro/record/status' && method === 'GET') {
    const active = Array.from(activeRecordings.entries()).map(([key, r]) => ({
      key,
      serial: r.serial,
      fileName: path.basename(r.localPath),
      startedAt: r.startedAt,
    }));
    return sendJson(res, 200, { ok: true, active, recordings: listRecordings(), dir: RECORDINGS_DIR });
  }

  if (pathname === '/api/pro/record/start' && method === 'POST') {
    const body = await readJsonBody(req);
    const targets = await getAndroidTargets(body.keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });
    const d = targets[0];
    if (activeRecordings.has(d.key)) {
      return sendJson(res, 400, { error: `${d.displayName} is already recording.` });
    }
    const s = pickSerial(d, 'auto');
    const safeName = `${d.key.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}.mp4`;
    const remotePath = `/sdcard/mch_rec_${Date.now()}.mp4`;
    const localPath = path.join(RECORDINGS_DIR, safeName);

    const proc = spawn(ADB_BIN, ['-s', s, 'shell', 'screenrecord', '--bit-rate', '6000000', remotePath], {
      windowsHide: true,
      stdio: 'ignore',
    });
    activeRecordings.set(d.key, { serial: s, remotePath, localPath, proc, startedAt: Date.now() });
    proc.on('exit', () => {
      // Keep entry until stop pulls it, or clean up if user stops manually
    });
    return sendJson(res, 200, { ok: true, key: d.key, message: `Recording started on ${d.displayName} (max 3 min/clip)` });
  }

  if (pathname === '/api/pro/record/stop' && method === 'POST') {
    const body = await readJsonBody(req);
    const targets = await getAndroidTargets(body.keys);
    const keyToStop = (targets[0] && activeRecordings.has(targets[0].key))
      ? targets[0].key
      : Array.from(activeRecordings.keys())[0];
    if (!keyToStop || !activeRecordings.has(keyToStop)) {
      return sendJson(res, 400, { error: 'No active screen recording.' });
    }
    const rec = activeRecordings.get(keyToStop);
    activeRecordings.delete(keyToStop);

    // Gracefully signal screenrecord on device so MP4 moov atom finalizes cleanly!
    await runAdb(['-s', rec.serial, 'shell', 'pkill -2 screenrecord 2>/dev/null || killall -2 screenrecord 2>/dev/null'], 5000).catch(() => {});
    await new Promise((r) => setTimeout(r, 1400));
    try { rec.proc.kill(); } catch (_) {}

    await runAdb(['-s', rec.serial, 'pull', rec.remotePath, rec.localPath], 120000);
    await runAdb(['-s', rec.serial, 'shell', `rm -f '${rec.remotePath}'`], 5000).catch(() => {});
    spawn('explorer.exe', ['/select,', rec.localPath], { detached: true, stdio: 'ignore' }).unref();
    return sendJson(res, 200, {
      ok: true,
      fileName: path.basename(rec.localPath),
      recordings: listRecordings(),
      message: `Saved HD recording: ${path.basename(rec.localPath)}`,
    });
  }

  if (pathname === '/api/pro/record/open-folder' && method === 'POST') {
    spawn('explorer.exe', [RECORDINGS_DIR], { detached: true, stdio: 'ignore' }).unref();
    return sendJson(res, 200, { ok: true, message: 'Opened recordings folder' });
  }

  // 6. 1-Click 4G/5G IP Rotator (Airplane Mode Toggle) + HTTP Proxy
  if (pathname === '/api/pro/ip-rotate' && method === 'POST') {
    const body = await readJsonBody(req);
    const targets = await getAndroidTargets(body.keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });

    await Promise.all(targets.map(async (d) => {
      const s = pickSerial(d, 'auto');
      // Use Android 11+ cmd connectivity airplane-mode, with legacy settings fallback
      const cmd = 'cmd connectivity airplane-mode enable 2>/dev/null || settings put global airplane_mode_on 1; sleep 3.2; cmd connectivity airplane-mode disable 2>/dev/null || settings put global airplane_mode_on 0';
      await runAdb(['-s', s, 'shell', cmd], 15000).catch(() => {});
    }));
    return sendJson(res, 200, { ok: true, message: `Rotated 4G/5G IP (Airplane Mode ON→OFF) on ${targets.length} device(s)` });
  }

  if (pathname === '/api/pro/proxy' && method === 'POST') {
    const body = await readJsonBody(req);
    const proxy = String(body.proxy || '').trim(); // "host:port" or "" / ":0" to clear
    const targets = await getAndroidTargets(body.keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });

    const val = (!proxy || proxy === ':0' || proxy.toLowerCase() === 'clear') ? ':0' : proxy;
    await Promise.all(targets.map(async (d) => {
      const s = pickSerial(d, 'auto');
      await runAdb(['-s', s, 'shell', `settings put global http_proxy ${val}`], 8000).catch(() => {});
    }));
    return sendJson(res, 200, {
      ok: true,
      message: val === ':0'
        ? `Cleared HTTP Proxy on ${targets.length} device(s)`
        : `Set HTTP Proxy (${val}) on ${targets.length} device(s)`,
    });
  }

  // 7. Bulk Video / Reels Folder Distributor
  if (pathname === '/api/pro/distribute-media' && method === 'POST') {
    const body = await readJsonBody(req);
    const folder = String(body.folderPath || '').trim().replace(/^"|"$/g, '');
    const mode = body.mode || 'unique'; // 'unique' (1 unique file per phone) | 'all' (all files to every phone)
    if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
      return sendJson(res, 400, { error: 'Valid PC folder path required.' });
    }
    const targets = await getAndroidTargets(body.keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });

    const exts = new Set(['.mp4', '.mov', '.mkv', '.jpg', '.jpeg', '.png', '.webp']);
    const files = fs.readdirSync(folder)
      .filter((f) => exts.has(path.extname(f).toLowerCase()))
      .map((f) => path.join(folder, f));
    if (!files.length) return sendJson(res, 400, { error: 'No video/image files found in that folder.' });

    let pushed = 0;
    if (mode === 'unique') {
      await Promise.all(targets.map(async (d, idx) => {
        const f = files[idx % files.length];
        const s = pickSerial(d, 'auto');
        const dest = `/sdcard/Download/${path.basename(f)}`;
        await runAdb(['-s', s, 'push', f, dest], 120000);
        await runAdb(['-s', s, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${dest}`]).catch(() => {});
        pushed++;
      }));
    } else {
      for (const f of files) {
        await Promise.all(targets.map(async (d) => {
          const s = pickSerial(d, 'auto');
          const dest = `/sdcard/Download/${path.basename(f)}`;
          await runAdb(['-s', s, 'push', f, dest], 120000);
          await runAdb(['-s', s, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${dest}`]).catch(() => {});
          pushed++;
        }));
      }
    }
    return sendJson(res, 200, {
      ok: true,
      pushed,
      message: mode === 'unique'
        ? `Distributed ${pushed} unique media file(s) across ${targets.length} phone(s) (/sdcard/Download/)`
        : `Pushed all ${files.length} file(s) to ${targets.length} phone(s) (${pushed} transfers)`,
    });
  }

  // 8. 1-Click Reboot Selected Devices
  if (pathname === '/api/pro/reboot' && method === 'POST') {
    const body = await readJsonBody(req);
    const targets = await getAndroidTargets(body.keys);
    if (!targets.length) return sendJson(res, 400, { error: 'No online Android device selected.' });
    await Promise.all(targets.map((d) => runAdb(['-s', pickSerial(d, 'auto'), 'reboot'], 8000).catch(() => {})));
    return sendJson(res, 200, { ok: true, message: `Reboot signal sent to ${targets.length} device(s)` });
  }

  return false; // Not handled
}

module.exports = {
  loadDeviceMeta,
  handleProRoute,
};
