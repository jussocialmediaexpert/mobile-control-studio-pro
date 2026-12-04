const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const fbBuilder = require('./fb-apk-builder');

const HUB_DIR = __dirname;
const TOOLS_DIR = path.join(HUB_DIR, 'tools');
const APKTOOL_JAR = path.join(TOOLS_DIR, 'apktool.jar');
const CLONE_GUARD_DEX = path.join(TOOLS_DIR, 'clone_guard.dex');
const PULLED_DIR = path.join(HUB_DIR, 'pulled_apks');
const BUILT_APKS_DIR = fbBuilder.BUILT_APKS_DIR;
const KEYSTORE_PATH = path.join(HUB_DIR, 'keystore', 'mch-fbclone.jks');
const MANIFEST_PATH = path.join(BUILT_APKS_DIR, 'manifest.json');

fs.mkdirSync(PULLED_DIR, { recursive: true });

function execAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: opts.timeout || 180000, cwd: opts.cwd, env: opts.env, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error([stderr, stdout, err.message].filter(Boolean).join('\n').trim()));
      resolve((stdout || '').trim());
    });
  });
}

function getNativeToolchain() {
  const tc = fbBuilder.getToolchainStatus();
  const hasApktool = fs.existsSync(APKTOOL_JAR);
  const sdk = tc.sdk || 'C:\\Android\\Sdk';
  const bt = tc.buildTools || '34.0.0';
  const btDir = path.join(sdk, 'build-tools', bt);
  return {
    ready: Boolean(tc.ready && hasApktool),
    jdk: tc.jdk,
    sdk,
    apiLevel: tc.apiLevel || '34',
    apktool: hasApktool ? APKTOOL_JAR : null,
    aapt2: path.join(btDir, 'aapt2.exe'),
    d8: path.join(btDir, 'd8.bat'),
    zipalign: path.join(btDir, 'zipalign.exe'),
    apksigner: path.join(btDir, 'apksigner.bat'),
  };
}

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeFileName(str) {
  return String(str || 'Native_Clone').replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'Native_Clone';
}

function sanitizeSuffix(str) {
  let clean = String(str || 'c1').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) clean = 'c1';
  if (/^[0-9]/.test(clean)) clean = 'c' + clean;
  return clean.slice(0, 16);
}

async function listPhoneApps(adbBin, serial) {
  // Include 3rd-party apps + pre-installed social/launchable apps (like Samsung pre-installed Facebook, YouTube, Chrome)
  const [out3, outAll] = await Promise.all([
    execAsync(adbBin, ['-s', serial, 'shell', 'pm list packages -3'], { timeout: 15000 }).catch(() => ''),
    execAsync(adbBin, ['-s', serial, 'shell', 'cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER'], { timeout: 15000 }).catch(() => ''),
  ]);
  const set = new Set();
  for (const l of out3.split(/\r?\n/)) {
    const p = l.trim().replace(/^package:/, '');
    if (p && !p.startsWith('com.mch.')) set.add(p);
  }
  for (const l of outAll.split(/\r?\n/)) {
    const m = l.trim().match(/^([a-zA-Z0-9_.]+)\//);
    if (m && m[1] && !m[1].startsWith('com.mch.')) set.add(m[1]);
  }
  return Array.from(set).sort();
}

async function pullApkFromPhone(adbBin, serial, packageName, forcePull = false) {
  const pkgDir = path.join(PULLED_DIR, sanitizeFileName(packageName));
  const cachedBase = path.join(pkgDir, 'base.apk');

  // Reuse recent pull cache (< 12 hours) to avoid re-pulling 50-100MB over USB every batch
  if (!forcePull && fs.existsSync(cachedBase)) {
    const ageMs = Date.now() - fs.statSync(cachedBase).mtimeMs;
    if (ageMs < 12 * 60 * 60 * 1000) {
      const splitLocals = fs.readdirSync(pkgDir)
        .filter((f) => f !== 'base.apk' && f.endsWith('.apk'))
        .map((f) => path.join(pkgDir, f));
      return { localPath: cachedBase, splitPaths: splitLocals, isSplit: splitLocals.length > 0, splitCount: splitLocals.length + 1 };
    }
  }

  const out = await execAsync(adbBin, ['-s', serial, 'shell', 'pm path', packageName], { timeout: 15000 });
  const paths = out
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^package:/, ''))
    .filter(Boolean);
  if (!paths.length) throw new Error(`Package ${packageName} not found on device.`);

  fs.mkdirSync(pkgDir, { recursive: true });
  let baseLocal = '';
  const splitLocals = [];
  await Promise.all(paths.map(async (remote) => {
    const fname = path.basename(remote);
    const local = path.join(pkgDir, fname);
    await execAsync(adbBin, ['-s', serial, 'pull', remote, local], { timeout: 120000 });
    if (fname === 'base.apk') baseLocal = local;
    else splitLocals.push(local);
  }));
  if (!baseLocal) baseLocal = splitLocals.shift();
  return { localPath: baseLocal, splitPaths: splitLocals, isSplit: splitLocals.length > 0, splitCount: paths.length };
}

