const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const HUB_DIR = __dirname;
const BUILT_APKS_DIR = path.join(HUB_DIR, 'built_apks');
const KEYSTORE_DIR = path.join(HUB_DIR, 'keystore');
const KEYSTORE_PATH = path.join(KEYSTORE_DIR, 'mch-fbclone.jks');
const MANIFEST_PATH = path.join(BUILT_APKS_DIR, 'manifest.json');

fs.mkdirSync(BUILT_APKS_DIR, { recursive: true });
fs.mkdirSync(KEYSTORE_DIR, { recursive: true });

function execAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: opts.timeout || 120000, cwd: opts.cwd, env: opts.env }, (err, stdout, stderr) => {
      if (err) {
        const msg = [stderr, stdout, err.message].filter(Boolean).join('\n').trim();
        return reject(new Error(msg));
      }
      resolve((stdout || '').trim());
    });
  });
}

function findJdk() {
  const candidates = [
    process.env.JAVA_HOME,
    'C:\\Program Files\\Microsoft',
    'C:\\Program Files\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Android\\Android Studio\\jbr',
  ].filter(Boolean);

  for (const base of candidates) {
    if (fs.existsSync(path.join(base, 'bin', 'javac.exe'))) {
      return base;
    }
    if (fs.existsSync(base)) {
      try {
        for (const entry of fs.readdirSync(base)) {
          const full = path.join(base, entry);
          if (fs.existsSync(path.join(full, 'bin', 'javac.exe'))) {
            return full;
          }
        }
      } catch (_) {}
    }
  }
  return '';
}

function findAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    'C:\\Android\\Sdk',
    path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk'),
  ].filter(Boolean);

  for (const sdk of candidates) {
    const btRoot = path.join(sdk, 'build-tools');
    const platRoot = path.join(sdk, 'platforms');
    if (fs.existsSync(btRoot) && fs.existsSync(platRoot)) {
      const btVersions = fs.readdirSync(btRoot).sort().reverse();
      const platVersions = fs.readdirSync(platRoot).filter((p) => p.startsWith('android-')).sort((a, b) => {
        return parseInt(b.replace('android-', ''), 10) - parseInt(a.replace('android-', ''), 10);
      });
      for (const bt of btVersions) {
        const btDir = path.join(btRoot, bt);
        const aapt2 = path.join(btDir, 'aapt2.exe');
        const d8 = path.join(btDir, 'd8.bat');
        const zipalign = path.join(btDir, 'zipalign.exe');
        const apksigner = path.join(btDir, 'apksigner.bat');
        if (fs.existsSync(aapt2) && fs.existsSync(d8) && fs.existsSync(zipalign) && fs.existsSync(apksigner)) {
          for (const plat of platVersions) {
            const androidJar = path.join(platRoot, plat, 'android.jar');
            if (fs.existsSync(androidJar)) {
              const apiLevel = parseInt(plat.replace('android-', ''), 10) || 34;
              return { sdk, btDir, aapt2, d8, zipalign, apksigner, androidJar, apiLevel, buildToolsVersion: bt };
            }
          }
        }
      }
    }
  }
  return null;
}

function getToolchainStatus() {
  const jdk = findJdk();
  const android = findAndroidSdk();
  return {
    ready: Boolean(jdk && android),
    jdk: jdk || null,
    sdk: android ? android.sdk : null,
    buildTools: android ? android.buildToolsVersion : null,
    apiLevel: android ? android.apiLevel : null,
  };
}

async function ensureKeystore(jdk) {
  if (fs.existsSync(KEYSTORE_PATH)) return KEYSTORE_PATH;
  const keytool = path.join(jdk, 'bin', 'keytool.exe');
  await execAsync(keytool, [
    '-genkeypair',
    '-v',
    '-keystore', KEYSTORE_PATH,
    '-alias', 'mch_fbclone',
    '-keyalg', 'RSA',
    '-keysize', '2048',
    '-validity', '10000',
    '-storepass', 'mchclone123',
    '-keypass', 'mchclone123',
    '-dname', 'CN=MobileControlHub, OU=CloneStudio, O=MCH, L=Local, ST=Local, C=IN',
  ]);
  return KEYSTORE_PATH;
}