function rewriteManifest(manifestXml, { newSuffix, newLabel }) {
  const pkgMatch = manifestXml.match(/\bpackage="([^"]+)"/);
  if (!pkgMatch) throw new Error('Could not find package attribute in AndroidManifest.xml');
  const oldPkg = pkgMatch[1];
  const newPkg = `${oldPkg}.${newSuffix}`;

  let xml = manifestXml;

  // 1. Resolve relative android:name=".Foo" or "Foo" on components to absolute oldPkg class names
  xml = xml.replace(
    /(<(?:application|activity|activity-alias|service|receiver|provider)\b[^>]*?\bandroid:name=")([^"]+)(")/g,
    (full, pre, cls, post) => {
      if (cls.startsWith('.')) return `${pre}${oldPkg}${cls}${post}`;
      if (!cls.includes('.')) return `${pre}${oldPkg}.${cls}${post}`;
      return full;
    }
  );

  // Also resolve android:targetActivity=".Foo"
  xml = xml.replace(
    /(\bandroid:targetActivity=")([^"]+)(")/g,
    (full, pre, cls, post) => {
      if (cls.startsWith('.')) return `${pre}${oldPkg}${cls}${post}`;
      if (!cls.includes('.')) return `${pre}${oldPkg}.${cls}${post}`;
      return full;
    }
  );

  // 2. Note: Keep package="oldPkg" in AndroidManifest.xml so aapt2 resolves custom res/ attributes,
  // and set renameManifestPackage: newPkg in apktool.yml!

  // 3. Rewrite all ContentProvider authorities to prevent INSTALL_FAILED_CONFLICTING_PROVIDER
  xml = xml.replace(/\bandroid:authorities="([^"]+)"/g, (full, authList) => {
    const updated = authList
      .split(';')
      .map((a) => a.trim())
      .filter(Boolean)
      .map((a) => `${a}.${newSuffix}`)
      .join(';');
    return `android:authorities="${updated}"`;
  });

  // 4. Rewrite app-declared custom permissions (and matching uses-permission) to prevent INSTALL_FAILED_DUPLICATE_PERMISSION
  const declaredPerms = new Set();
  xml = xml.replace(/(<permission\b[^>]*?\bandroid:name=")([^"]+)(")/g, (full, pre, pName, post) => {
    declaredPerms.add(pName);
    return `${pre}${pName}.${newSuffix}${post}`;
  });
  if (declaredPerms.size > 0) {
    xml = xml.replace(/(<uses-permission\b[^>]*?\bandroid:name=")([^"]+)(")/g, (full, pre, pName, post) => {
      if (declaredPerms.has(pName)) return `${pre}${pName}.${newSuffix}${post}`;
      return full;
    });
    xml = xml.replace(/(\bandroid:(?:permission|readPermission|writePermission)=")([^"]+)(")/g, (full, pre, pName, post) => {
      if (declaredPerms.has(pName)) return `${pre}${pName}.${newSuffix}${post}`;
      return full;
    });
  }

  // 5. Update <application android:label="...">
  if (newLabel) {
    const esc = xmlEscape(newLabel);
    xml = xml.replace(/(<application\b[^>]*?)\bandroid:label="[^"]*"/, `$1android:label="${esc}"`);
  }

  // Extract icon resource name for badging
  const iconMatch = xml.match(/<application\b[^>]*?\bandroid:icon="@(?:mipmap|drawable)\/([^"]+)"/);
  const iconName = iconMatch ? iconMatch[1] : 'ic_launcher';

  return { xml, oldPkg, newPkg, iconName };
}