function sanitizePkgSegment(str) {
  let clean = String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) clean = 'c1';
  if (/^[0-9]/.test(clean)) clean = 'c' + clean;
  return clean.slice(0, 24);
}

function sanitizeFileName(str) {
  return String(str || 'FB_Clone').replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'FB_Clone';
}

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, "\\'");
}

function javaEscape(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function normalizeHexColor(hex) {
  const m = String(hex || '').trim().match(/^#?([0-9a-fA-F]{6})$/);
  return m ? `#${m[1].toUpperCase()}` : '#1877F2';
}

async function generateIconPng(outPath, hexColor, badgeText) {
  const safeColor = normalizeHexColor(hexColor);
  const safeBadge = String(badgeText || '').trim().slice(0, 4).replace(/'/g, "''");
  const safeOut = outPath.replace(/'/g, "''");

  const psScript = `
Add-Type -AssemblyName System.Drawing
$size = 192
$bmp = New-Object System.Drawing.Bitmap($size, $size)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

$bgColor = [System.Drawing.ColorTranslator]::FromHtml('${safeColor}')
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 42
$rect = New-Object System.Drawing.Rectangle(6, 6, 180, 180)
$path.AddArc($rect.X, $rect.Y, $r, $r, 180, 90)
$path.AddArc($rect.Right - $r, $rect.Y, $r, $r, 270, 90)
$path.AddArc($rect.Right - $r, $rect.Bottom - $r, $r, $r, 0, 90)
$path.AddArc($rect.X, $rect.Bottom - $r, $r, $r, 90, 90)
$path.CloseFigure()

$brush = New-Object System.Drawing.SolidBrush($bgColor)
$g.FillPath($brush, $path)

$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Center

$fFont = New-Object System.Drawing.Font('Segoe UI', 112, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$g.DrawString('f', $fFont, $whiteBrush, (New-Object System.Drawing.RectangleF(0, 10, 192, 186)), $sf)

$badge = '${safeBadge}'
if ($badge.Length -gt 0) {
  $bx = 108; $by = 108; $bw = 78; $bh = 78
  $ringBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 11, 15, 25))
  $g.FillEllipse($ringBrush, $bx - 4, $by - 4, $bw + 8, $bh + 8)
  $badgeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $g.FillEllipse($badgeBrush, $bx, $by, $bw, $bh)
  $bSize = if ($badge.Length -le 2) { 38 } elseif ($badge.Length -eq 3) { 28 } else { 22 }
  $bFont = New-Object System.Drawing.Font('Segoe UI', $bSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
  $g.DrawString($badge, $bFont, $textBrush, (New-Object System.Drawing.RectangleF($bx, $by + 1, $bw, $bh)), $sf)
  $ringBrush.Dispose(); $badgeBrush.Dispose(); $bFont.Dispose(); $textBrush.Dispose()
}

$bmp.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::Png)
$fFont.Dispose(); $whiteBrush.Dispose(); $brush.Dispose(); $path.Dispose(); $g.Dispose(); $bmp.Dispose()
`;
  await execAsync('powershell', ['-NoProfile', '-Command', psScript], { timeout: 20000 });
}

function getModeConfig(mode, customUrl) {
  if (mode === 'lite') {
    return {
      url: 'https://mbasic.facebook.com',
      userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    };
  }
  if (mode === 'desktop') {
    return {
      url: 'https://www.facebook.com',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
  }
  if (mode === 'custom' && customUrl && /^https?:\/\//i.test(customUrl.trim())) {
    return {
      url: customUrl.trim(),
      userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    };
  }
  return {
    url: 'https://m.facebook.com',
    userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  };
}

function generateMainActivityJava({ packageName, startUrl, userAgent, accentColor, appName }) {
  return `package ${packageName};

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ProgressBar;
import android.widget.Toast;

public class MainActivity extends Activity {
    private static final String START_URL = "${javaEscape(startUrl)}";
    private static final String CUSTOM_UA = "${javaEscape(userAgent)}";
    private static final int FILE_CHOOSER_REQ = 1001;

    private WebView webView;
    private ProgressBar progressBar;
    private FrameLayout rootLayout;
    private FrameLayout fullscreenContainer;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private ValueCallback<Uri[]> filePathCallback;
    private long lastBackPress = 0L;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        requestWindowFeature(Window.FEATURE_NO_TITLE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            Window w = getWindow();
            w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            try {
                w.setStatusBarColor(Color.parseColor("${javaEscape(accentColor)}"));
            } catch (Exception ignored) {
                w.setStatusBarColor(Color.parseColor("#1877F2"));
            }
        }

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#0B0F19"));

        webView = new WebView(this);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        FrameLayout.LayoutParams pbParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                10,
                Gravity.TOP
        );
        progressBar.setLayoutParams(pbParams);
        progressBar.setMax(100);
        progressBar.setVisibility(View.GONE);

        fullscreenContainer = new FrameLayout(this);
        fullscreenContainer.setBackgroundColor(Color.BLACK);
        fullscreenContainer.setVisibility(View.GONE);
        fullscreenContainer.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        rootLayout.addView(webView);
        rootLayout.addView(progressBar);
        rootLayout.addView(fullscreenContainer);
        setContentView(rootLayout);

        setupWebView();

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
    }

    private void setupWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setSupportMultipleWindows(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUserAgentString(CUSTOM_UA);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cm.setAcceptThirdPartyCookies(webView, true);
        }

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                return handleUri(view, uri);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUri(view, Uri.parse(url));
            }

            private boolean handleUri(WebView view, Uri uri) {
                if (uri == null) return false;
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    return false; // Always keep inside this isolated clone
                }
                // Block fb:// or intent:// from escaping to the main Facebook app
                if ("intent".equals(scheme)) {
                    try {
                        Intent parsed = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME);
                        String fallback = parsed.getStringExtra("browser_fallback_url");
                        if (fallback != null && (fallback.startsWith("http://") || fallback.startsWith("https://"))) {
                            view.loadUrl(fallback);
                        }
                    } catch (Exception ignored) {}
                    return true;
                }
                if (scheme.startsWith("fb") || "market".equals(scheme)) {
                    return true;
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                progressBar.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progressBar.setVisibility(View.GONE);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    CookieManager.getInstance().flush();
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progressBar.setProgress(newProgress);
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                }
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/*", "video/*"});
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(Intent.createChooser(intent, "Select Photo / Video"), FILE_CHOOSER_REQ);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this, "Cannot open file picker", Toast.LENGTH_SHORT).show();
                    return false;
                }
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                ));
                fullscreenContainer.setVisibility(View.VISIBLE);
                webView.setVisibility(View.GONE);
            }

            @Override
            public void onHideCustomView() {
                if (customView == null) return;
                fullscreenContainer.removeView(customView);
                fullscreenContainer.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
                customView = null;
                if (customViewCallback != null) {
                    customViewCallback.onCustomViewHidden();
                    customViewCallback = null;
                }
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQ) {
            if (filePathCallback != null) {
                Uri[] results = null;
                if (resultCode == Activity.RESULT_OK && data != null) {
                    if (data.getClipData() != null) {
                        int count = data.getClipData().getItemCount();
                        results = new Uri[count];
                        for (int i = 0; i < count; i++) {
                            results[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    }
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (customView != null) {
            webView.getWebChromeClient().onHideCustomView();
            return;
        }
        if (webView.canGoBack()) {
            webView.goBack();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackPress < 1800) {
            super.onBackPressed();
        } else {
            lastBackPress = now;
            Toast.makeText(this, "Press back again to exit ${javaEscape(appName)}", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            CookieManager.getInstance().flush();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }
}
`;
}

function generateAndroidManifestXml({ packageName, appName, versionCode, versionName }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${packageName}"
    android:versionCode="${versionCode}"
    android:versionName="${versionName}">

    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="34" />
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <application
        android:label="${xmlEscape(appName)}"
        android:icon="@mipmap/ic_launcher"
        android:roundIcon="@mipmap/ic_launcher"
        android:hardwareAccelerated="true"
        android:allowBackup="false"
        android:supportsRtl="true"
        android:theme="@android:style/Theme.DeviceDefault.NoActionBar">

        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:configChanges="orientation|screenSize|keyboardHidden|smallestScreenSize|screenLayout"
            android:windowSoftInputMode="adjustResize">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;
}

function loadManifest() {
  try {
    if (fs.existsSync(MANIFEST_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.filter((item) => fs.existsSync(path.join(BUILT_APKS_DIR, item.fileName)));
      }
    }
  } catch (_) {}
  return [];
}

function saveManifest(list) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(list, null, 2), 'utf8');
}

function listBuiltApks() {
  const list = loadManifest();
  // Also include any untracked .apk files in built_apks/
  const tracked = new Set(list.map((i) => i.fileName));
  try {
    for (const f of fs.readdirSync(BUILT_APKS_DIR)) {
      if (f.toLowerCase().endsWith('.apk') && !tracked.has(f)) {
        const st = fs.statSync(path.join(BUILT_APKS_DIR, f));
        list.push({
          fileName: f,
          appName: f.replace(/\.apk$/i, ''),
          packageName: 'unknown',
          badge: '',
          color: '#1877F2',
          mode: 'mobile',
          startUrl: 'https://m.facebook.com',
          sizeBytes: st.size,
          createdAt: st.mtime.toISOString(),
        });
      }
    }
  } catch (_) {}
  return list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function deleteBuiltApk(fileName) {
  const safe = path.basename(fileName);
  const full = path.join(BUILT_APKS_DIR, safe);
  if (fs.existsSync(full)) fs.unlinkSync(full);
  const list = loadManifest().filter((i) => i.fileName !== safe);
  saveManifest(list);
  return true;
}

async function buildSingleClone(opts = {}) {
  const jdk = findJdk();
  const android = findAndroidSdk();
  if (!jdk) throw new Error('JDK 17+ not found on PC. Install JDK first.');
  if (!android) throw new Error('Android SDK build-tools not found (C:\\Android\\Sdk).');

  await ensureKeystore(jdk);

  const appName = (opts.appName || 'FB 1').trim();
  const badge = (opts.badge !== undefined ? String(opts.badge) : '').trim();
  const color = normalizeHexColor(opts.color || '#1877F2');
  const mode = opts.mode || 'mobile';
  const modeCfg = getModeConfig(mode, opts.customUrl);
  const pkgSlug = sanitizePkgSegment(opts.packageSuffix || appName);
  const packageName = `com.mch.fbclone.${pkgSlug}`;
  const fileName = `${sanitizeFileName(appName)}.apk`;
  const finalApkPath = path.join(BUILT_APKS_DIR, fileName);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-fbclone-'));
  const env = { ...process.env, JAVA_HOME: jdk, PATH: `${path.join(jdk, 'bin')};${process.env.PATH || ''}` };

  try {
    const resDir = path.join(workDir, 'res');
    const mipmapDir = path.join(resDir, 'mipmap-xxxhdpi');
    const srcPkgDir = path.join(workDir, 'src', ...packageName.split('.'));
    const genDir = path.join(workDir, 'gen');
    const objDir = path.join(workDir, 'obj');
    const compiledResZip = path.join(workDir, 'compiled_res.zip');
    const baseApk = path.join(workDir, 'base.apk');
    const alignedApk = path.join(workDir, 'aligned.apk');
    const dexDir = path.join(workDir, 'dex');

    fs.mkdirSync(mipmapDir, { recursive: true });
    fs.mkdirSync(srcPkgDir, { recursive: true });
    fs.mkdirSync(genDir, { recursive: true });
    fs.mkdirSync(objDir, { recursive: true });
    fs.mkdirSync(dexDir, { recursive: true });

    // 1. Generate custom launcher icon PNG
    await generateIconPng(path.join(mipmapDir, 'ic_launcher.png'), color, badge);

    // 2. Write AndroidManifest.xml and MainActivity.java
    const manifestPath = path.join(workDir, 'AndroidManifest.xml');
    fs.writeFileSync(manifestPath, generateAndroidManifestXml({
      packageName,
      appName,
      versionCode: 1,
      versionName: '1.0',
    }), 'utf8');

    const javaPath = path.join(srcPkgDir, 'MainActivity.java');
    fs.writeFileSync(javaPath, generateMainActivityJava({
      packageName,
      startUrl: modeCfg.url,
      userAgent: modeCfg.userAgent,
      accentColor: color,
      appName,
    }), 'utf8');

    // 3. Compile resources with aapt2
    await execAsync(android.aapt2, ['compile', '--dir', resDir, '-o', compiledResZip], { env });

    // 4. Link resources -> base.apk + R.java
    await execAsync(android.aapt2, [
      'link',
      '-o', baseApk,
      '-I', android.androidJar,
      '--manifest', manifestPath,
      '--java', genDir,
      '--min-sdk-version', '24',
      '--target-sdk-version', String(android.apiLevel),
      compiledResZip,
    ], { env });

    // 5. Compile Java -> .class
    const javac = path.join(jdk, 'bin', 'javac.exe');
    const rJavaPath = path.join(genDir, ...packageName.split('.'), 'R.java');
    const javaFiles = [javaPath];
    if (fs.existsSync(rJavaPath)) javaFiles.push(rJavaPath);

    await execAsync(javac, [
      '-source', '1.8',
      '-target', '1.8',
      '-cp', android.androidJar,
      '-d', objDir,
      ...javaFiles,
    ], { env });

    // 6. Convert .class -> classes.dex with d8
    const classFiles = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir)) {
        const f = path.join(dir, e);
        if (fs.statSync(f).isDirectory()) walk(f);
        else if (f.endsWith('.class')) classFiles.push(f);
      }
    })(objDir);

    await execAsync('cmd.exe', [
      '/c',
      android.d8,
      '--min-api', '24',
      '--lib', android.androidJar,
      '--output', dexDir,
      ...classFiles,
    ], { env });

    // 7. Add classes.dex into base.apk using jar.exe (from JDK)
    const jarBin = path.join(jdk, 'bin', 'jar.exe');
    await execAsync(jarBin, ['uf', baseApk, '-C', dexDir, 'classes.dex'], { env });

    // 8. Align APK with zipalign
    await execAsync(android.zipalign, ['-f', '-p', '4', baseApk, alignedApk], { env });

    // 9. Sign APK with apksigner (v1 + v2 + v3)
    await execAsync('cmd.exe', [
      '/c',
      android.apksigner,
      'sign',
      '--ks', KEYSTORE_PATH,
      '--ks-key-alias', 'mch_fbclone',
      '--ks-pass', 'pass:mchclone123',
      '--key-pass', 'pass:mchclone123',
      '--out', finalApkPath,
      alignedApk,
    ], { env });

    const st = fs.statSync(finalApkPath);
    const meta = {
      fileName,
      fullPath: finalApkPath,
      appName,
      packageName,
      badge,
      color,
      mode,
      startUrl: modeCfg.url,
      sizeBytes: st.size,
      createdAt: new Date().toISOString(),
    };

    const existing = loadManifest().filter((i) => i.fileName !== fileName);
    existing.unshift(meta);
    saveManifest(existing);

    return meta;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function buildBatchClones({ prefix = 'FB', startNum = 1, count = 1, color = '#1877F2', autoColors = false, mode = 'mobile', customUrl = '' }) {
  const palette = ['#1877F2', '#10B981', '#8B5CF6', '#F97316', '#F43F5E', '#14B8A6', '#EAB308', '#06B6D4', '#EC4899', '#6366F1'];
  const n = Math.max(1, Math.min(parseInt(count, 10) || 1, 20));
  const start = Math.max(1, parseInt(startNum, 10) || 1);
  const cleanPrefix = (prefix || 'FB').trim();
  const built = [];

  for (let i = 0; i < n; i++) {
    const num = start + i;
    const appName = n === 1 && !/\d/.test(cleanPrefix) && startNum === '' ? cleanPrefix : `${cleanPrefix} ${num}`;
    const itemColor = autoColors ? palette[(num - 1) % palette.length] : color;
    const res = await buildSingleClone({
      appName,
      badge: String(num),
      color: itemColor,
      mode,
      customUrl,
      packageSuffix: `${cleanPrefix}${num}`,
    });
    built.push(res);
  }
  return built;
}

module.exports = {
  BUILT_APKS_DIR,
  getToolchainStatus,
  listBuiltApks,
  deleteBuiltApk,
  buildSingleClone,
  buildBatchClones,
};