async function badgeIconPngs(decodeDir, iconName, badgeText, badgeColor) {
  if (!badgeText) return;
  const resDir = path.join(decodeDir, 'res');
  if (!fs.existsSync(resDir)) return;

  const targets = [];
  const namesToMatch = new Set([`${iconName}.png`, `${iconName}_round.png`, 'ic_launcher.png', 'ic_launcher_round.png']);
  for (const dir of fs.readdirSync(resDir)) {
    if (!dir.startsWith('mipmap') && !dir.startsWith('drawable')) continue;
    const fullDir = path.join(resDir, dir);
    if (!fs.statSync(fullDir).isDirectory()) continue;
    for (const f of fs.readdirSync(fullDir)) {
      if (namesToMatch.has(f)) {
        targets.push(path.join(fullDir, f));
      }
    }
  }
  if (!targets.length) return;

  const safeColor = /^#[0-9a-fA-F]{6}$/.test(badgeColor || '') ? badgeColor : '#0EA5E9';
  const safeBadge = String(badgeText).trim().slice(0, 3).replace(/'/g, "''");
  const filesJson = JSON.stringify(targets).replace(/'/g, "''");

  const ps = `
Add-Type -AssemblyName System.Drawing
$files = '${filesJson}' | ConvertFrom-Json
$badge = '${safeBadge}'
$bgCol = [System.Drawing.ColorTranslator]::FromHtml('${safeColor}')
foreach ($f in $files) {
  try {
    $bytes = [System.IO.File]::ReadAllBytes($f)
    $ms = New-Object System.IO.MemoryStream(,$bytes)
    $src = [System.Drawing.Image]::FromStream($ms)
    $w = $src.Width; $h = $src.Height
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.DrawImage($src, 0, 0, $w, $h)

    $diam = [int]([Math]::Max(18, $w * 0.44))
    $bx = $w - $diam - 2; $by = $h - $diam - 2
    $ring = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 11, 15, 25))
    $g.FillEllipse($ring, $bx - 2, $by - 2, $diam + 4, $diam + 4)
    $fill = New-Object System.Drawing.SolidBrush($bgCol)
    $g.FillEllipse($fill, $bx, $by, $diam, $diam)

    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $fontSz = [float]([Math]::Max(9, $diam * 0.56))
    $font = New-Object System.Drawing.Font('Segoe UI', $fontSz, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $g.DrawString($badge, $font, $white, (New-Object System.Drawing.RectangleF($bx, $by + 1, $diam, $diam)), $sf)

    $src.Dispose(); $ms.Dispose()
    $bmp.Save($f, [System.Drawing.Imaging.ImageFormat]::Png)
    $ring.Dispose(); $fill.Dispose(); $font.Dispose(); $white.Dispose(); $g.Dispose(); $bmp.Dispose()
  } catch {}
}
`;
  await execAsync('powershell', ['-NoProfile', '-Command', ps], { timeout: 25000 }).catch(() => {});
}

function saveToManifest(meta) {
  let list = [];
  try {
    if (fs.existsSync(MANIFEST_PATH)) list = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch (_) {}
  list = list.filter((i) => i.fileName !== meta.fileName);
  list.unshift(meta);
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(list, null, 2), 'utf8');
}

const CLONE_GUARD_JAVA = `package com.mch.guard;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.Looper;
import android.util.Log;

public class CloneGuardProvider extends ContentProvider {
    private static final String TAG = "MCH_CloneGuard";

    private static final class GuardHandler implements Thread.UncaughtExceptionHandler {
        private final Thread.UncaughtExceptionHandler delegate;
        GuardHandler(Thread.UncaughtExceptionHandler delegate) {
            this.delegate = delegate;
        }
        @Override
        public void uncaughtException(Thread t, Throwable e) {
            if (isSafeToSuppress(t, e)) {
                Log.w(TAG, "Suppressed clone cross-app SecurityException on thread " + t.getName(), e);
                return;
            }
            if (delegate != null && delegate != this) {
                delegate.uncaughtException(t, e);
            }
        }
    }

    private static boolean isSafeToSuppress(Thread t, Throwable e) {
        try {
            Looper main = Looper.getMainLooper();
            if (main != null && t == main.getThread()) return false;
        } catch (Throwable ignored) {}
        Throwable cur = e;
        int depth = 0;
        while (cur != null && depth < 8) {
            if (cur instanceof SecurityException) {
                String msg = String.valueOf(cur.getMessage());
                if (msg.contains("Permission Denial")
                        || msg.contains("FB_APP_COMMUNICATION")
                        || msg.contains("opening provider")
                        || msg.contains("requires ")
                        || msg.contains("not exported")) {
                    return true;
                }
            }
            cur = cur.getCause();
            depth++;
        }
        return false;
    }

    private static void installGuard() {
        Thread.UncaughtExceptionHandler cur = Thread.getDefaultUncaughtExceptionHandler();
        if (!(cur instanceof GuardHandler)) {
            Thread.setDefaultUncaughtExceptionHandler(new GuardHandler(cur));
        }
    }

    @Override
    public boolean onCreate() {
        installGuard();
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                int[] delays = new int[]{250, 750, 1500, 3000, 5000};
                for (int d : delays) {
                    try { Thread.sleep(d); } catch (InterruptedException ignored) { break; }
                    installGuard();
                }
            }
        }, "MCH-CloneGuard");
        t.setDaemon(true);
        t.start();
        return true;
    }

    @Override public Cursor query(Uri u, String[] p, String s, String[] sa, String so) { return null; }
    @Override public String getType(Uri u) { return null; }
    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int delete(Uri u, String s, String[] sa) { return 0; }
    @Override public int update(Uri u, ContentValues v, String s, String[] sa) { return 0; }
}
`;

async function ensureCloneGuardDex(tc, env) {
  if (fs.existsSync(CLONE_GUARD_DEX) && fs.statSync(CLONE_GUARD_DEX).size > 500) {
    return CLONE_GUARD_DEX;
  }
  const androidJar = path.join(tc.sdk, 'platforms', `android-${tc.apiLevel}`, 'android.jar');
  if (!fs.existsSync(androidJar) || !fs.existsSync(tc.d8)) {
    throw new Error('Android SDK android.jar or d8.bat not found for CloneGuard.');
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-guard-'));
  try {
    const srcDir = path.join(tmpDir, 'src', 'com', 'mch', 'guard');
    const clsDir = path.join(tmpDir, 'classes');
    const dexDir = path.join(tmpDir, 'dex');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(clsDir, { recursive: true });
    fs.mkdirSync(dexDir, { recursive: true });
    const javaFile = path.join(srcDir, 'CloneGuardProvider.java');
    fs.writeFileSync(javaFile, CLONE_GUARD_JAVA, 'utf8');
    const javac = path.join(tc.jdk, 'bin', 'javac.exe');
    await execAsync(javac, ['-source', '1.8', '-target', '1.8', '-cp', androidJar, '-d', clsDir, javaFile], { env });
    const classFiles = fs.readdirSync(path.join(clsDir, 'com', 'mch', 'guard'))
      .filter((f) => f.endsWith('.class'))
      .map((f) => path.join(clsDir, 'com', 'mch', 'guard', f));
    await execAsync('cmd.exe', ['/c', tc.d8, '--lib', androidJar, '--output', dexDir, ...classFiles], { env });
    const builtDex = path.join(dexDir, 'classes.dex');
    if (!fs.existsSync(builtDex)) throw new Error('d8 did not produce clone_guard.dex');
    fs.mkdirSync(TOOLS_DIR, { recursive: true });
    fs.copyFileSync(builtDex, CLONE_GUARD_DEX);
    return CLONE_GUARD_DEX;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function injectCloneGuard(decodeDir, newPkg, tc, env) {
  const guardDex = await ensureCloneGuardDex(tc, env);
  // Find next free classesN.dex slot in decoded APK root
  let nextIdx = 2;
  while (fs.existsSync(path.join(decodeDir, `classes${nextIdx}.dex`))) {
    nextIdx++;
  }
  fs.copyFileSync(guardDex, path.join(decodeDir, `classes${nextIdx}.dex`));

  // Register CloneGuardProvider inside <application>
  const manifestFile = path.join(decodeDir, 'AndroidManifest.xml');
  let xml = fs.readFileSync(manifestFile, 'utf8');
  if (!xml.includes('com.mch.guard.CloneGuardProvider')) {
    const providerTag = `\n        <provider android:name="com.mch.guard.CloneGuardProvider" android:authorities="${newPkg}.mch.guard" android:exported="false" android:initOrder="999999" />`;
    xml = xml.replace(/(<application\b[^>]*>)/, `$1${providerTag}`);
    fs.writeFileSync(manifestFile, xml, 'utf8');
  }
}

function setRenameManifestPackage(decodeDir, newPkg) {
  const ymlPath = path.join(decodeDir, 'apktool.yml');
  if (!fs.existsSync(ymlPath)) return;
  let yml = fs.readFileSync(ymlPath, 'utf8');
  if (/renameManifestPackage:\s*.*/.test(yml)) {
    yml = yml.replace(/renameManifestPackage:\s*.*/, `renameManifestPackage: ${newPkg}`);
  } else {
    yml += `\npackageInfo:\n  renameManifestPackage: ${newPkg}\n`;
  }
  fs.writeFileSync(ymlPath, yml, 'utf8');
}

function healMissingAttributes(decodeDir, errorMsg) {
  // Collect all unique missing attribute names from aapt2 errors and declare them in res/values/attrs.xml
  const rx = /error:\s*attribute\s+([a-zA-Z0-9_]+)\s+\(aka\s+[^)]+\)\s+not found/g;
  const missing = new Set();
  let m;
  while ((m = rx.exec(errorMsg)) !== null) {
    missing.add(m[1].trim());
  }
  let added = 0;
  if (missing.size > 0) {
    const valuesDir = path.join(decodeDir, 'res', 'values');
    fs.mkdirSync(valuesDir, { recursive: true });
    const attrsFile = path.join(valuesDir, 'attrs.xml');
    let xml = fs.existsSync(attrsFile)
      ? fs.readFileSync(attrsFile, 'utf8')
      : '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n</resources>\n';

    let additions = '';
    for (const attr of missing) {
      if (!new RegExp(`name="${attr}"`).test(xml)) {
        additions += `    <attr name="${attr}" format="boolean|string|integer|float|color|dimension|reference" />\n`;
        added++;
      }
    }
    if (added > 0) {
      xml = xml.replace('</resources>', `${additions}</resources>`);
      fs.writeFileSync(attrsFile, xml, 'utf8');
    }
  }

  // Also strip unknown newer-SDK android:* attributes (e.g. API 35-37 android:defaultLocale) from reported XMLs
  const rxAndroid = /([A-Za-z]:\\[^\r\n]+\.xml):\d+:\s*error:\s*attribute\s+(android:[a-zA-Z0-9_]+)\s+not found/g;
  const byFile = new Map();
  while ((m = rxAndroid.exec(errorMsg)) !== null) {
    const fp = m[1].trim();
    const attr = m[2].trim();
    if (!byFile.has(fp)) byFile.set(fp, new Set());
    byFile.get(fp).add(attr);
  }
  for (const [fp, attrs] of byFile.entries()) {
    if (!fs.existsSync(fp)) continue;
    let content = fs.readFileSync(fp, 'utf8');
    let changed = false;
    for (const attr of attrs) {
      const shortName = attr.split(':').pop();
      const next = content.replace(new RegExp(`\\s+[a-zA-Z0-9_-]+:${shortName}="[^"]*"`, 'g'), '');
      if (next !== content) { content = next; changed = true; added++; }
    }
    if (changed) fs.writeFileSync(fp, content, 'utf8');
  }

  return added;
}

async function runPool(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => worker()));
  return results;
}

function fixFakePngs(decodeDir) {
  // Meta (Facebook/Instagram) stores WebP/JPEG bytes inside .png filenames; aapt2 rejects them unless extension matches magic bytes
  const resDir = path.join(decodeDir, 'res');
  if (!fs.existsSync(resDir)) return 0;
  let fixed = 0;
  const header = Buffer.alloc(12);
  for (const sub of fs.readdirSync(resDir)) {
    if (!sub.startsWith('drawable') && !sub.startsWith('mipmap')) continue;
    const subPath = path.join(resDir, sub);
    if (!fs.statSync(subPath).isDirectory()) continue;
    for (const f of fs.readdirSync(subPath)) {
      if (!f.endsWith('.png') || f.endsWith('.9.png')) continue;
      const full = path.join(subPath, f);
      let fd;
      try {
        fd = fs.openSync(full, 'r');
        const n = fs.readSync(fd, header, 0, 12, 0);
        fs.closeSync(fd);
        fd = null;
        if (n < 12) continue;
        // Valid PNG starts with 89 50 4E 47
        if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4E && header[3] === 0x47) continue;
        // WebP starts with RIFF....WEBP
        if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
          fs.renameSync(full, full.slice(0, -4) + '.webp');
          fixed++;
        } else if (header[0] === 0xFF && header[1] === 0xD8) {
          fs.renameSync(full, full.slice(0, -4) + '.jpg');
          fixed++;
        }
      } catch (_) {
        if (fd) try { fs.closeSync(fd); } catch (__) {}
      }
    }
  }
  return fixed;
}

async function apktoolBuildWithHeal(javaBin, decodeDir, rebuiltApk, env, maxMem = '1024m') {
  fixFakePngs(decodeDir);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await execAsync(javaBin, [`-Xmx${maxMem}`, '-jar', APKTOOL_JAR, 'b', '-f', '-o', rebuiltApk, decodeDir], { env, timeout: 180000 });
      return;
    } catch (err) {
      const healed = healMissingAttributes(decodeDir, err.message || '');
      if (healed > 0 && attempt < 4) continue;
      throw err;
    }
  }
}

async function cloneSplitApk({ splitApkPath, newPkg, outPath, tc, env }) {
  const javaBin = path.join(tc.jdk, 'bin', 'java.exe');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-split-'));
  try {
    const decodeDir = path.join(workDir, 'dec');
    const rebuilt = path.join(workDir, 'rebuilt.apk');
    const aligned = path.join(workDir, 'aligned.apk');
    await execAsync(javaBin, ['-Xmx2048m', '-jar', APKTOOL_JAR, 'd', '-f', '-s', '-o', decodeDir, splitApkPath], { env, timeout: 180000 });
    setRenameManifestPackage(decodeDir, newPkg);
    await apktoolBuildWithHeal(javaBin, decodeDir, rebuilt, env, '512m');
    await execAsync(tc.zipalign, ['-f', '-p', '4', rebuilt, aligned], { env });
    await execAsync('cmd.exe', [
      '/c', tc.apksigner, 'sign',
      '--ks', KEYSTORE_PATH,
      '--ks-key-alias', 'mch_fbclone',
      '--ks-pass', 'pass:mchclone123',
      '--key-pass', 'pass:mchclone123',
      '--out', outPath,
      aligned,
    ], { env });
    return outPath;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function cloneSingleNativeApk({ sourceApkPath, splitPaths = [], cloneName, badge, suffix, badgeColor = '#0EA5E9' }) {
  const tc = getNativeToolchain();
  if (!tc.ready) throw new Error('Native Cloner toolchain incomplete (need JDK + Android SDK + apktool.jar).');
  if (!fs.existsSync(sourceApkPath)) throw new Error(`Source APK not found: ${sourceApkPath}`);

  const env = { ...process.env, JAVA_HOME: tc.jdk, PATH: `${path.join(tc.jdk, 'bin')};${process.env.PATH || ''}` };
  const javaBin = path.join(tc.jdk, 'bin', 'java.exe');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-native-clone-'));

  try {
    const decodeDir = path.join(workDir, 'decoded');
    const rebuiltApk = path.join(workDir, 'rebuilt.apk');
    const alignedApk = path.join(workDir, 'aligned.apk');
    const cleanSuffix = sanitizeSuffix(suffix || `c${badge || '1'}`);
    const safeBase = sanitizeFileName(cloneName);
    const fileName = `${safeBase}.apk`;
    const finalApk = path.join(BUILT_APKS_DIR, fileName);

    // 1. Decode APK (resources + manifest, keep DEX intact with -s)
    await execAsync(javaBin, ['-Xmx2048m', '-jar', APKTOOL_JAR, 'd', '-f', '-s', '-o', decodeDir, sourceApkPath], { env, timeout: 180000 });

    // 2. Rewrite AndroidManifest.xml + set renameManifestPackage in apktool.yml
    const manifestFile = path.join(decodeDir, 'AndroidManifest.xml');
    const rawXml = fs.readFileSync(manifestFile, 'utf8');
    const { xml, oldPkg, newPkg, iconName } = rewriteManifest(rawXml, { newSuffix: cleanSuffix, newLabel: cloneName });
    fs.writeFileSync(manifestFile, xml, 'utf8');
    setRenameManifestPackage(decodeDir, newPkg);

    // 2b. Inject CloneGuardProvider DEX to prevent cross-app Meta/signature SecurityException crashes
    await injectCloneGuard(decodeDir, newPkg, tc, env);

    // 3. Stamp real app icon PNGs with clone badge number
    await badgeIconPngs(decodeDir, iconName, badge, badgeColor);

    // 4. Rebuild APK using apktool's built-in patched aapt2 (+ auto-heal R8-stripped attrs)
    await apktoolBuildWithHeal(javaBin, decodeDir, rebuiltApk, env);

    // 5. Zipalign
    await execAsync(tc.zipalign, ['-f', '-p', '4', rebuiltApk, alignedApk], { env });

    // 6. Sign v1+v2+v3
    await execAsync('cmd.exe', [
      '/c', tc.apksigner, 'sign',
      '--ks', KEYSTORE_PATH,
      '--ks-key-alias', 'mch_fbclone',
      '--ks-pass', 'pass:mchclone123',
      '--key-pass', 'pass:mchclone123',
      '--out', finalApk,
      alignedApk,
    ], { env });

    // 7. If source app has Split APKs, clone & sign each split with matching newPkg + keystore
    const splitFiles = [];
    if (splitPaths && splitPaths.length) {
      const splitOutDir = path.join(BUILT_APKS_DIR, `${safeBase}_splits`);
      fs.mkdirSync(splitOutDir, { recursive: true });
      for (const sp of splitPaths) {
        const outSp = path.join(splitOutDir, path.basename(sp));
        await cloneSplitApk({ splitApkPath: sp, newPkg, outPath: outSp, tc, env });
        splitFiles.push(outSp);
      }
    }

    const st = fs.statSync(finalApk);
    const meta = {
      fileName,
      fullPath: finalApk,
      splitFiles,
      appName: cloneName,
      packageName: newPkg,
      sourcePkg: oldPkg,
      badge: String(badge || ''),
      color: badgeColor,
      mode: splitFiles.length ? 'native-split' : 'native-apk',
      sizeBytes: st.size,
      createdAt: new Date().toISOString(),
    };
    saveToManifest(meta);
    return meta;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function buildSplitFromDecoded({ preDecodedSplitDir, newPkg, outPath, tc, env }) {
  const javaBin = path.join(tc.jdk, 'bin', 'java.exe');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-split-fast-'));
  try {
    const decodeDir = path.join(workDir, 'dec');
    fs.cpSync(preDecodedSplitDir, decodeDir, { recursive: true });
    const rebuilt = path.join(workDir, 'rebuilt.apk');
    const aligned = path.join(workDir, 'aligned.apk');
    setRenameManifestPackage(decodeDir, newPkg);
    await apktoolBuildWithHeal(javaBin, decodeDir, rebuilt, env, '512m');
    await execAsync(tc.zipalign, ['-f', '-p', '4', rebuilt, aligned], { env });
    await execAsync('cmd.exe', [
      '/c', tc.apksigner, 'sign',
      '--ks', KEYSTORE_PATH,
      '--ks-key-alias', 'mch_fbclone',
      '--ks-pass', 'pass:mchclone123',
      '--key-pass', 'pass:mchclone123',
      '--out', outPath,
      aligned,
    ], { env });
    return outPath;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function buildCloneFromDecoded({ preDecodedBaseDir, preDecodedSplits = [], cloneName, badge, suffix, badgeColor = '#0EA5E9', tc, env }) {
  const javaBin = path.join(tc.jdk, 'bin', 'java.exe');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-fast-clone-'));
  try {
    const decodeDir = path.join(workDir, 'decoded');
    fs.cpSync(preDecodedBaseDir, decodeDir, { recursive: true });

    const rebuiltApk = path.join(workDir, 'rebuilt.apk');
    const alignedApk = path.join(workDir, 'aligned.apk');
    const cleanSuffix = sanitizeSuffix(suffix || `c${badge || '1'}`);
    const safeBase = sanitizeFileName(cloneName);
    const fileName = `${safeBase}.apk`;
    const finalApk = path.join(BUILT_APKS_DIR, fileName);

    const manifestFile = path.join(decodeDir, 'AndroidManifest.xml');
    const rawXml = fs.readFileSync(manifestFile, 'utf8');
    const { xml, oldPkg, newPkg, iconName } = rewriteManifest(rawXml, { newSuffix: cleanSuffix, newLabel: cloneName });
    fs.writeFileSync(manifestFile, xml, 'utf8');
    setRenameManifestPackage(decodeDir, newPkg);
    await injectCloneGuard(decodeDir, newPkg, tc, env);

    await badgeIconPngs(decodeDir, iconName, badge, badgeColor);
    await apktoolBuildWithHeal(javaBin, decodeDir, rebuiltApk, env);
    await execAsync(tc.zipalign, ['-f', '-p', '4', rebuiltApk, alignedApk], { env });
    await execAsync('cmd.exe', [
      '/c', tc.apksigner, 'sign',
      '--ks', KEYSTORE_PATH,
      '--ks-key-alias', 'mch_fbclone',
      '--ks-pass', 'pass:mchclone123',
      '--key-pass', 'pass:mchclone123',
      '--out', finalApk,
      alignedApk,
    ], { env });

    // Build all splits with bounded pool (2 at a time — fast & low RAM!)
    let splitFiles = [];
    if (preDecodedSplits.length) {
      const splitOutDir = path.join(BUILT_APKS_DIR, `${safeBase}_splits`);
      fs.mkdirSync(splitOutDir, { recursive: true });
      splitFiles = await runPool(preDecodedSplits, 2, (sp) => {
        const outSp = path.join(splitOutDir, sp.fileName);
        return buildSplitFromDecoded({ preDecodedSplitDir: sp.dir, newPkg, outPath: outSp, tc, env });
      });
    }

    const st = fs.statSync(finalApk);
    const meta = {
      fileName,
      fullPath: finalApk,
      splitFiles,
      appName: cloneName,
      packageName: newPkg,
      sourcePkg: oldPkg,
      badge: String(badge || ''),
      color: badgeColor,
      mode: splitFiles.length ? 'native-split' : 'native-apk',
      sizeBytes: st.size,
      createdAt: new Date().toISOString(),
    };
    saveToManifest(meta);
    return meta;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function cloneNativeBatch({ adbBin, serial, packageName, localApkPath, namePrefix, startNum = 1, count = 1, badgeColor = '#0EA5E9' }) {
  const tc = getNativeToolchain();
  if (!tc.ready) throw new Error('Native Cloner toolchain incomplete (need JDK + Android SDK + apktool.jar).');

  let apkPath = localApkPath ? localApkPath.trim().replace(/^"|"$/g, '') : '';
  let splitPaths = [];
  let splitWarning = null;

  if (!apkPath) {
    if (!serial || !packageName) throw new Error('Select a connected phone & app package, or provide a local APK path.');
    const pulled = await pullApkFromPhone(adbBin, serial, packageName);
    apkPath = pulled.localPath;
    splitPaths = pulled.splitPaths || [];
  }

  const n = Math.max(1, Math.min(parseInt(count, 10) || 1, 10));
  const start = Math.max(1, parseInt(startNum, 10) || 1);
  const baseLabel = (namePrefix || packageName || 'App').trim();
  const palette = ['#0EA5E9', '#10B981', '#8B5CF6', '#F97316', '#F43F5E', '#14B8A6', '#EAB308', '#1877F2'];

  const env = { ...process.env, JAVA_HOME: tc.jdk, PATH: `${path.join(tc.jdk, 'bin')};${process.env.PATH || ''}` };
  const javaBin = path.join(tc.jdk, 'bin', 'java.exe');
  const masterWork = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-batch-master-'));

  try {
    // 1. DECODE ONCE (base + bounded pool for splits — zero OOM, huge speedup!)
    const masterBaseDir = path.join(masterWork, 'base');
    await execAsync(javaBin, ['-Xmx1024m', '-jar', APKTOOL_JAR, 'd', '-f', '-s', '-o', masterBaseDir, apkPath], { env, timeout: 180000 });
    const preDecodedSplits = await runPool(splitPaths, 2, async (sp, idx) => {
      const dir = path.join(masterWork, `split_${idx}`);
      await execAsync(javaBin, ['-Xmx512m', '-jar', APKTOOL_JAR, 'd', '-f', '-s', '-o', dir, sp], { env, timeout: 180000 });
      return { fileName: path.basename(sp), dir };
    });

    // 2. BUILD CLONES WITH BOUNDED CONCURRENCY (2 parallel workers)
    const jobs = [];
    for (let i = 0; i < n; i++) {
      const num = start + i;
      jobs.push({
        cloneName: `${baseLabel} ${num}`,
        badge: String(num),
        suffix: `c${num}`,
        badgeColor: n > 1 ? palette[(num - 1) % palette.length] : badgeColor,
      });
    }

    const built = await runPool(jobs, 2, (job) => buildCloneFromDecoded({
      preDecodedBaseDir: masterBaseDir,
      preDecodedSplits,
      ...job,
      tc,
      env,
    }));
    built.sort((a, b) => (parseInt(a.badge, 10) || 0) - (parseInt(b.badge, 10) || 0));

    return { built, splitWarning };
  } finally {
    try { fs.rmSync(masterWork, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = {
  getNativeToolchain,
  listPhoneApps,
  pullApkFromPhone,
  cloneSingleNativeApk,
  cloneNativeBatch,
};
