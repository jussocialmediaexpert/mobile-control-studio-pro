const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const HUB_DIR = __dirname;
const BUILT_APKS_DIR = path.join(HUB_DIR, 'built_apks');
const KEYSTORE_PATH = path.join(HUB_DIR, 'keystore', 'mch-fbclone.jks');
const PKG = 'com.mch.appcloner';

fs.mkdirSync(BUILT_APKS_DIR, { recursive: true });

function execAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: opts.timeout || 120000, cwd: opts.cwd, env: opts.env }, (err, stdout, stderr) => {
      if (err) return reject(new Error([stderr, stdout, err.message].filter(Boolean).join('\n').trim()));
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
  ].filter(Boolean);
  for (const base of candidates) {
    if (fs.existsSync(path.join(base, 'bin', 'javac.exe'))) return base;
    if (fs.existsSync(base)) {
      for (const e of fs.readdirSync(base)) {
        const full = path.join(base, e);
        if (fs.existsSync(path.join(full, 'bin', 'javac.exe'))) return full;
      }
    }
  }
  throw new Error('JDK not found');
}

function findAndroidSdk() {
  const sdk = 'C:\\Android\\Sdk';
  const btDir = path.join(sdk, 'build-tools', '34.0.0');
  const androidJar = path.join(sdk, 'platforms', 'android-34', 'android.jar');
  if (!fs.existsSync(androidJar)) throw new Error('Android SDK 34 not found');
  return {
    sdk,
    androidJar,
    aapt2: path.join(btDir, 'aapt2.exe'),
    d8: path.join(btDir, 'd8.bat'),
    zipalign: path.join(btDir, 'zipalign.exe'),
    apksigner: path.join(btDir, 'apksigner.bat'),
  };
}

async function generateAppIcon(outPath) {
  const safeOut = outPath.replace(/'/g, "''");
  const ps = `
Add-Type -AssemblyName System.Drawing
$size = 192
$bmp = New-Object System.Drawing.Bitmap($size, $size)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

$rect = New-Object System.Drawing.Rectangle(6, 6, 180, 180)
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 44
$path.AddArc($rect.X, $rect.Y, $r, $r, 180, 90)
$path.AddArc($rect.Right - $r, $rect.Y, $r, $r, 270, 90)
$path.AddArc($rect.Right - $r, $rect.Bottom - $r, $r, $r, 0, 90)
$path.AddArc($rect.X, $rect.Bottom - $r, $r, $r, 90, 90)
$path.CloseFigure()

$grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.ColorTranslator]::FromHtml('#1976D2'), [System.Drawing.ColorTranslator]::FromHtml('#0EA5E9'), 45)
$g.FillPath($grad, $path)

$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 10)
$pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
$g.DrawRectangle($pen, 44, 44, 66, 66)
$whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(245, 255, 255, 255))
$g.FillRectangle($whiteBrush, 82, 82, 66, 66)

$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Center
$font = New-Object System.Drawing.Font('Segoe UI', 44, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$inkBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#1976D2'))
$g.DrawString('✓', $font, $inkBrush, (New-Object System.Drawing.RectangleF(82, 80, 66, 66)), $sf)

$bmp.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::Png)
$font.Dispose(); $inkBrush.Dispose(); $whiteBrush.Dispose(); $pen.Dispose(); $grad.Dispose(); $path.Dispose(); $g.Dispose(); $bmp.Dispose()
`;
  await execAsync('powershell', ['-NoProfile', '-Command', ps], { timeout: 20000 });
}

function generateManifest() {
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${PKG}"
    android:versionCode="9"
    android:versionName="4.1">

    <uses-sdk android:minSdkVersion="28" android:targetSdkVersion="34" />
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <uses-permission android:name="android.permission.QUERY_ALL_PACKAGES" />
    <uses-permission android:name="android.permission.REQUEST_DELETE_PACKAGES" />

    <application
        android:label="MCH App Cloner"
        android:icon="@mipmap/ic_launcher"
        android:roundIcon="@mipmap/ic_launcher"
        android:usesCleartextTraffic="true"
        android:hardwareAccelerated="true"
        android:allowBackup="false"
        android:supportsRtl="true"
        android:theme="@android:style/Theme.DeviceDefault.NoActionBar">

        <activity
            android:name=".MainActivity"
            android:exported="true"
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

function generateMainActivityJava() {
  return `package ${PKG};

import android.app.Activity;
import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public class MainActivity extends Activity {
    private static final String PREF = "mch_cloner_v3";
    private static final String KEY_HUB_URL = "hub_url";
    private static final String DEFAULT_HUB_URL = "http://127.0.0.1:3847";

    private static final String[] COLORS = new String[]{
        "#1976D2", "#10B981", "#8B5CF6", "#F97316", "#F43F5E", "#14B8A6", "#EAB308", "#0EA5E9"
    };

    private final Handler ui = new Handler(Looper.getMainLooper());

    private TextView statusPill;
    private Button tabInstalled, tabCloned, tabApks;
    private EditText searchBox;
    private LinearLayout listLayout;

    // Configurator overlay (App Cloner style detail screen)
    private FrameLayout rootFrame;
    private LinearLayout configOverlay;
    private ImageView cfgIconPreview;
    private TextView cfgPkgText;
    private EditText cfgNameEt, cfgStartEt, cfgCountEt;
    private String cfgSelectedColor = "#1976D2";
    private AppEntry cfgCurrentApp = null;
    private LinearLayout cfgColorRow;

    private int activeTab = 0; // 0 = Installed Apps, 1 = Cloned Apps, 2 = Built APKs
    private List<AppEntry> installedApps = new ArrayList<>();
    private List<AppEntry> clonedApps = new ArrayList<>();
    private List<JSONObject> builtApks = new ArrayList<>();
    private boolean hubOnline = false;

    private static class AppEntry {
        String label;
        String pkg;
        String version;
        Drawable icon;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        Window w = getWindow();
        w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        w.setStatusBarColor(Color.parseColor("#09090B"));
        w.setNavigationBarColor(Color.parseColor("#09090B"));

        rootFrame = new FrameLayout(this);
        rootFrame.setBackgroundColor(Color.parseColor("#09090B"));

        LinearLayout main = new LinearLayout(this);
        main.setOrientation(LinearLayout.VERTICAL);
        main.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Apple iOS-Style Minimal Obsidian Top Header
        LinearLayout appBar = new LinearLayout(this);
        appBar.setOrientation(LinearLayout.HORIZONTAL);
        appBar.setGravity(Gravity.CENTER_VERTICAL);
        appBar.setBackgroundColor(Color.parseColor("#09090B"));
        appBar.setPadding(dp(16), dp(16), dp(16), dp(10));

        LinearLayout titleCol = new LinearLayout(this);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        titleCol.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout titleRow = new LinearLayout(this);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);

        TextView title = new TextView(this);
        title.setText("MCH Cloner");
        title.setTextColor(Color.parseColor("#F5F5F7"));
        title.setTextSize(22);
        title.setTypeface(Typeface.DEFAULT_BOLD);

        TextView proTag = new TextView(this);
        proTag.setText("PRO");
        proTag.setTextColor(Color.parseColor("#64D2FF"));
        proTag.setTextSize(9.5f);
        proTag.setTypeface(Typeface.DEFAULT_BOLD);
        proTag.setPadding(dp(7), dp(2), dp(7), dp(2));
        proTag.setBackground(roundBox("#10253A", "#1E4B7A", 99));
        LinearLayout.LayoutParams ptP = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ptP.setMargins(dp(8), 0, 0, 0);
        proTag.setLayoutParams(ptP);

        titleRow.addView(title);
        titleRow.addView(proTag);

        TextView subtitle = new TextView(this);
        subtitle.setText("Native APK Studio · Isolated Clones");
        subtitle.setTextColor(Color.parseColor("#71717A"));
        subtitle.setTextSize(11.5f);
        subtitle.setPadding(0, dp(2), 0, 0);

        titleCol.addView(titleRow);
        titleCol.addView(subtitle);

        statusPill = new TextView(this);
        statusPill.setText("● Syncing");
        statusPill.setTextColor(Color.parseColor("#A1A1AA"));
        statusPill.setTextSize(11);
        statusPill.setTypeface(Typeface.DEFAULT_BOLD);
        statusPill.setPadding(dp(11), dp(5), dp(11), dp(5));
        statusPill.setBackground(roundBox("#141417", "#27272A", 99));
        statusPill.setOnClickListener(v -> showHubSettingsDialog());

        appBar.addView(titleCol);
        appBar.addView(statusPill);
        main.addView(appBar);

        // Apple iOS Segmented Control Tab Bar
        LinearLayout tabOuter = new LinearLayout(this);
        tabOuter.setPadding(dp(14), dp(2), dp(14), dp(8));
        LinearLayout tabBar = new LinearLayout(this);
        tabBar.setOrientation(LinearLayout.HORIZONTAL);
        tabBar.setBackground(roundBox("#141417", "#27272A", 12));
        tabBar.setPadding(dp(3), dp(3), dp(3), dp(3));
        tabBar.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        tabInstalled = makeTabButton("Installed");
        tabCloned = makeTabButton("Cloned");
        tabApks = makeTabButton("APKs");

        tabInstalled.setOnClickListener(v -> { activeTab = 0; renderCurrentTab(); });
        tabCloned.setOnClickListener(v -> { activeTab = 1; renderCurrentTab(); });
        tabApks.setOnClickListener(v -> { activeTab = 2; fetchHubStatusAndApks(); renderCurrentTab(); });

        tabBar.addView(tabInstalled);
        tabBar.addView(tabCloned);
        tabBar.addView(tabApks);
        tabOuter.addView(tabBar);
        main.addView(tabOuter);

        // Apple Search Pill
        LinearLayout searchWrap = new LinearLayout(this);
        searchWrap.setPadding(dp(14), dp(2), dp(14), dp(10));
        searchBox = new EditText(this);
        searchBox.setHint("Search apps...");
        searchBox.setHintTextColor(Color.parseColor("#52525B"));
        searchBox.setTextColor(Color.parseColor("#F5F5F7"));
        searchBox.setTextSize(13.5f);
        searchBox.setSingleLine(true);
        searchBox.setBackground(roundBox("#141417", "#27272A", 12));
        searchBox.setPadding(dp(14), dp(10), dp(14), dp(10));
        searchBox.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        searchBox.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
            public void onTextChanged(CharSequence s, int a, int b, int c) { renderCurrentTab(); }
            public void afterTextChanged(Editable s) {}
        });
        searchWrap.addView(searchBox);
        main.addView(searchWrap);

        ScrollView scroll = new ScrollView(this);
        scroll.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        listLayout = new LinearLayout(this);
        listLayout.setOrientation(LinearLayout.VERTICAL);
        listLayout.setPadding(dp(14), dp(2), dp(14), dp(18));
        scroll.addView(listLayout);
        main.addView(scroll);

        rootFrame.addView(main);
        buildConfigOverlay();
        rootFrame.addView(configOverlay);

        setContentView(rootFrame);

        scanApps();
        renderCurrentTab();
        fetchHubStatusAndApks();
    }

    @Override
    protected void onResume() {
        super.onResume();
        scanApps();
        renderCurrentTab();
        fetchHubStatusAndApks();
    }

    @Override
    public void onBackPressed() {
        if (configOverlay.getVisibility() == View.VISIBLE) {
            configOverlay.setVisibility(View.GONE);
            return;
        }
        super.onBackPressed();
    }

    private String getHubUrl() {
        return getSharedPreferences(PREF, MODE_PRIVATE).getString(KEY_HUB_URL, DEFAULT_HUB_URL);
    }

    private void saveHubUrl(String url) {
        String clean = url.trim().replaceAll("/+$", "");
        if (!clean.startsWith("http")) clean = "http://" + clean;
        getSharedPreferences(PREF, MODE_PRIVATE).edit().putString(KEY_HUB_URL, clean).apply();
    }

    private void showHubSettingsDialog() {
        EditText et = new EditText(this);
        et.setText(getHubUrl());
        et.setHint("http://127.0.0.1:3847 or http://192.168.x.x:3847");
        et.setSingleLine(true);

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(18), dp(10), dp(18), dp(4));
        TextView info = new TextView(this);
        info.setText("USB se connected hone par http://127.0.0.1:3847 automatic kaam karta hai. Wi-Fi ke liye PC IP daalein (e.g. http://192.168.1.5:3847).");
        info.setTextSize(12);
        info.setPadding(0, 0, 0, dp(8));
        box.addView(info);
        box.addView(et);

        new AlertDialog.Builder(this)
            .setTitle("Clone Engine Connection")
            .setView(box)
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Save & Test", (d, w) -> {
                saveHubUrl(et.getText().toString());
                fetchHubStatusAndApks();
            }).show();
    }

    private void scanApps() {
        installedApps.clear();
        clonedApps.clear();
        PackageManager pm = getPackageManager();
        List<PackageInfo> pkgs = pm.getInstalledPackages(0);
        for (PackageInfo pi : pkgs) {
            ApplicationInfo ai = pi.applicationInfo;
            if (ai == null) continue;
            if (getPackageName().equals(pi.packageName)) continue;
            if (pm.getLaunchIntentForPackage(pi.packageName) == null) continue;

            AppEntry e = new AppEntry();
            e.pkg = pi.packageName;
            e.label = ai.loadLabel(pm).toString();
            e.version = pi.versionName != null ? pi.versionName : "1.0";
            try { e.icon = ai.loadIcon(pm); } catch (Exception ignored) {}

            if (e.pkg.matches(".*\\\\.c[0-9]+$") || e.pkg.startsWith("com.mch.fbclone.")) {
                clonedApps.add(e);
            } else {
                installedApps.add(e);
            }
        }
        Collections.sort(installedApps, (a, b) -> a.label.compareToIgnoreCase(b.label));
        Collections.sort(clonedApps, (a, b) -> a.label.compareToIgnoreCase(b.label));
    }

    private void fetchHubStatusAndApks() {
        new Thread(() -> {
            try {
                String resp = httpRequest("GET", getHubUrl() + "/api/fb-clones", null, 4000);
                JSONObject json = new JSONObject(resp);
                JSONArray arr = json.optJSONArray("apks");
                List<JSONObject> list = new ArrayList<>();
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) list.add(arr.getJSONObject(i));
                }
                hubOnline = true;
                builtApks = list;
                ui.post(() -> {
                    statusPill.setText("● Ready");
                    statusPill.setTextColor(Color.parseColor("#30D158"));
                    statusPill.setBackground(roundBox("#0C2415", "#1F5130", 99));
                    if (activeTab == 2) renderCurrentTab();
                });
            } catch (Exception e) {
                hubOnline = false;
                ui.post(() -> {
                    statusPill.setText("● Offline");
                    statusPill.setTextColor(Color.parseColor("#FF453A"));
                    statusPill.setBackground(roundBox("#2A1215", "#5C1E24", 99));
                });
            }
        }).start();
    }

    private void renderCurrentTab() {
        styleTabBtn(tabInstalled, activeTab == 0, "Installed (" + installedApps.size() + ")");
        styleTabBtn(tabCloned, activeTab == 1, "Cloned (" + clonedApps.size() + ")");
        styleTabBtn(tabApks, activeTab == 2, "APKs (" + builtApks.size() + ")");

        listLayout.removeAllViews();
        String q = searchBox.getText().toString().trim().toLowerCase();

        if (activeTab == 0) {
            for (AppEntry app : installedApps) {
                if (!q.isEmpty() && !app.label.toLowerCase().contains(q) && !app.pkg.toLowerCase().contains(q)) continue;
                listLayout.addView(buildInstalledAppRow(app));
            }
        } else if (activeTab == 1) {
            if (clonedApps.isEmpty()) {
                listLayout.addView(emptyCard("Abhi koi cloned native app install nahi hai.\\n\\n'INSTALLED' tab se koi bhi app select karke clone banayein!"));
                return;
            }
            for (AppEntry app : clonedApps) {
                if (!q.isEmpty() && !app.label.toLowerCase().contains(q) && !app.pkg.toLowerCase().contains(q)) continue;
                listLayout.addView(buildClonedAppRow(app));
            }
        } else {
            if (!hubOnline) {
                listLayout.addView(emptyCard("Clone Engine connected nahi hai.\\n\\nPC par Mobile Control Hub chalu rakhein aur upar status pill tap karke check karein."));
                return;
            }
            if (builtApks.isEmpty()) {
                listLayout.addView(emptyCard("Abhi koi APK file build nahi hui hai."));
                return;
            }
            for (JSONObject a : builtApks) {
                String name = a.optString("appName", a.optString("fileName"));
                if (!q.isEmpty() && !name.toLowerCase().contains(q)) continue;
                listLayout.addView(buildApkFileRow(a));
            }
        }
    }

    private View buildInstalledAppRow(AppEntry app) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackground(roundBox("#141417", "#232328", 14));
        row.setPadding(dp(12), dp(11), dp(12), dp(11));
        LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rp.setMargins(0, 0, 0, dp(8));
        row.setLayoutParams(rp);

        ImageView iv = new ImageView(this);
        if (app.icon != null) iv.setImageDrawable(app.icon);
        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(dp(44), dp(44));
        ip.setMargins(0, 0, dp(12), 0);
        iv.setLayoutParams(ip);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView name = new TextView(this);
        name.setText(app.label);
        name.setTextColor(Color.parseColor("#F5F5F7"));
        name.setTextSize(15);
        name.setTypeface(Typeface.DEFAULT_BOLD);

        TextView meta = new TextView(this);
        meta.setText(app.pkg + " · v" + app.version);
        meta.setTextColor(Color.parseColor("#71717A"));
        meta.setTextSize(11);

        col.addView(name);
        col.addView(meta);

        TextView arrow = new TextView(this);
        arrow.setText("Clone");
        arrow.setTextColor(Color.parseColor("#0A84FF"));
        arrow.setTextSize(12);
        arrow.setTypeface(Typeface.DEFAULT_BOLD);
        arrow.setPadding(dp(11), dp(5), dp(11), dp(5));
        arrow.setBackground(roundBox("#102238", "#1D406B", 99));

        row.setOnClickListener(v -> openConfigurator(app));
        row.addView(iv);
        row.addView(col);
        row.addView(arrow);
        return row;
    }

    private View buildClonedAppRow(AppEntry app) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(roundBox("#141417", "#27272A", 16));
        card.setPadding(dp(14), dp(13), dp(14), dp(13));
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cp.setMargins(0, 0, 0, dp(10));
        card.setLayoutParams(cp);

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);

        ImageView iv = new ImageView(this);
        if (app.icon != null) iv.setImageDrawable(app.icon);
        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(dp(46), dp(46));
        ip.setMargins(0, 0, dp(12), 0);
        iv.setLayoutParams(ip);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView name = new TextView(this);
        name.setText(app.label);
        name.setTextColor(Color.parseColor("#F5F5F7"));
        name.setTextSize(16);
        name.setTypeface(Typeface.DEFAULT_BOLD);

        TextView pkg = new TextView(this);
        pkg.setText(app.pkg);
        pkg.setTextColor(Color.parseColor("#64D2FF"));
        pkg.setTextSize(11.5f);

        col.addView(name);
        col.addView(pkg);
        top.addView(iv);
        top.addView(col);
        card.addView(top);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rp.setMargins(0, dp(11), 0, 0);
        row.setLayoutParams(rp);

        Button openBtn = makePill("Open App", "#0A84FF", "#FFFFFF");
        LinearLayout.LayoutParams p1 = new LinearLayout.LayoutParams(0, dp(38), 1.3f);
        p1.setMargins(0, 0, dp(8), 0);
        openBtn.setLayoutParams(p1);
        openBtn.setOnClickListener(v -> {
            Intent launch = getPackageManager().getLaunchIntentForPackage(app.pkg);
            if (launch != null) startActivity(launch);
        });

        Button uninstBtn = makePill("Uninstall", "#2A1215", "#FF453A");
        uninstBtn.setLayoutParams(new LinearLayout.LayoutParams(0, dp(38), 1f));
        uninstBtn.setOnClickListener(v -> {
            Intent i = new Intent(Intent.ACTION_DELETE, Uri.parse("package:" + app.pkg));
            startActivity(i);
        });

        row.addView(openBtn);
        row.addView(uninstBtn);
        card.addView(row);
        return card;
    }

    private View buildApkFileRow(JSONObject a) {
        String fileName = a.optString("fileName");
        String appName = a.optString("appName", fileName);
        String pkg = a.optString("packageName", "");
        long kb = Math.max(1, a.optLong("sizeBytes", 0) / 1024);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackground(roundBox("#111827", "#1E293B", 11));
        row.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rp.setMargins(0, 0, 0, dp(8));
        row.setLayoutParams(rp);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView t = new TextView(this);
        t.setText(appName + " (" + kb + " KB)");
        t.setTextColor(Color.parseColor("#F8FAFC"));
        t.setTextSize(14.5f);
        t.setTypeface(Typeface.DEFAULT_BOLD);

        TextView s = new TextView(this);
        s.setText(pkg);
        s.setTextColor(Color.parseColor("#64748B"));
        s.setTextSize(11.5f);

        col.addView(t);
        col.addView(s);

        Button inst = makePill("Install", "#1976D2", "#FFFFFF");
        inst.setOnClickListener(v -> installBuiltApk(fileName));

        row.addView(col);
        row.addView(inst);
        return row;
    }

    // --- App Cloner Style Configuration Screen ---
    private void buildConfigOverlay() {
        configOverlay = new LinearLayout(this);
        configOverlay.setOrientation(LinearLayout.VERTICAL);
        configOverlay.setBackgroundColor(Color.parseColor("#09090B"));
        configOverlay.setVisibility(View.GONE);
        configOverlay.setClickable(true);
        configOverlay.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Apple Sheet Top Bar
        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setBackgroundColor(Color.parseColor("#09090B"));
        top.setPadding(dp(14), dp(14), dp(14), dp(10));

        Button back = makePill("‹ Back", "#18181B", "#0A84FF");
        back.setOnClickListener(v -> configOverlay.setVisibility(View.GONE));

        TextView ttl = new TextView(this);
        ttl.setText("Configure Clone");
        ttl.setTextColor(Color.parseColor("#F5F5F7"));
        ttl.setTextSize(18);
        ttl.setTypeface(Typeface.DEFAULT_BOLD);
        ttl.setPadding(dp(12), 0, 0, 0);

        top.addView(back);
        top.addView(ttl);
        configOverlay.addView(top);

        ScrollView sv = new ScrollView(this);
        sv.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(16), dp(16), dp(16), dp(24));

        // Icon Preview Card
        LinearLayout hero = new LinearLayout(this);
        hero.setOrientation(LinearLayout.HORIZONTAL);
        hero.setGravity(Gravity.CENTER_VERTICAL);
        hero.setBackground(roundBox("#111827", "#1E293B", 14));
        hero.setPadding(dp(14), dp(14), dp(14), dp(14));

        cfgIconPreview = new ImageView(this);
        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(dp(64), dp(64));
        ip.setMargins(0, 0, dp(14), 0);
        cfgIconPreview.setLayoutParams(ip);

        LinearLayout hcol = new LinearLayout(this);
        hcol.setOrientation(LinearLayout.VERTICAL);
        TextView hNote = new TextView(this);
        hNote.setText("Live Icon + Badge Preview");
        hNote.setTextColor(Color.parseColor("#F8FAFC"));
        hNote.setTextSize(15);
        hNote.setTypeface(Typeface.DEFAULT_BOLD);

        cfgPkgText = new TextView(this);
        cfgPkgText.setTextColor(Color.parseColor("#38BDF8"));
        cfgPkgText.setTextSize(12);

        hcol.addView(hNote);
        hcol.addView(cfgPkgText);
        hero.addView(cfgIconPreview);
        hero.addView(hcol);
        body.addView(hero);

        // Form Fields
        cfgNameEt = makeDarkInput("App Name Prefix (e.g. FB Lite)");
        cfgStartEt = makeDarkInput("1");
        cfgStartEt.setInputType(InputType.TYPE_CLASS_NUMBER);
        cfgCountEt = makeDarkInput("2");
        cfgCountEt.setInputType(InputType.TYPE_CLASS_NUMBER);

        cfgStartEt.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
            public void onTextChanged(CharSequence s, int a, int b, int c) { updateIconPreview(); }
            public void afterTextChanged(Editable s) {}
        });

        body.addView(fieldLabel("Clone Name"));
        body.addView(cfgNameEt);

        LinearLayout numRow = new LinearLayout(this);
        numRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout c1 = new LinearLayout(this);
        c1.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams c1p = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        c1p.setMargins(0, 0, dp(8), 0);
        c1.setLayoutParams(c1p);
        c1.addView(fieldLabel("Clone Number (Start)"));
        c1.addView(cfgStartEt);

        LinearLayout c2 = new LinearLayout(this);
        c2.setOrientation(LinearLayout.VERTICAL);
        c2.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        c2.addView(fieldLabel("How Many Clones (1–10)"));
        c2.addView(cfgCountEt);

        numRow.addView(c1);
        numRow.addView(c2);
        body.addView(numRow);

        body.addView(fieldLabel("Badge Color"));
        cfgColorRow = new LinearLayout(this);
        cfgColorRow.setOrientation(LinearLayout.HORIZONTAL);
        cfgColorRow.setPadding(0, dp(6), 0, dp(16));
        for (String hex : COLORS) {
            View dot = new View(this);
            LinearLayout.LayoutParams dpP = new LinearLayout.LayoutParams(dp(34), dp(34));
            dpP.setMargins(0, 0, dp(8), 0);
            dot.setLayoutParams(dpP);
            GradientDrawable gd = new GradientDrawable();
            gd.setShape(GradientDrawable.OVAL);
            gd.setColor(Color.parseColor(hex));
            gd.setStroke(dp(2), Color.WHITE);
            dot.setBackground(gd);
            dot.setOnClickListener(v -> {
                cfgSelectedColor = hex;
                updateIconPreview();
            });
            cfgColorRow.addView(dot);
        }
        body.addView(cfgColorRow);

        // Big Apple Blue Clone Action Button
        Button cloneNow = makePill("Clone & Install Native APK", "#0A84FF", "#FFFFFF");
        cloneNow.setTextSize(15);
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        bp.setMargins(0, dp(12), 0, 0);
        cloneNow.setLayoutParams(bp);
        cloneNow.setOnClickListener(v -> runNativeCloneAndInstall());
        body.addView(cloneNow);

        sv.addView(body);
        configOverlay.addView(sv);
    }

    private void openConfigurator(AppEntry app) {
        cfgCurrentApp = app;
        cfgNameEt.setText(app.label);
        cfgStartEt.setText("1");
        cfgCountEt.setText("2");
        cfgPkgText.setText(app.pkg + " → " + app.pkg + ".c1");
        updateIconPreview();
        configOverlay.setVisibility(View.VISIBLE);
    }

    private void updateIconPreview() {
        if (cfgCurrentApp == null) return;
        String num = cfgStartEt.getText().toString().trim();
        if (num.isEmpty()) num = "1";
        cfgPkgText.setText(cfgCurrentApp.pkg + " → " + cfgCurrentApp.pkg + ".c" + num);
        cfgIconPreview.setImageBitmap(renderBadgedDrawable(cfgCurrentApp.icon, num, cfgSelectedColor));
    }

    private Bitmap renderBadgedDrawable(Drawable d, String badge, String hex) {
        int size = 192;
        Bitmap bm = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bm);
        if (d != null) {
            d.setBounds(6, 6, size - 6, size - 6);
            d.draw(c);
        }
        int col = Color.parseColor("#1976D2");
        try { col = Color.parseColor(hex); } catch (Exception ignored) {}
        Paint ring = new Paint(Paint.ANTI_ALIAS_FLAG);
        ring.setColor(Color.parseColor("#0B111D"));
        c.drawCircle(148, 148, 38, ring);
        Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        fill.setColor(col);
        c.drawCircle(148, 148, 33, fill);
        Paint tp = new Paint(Paint.ANTI_ALIAS_FLAG);
        tp.setColor(Color.WHITE);
        tp.setTypeface(Typeface.DEFAULT_BOLD);
        tp.setTextSize(34);
        tp.setTextAlign(Paint.Align.CENTER);
        c.drawText(badge.length() > 2 ? badge.substring(0, 2) : badge, 148, 160, tp);
        return bm;
    }

    private void runNativeCloneAndInstall() {
        if (cfgCurrentApp == null) return;
        String namePrefix = cfgNameEt.getText().toString().trim();
        if (namePrefix.isEmpty()) namePrefix = cfgCurrentApp.label;
        int startNum = 1, count = 1;
        try { startNum = Integer.parseInt(cfgStartEt.getText().toString().trim()); } catch (Exception ignored) {}
        try { count = Integer.parseInt(cfgCountEt.getText().toString().trim()); } catch (Exception ignored) {}
        if (count < 1) count = 1;
        if (count > 10) count = 10;

        final String fName = namePrefix;
        final int fStart = startNum;
        final int fCount = count;
        final String fPkg = cfgCurrentApp.pkg;
        final String fColor = cfgSelectedColor;

        ProgressDialog pd = new ProgressDialog(this);
        pd.setTitle("Cloning " + fName);
        pd.setMessage("Extracting APK, rewriting package ID, badging real icon & installing " + fCount + " native APK(s)...");
        pd.setCancelable(false);
        pd.show();

        new Thread(() -> {
            try {
                JSONObject req = new JSONObject();
                req.put("packageName", fPkg);
                req.put("namePrefix", fName);
                req.put("startNum", fStart);
                req.put("count", fCount);
                req.put("badgeColor", fColor);

                String resStr = httpRequest("POST", getHubUrl() + "/api/native-cloner/clone", req.toString(), 240000);
                JSONObject res = new JSONObject(resStr);
                if (!res.optBoolean("ok", false)) throw new Exception(res.optString("error", "Clone failed"));

                JSONArray built = res.optJSONArray("built");
                JSONArray fileNames = new JSONArray();
                if (built != null) {
                    for (int i = 0; i < built.length(); i++) {
                        fileNames.put(built.getJSONObject(i).getString("fileName"));
                    }
                }

                ui.post(() -> pd.setMessage("Installing " + fileNames.length() + " native APK(s) onto your phone..."));

                JSONObject instReq = new JSONObject();
                instReq.put("fileNames", fileNames);
                String instStr = httpRequest("POST", getHubUrl() + "/api/fb-clones/install", instReq.toString(), 180000);
                JSONObject instRes = new JSONObject(instStr);

                ui.post(() -> {
                    pd.dismiss();
                    configOverlay.setVisibility(View.GONE);
                    scanApps();
                    activeTab = 1;
                    renderCurrentTab();
                    fetchHubStatusAndApks();
                    Toast.makeText(this, instRes.optString("message", "Cloned & installed!"), Toast.LENGTH_LONG).show();
                });
            } catch (Exception e) {
                ui.post(() -> {
                    pd.dismiss();
                    new AlertDialog.Builder(this)
                        .setTitle("Clone Error")
                        .setMessage(e.getMessage() + "\\n\\nCheck karein ki PC par Mobile Control Hub running hai (status pill green hona chahiye).")
                        .setPositiveButton("OK", null)
                        .show();
                });
            }
        }).start();
    }

    private void installBuiltApk(String fileName) {
        ProgressDialog pd = new ProgressDialog(this);
        pd.setMessage("Installing " + fileName + "...");
        pd.setCancelable(false);
        pd.show();
        new Thread(() -> {
            try {
                JSONObject req = new JSONObject();
                JSONArray arr = new JSONArray();
                arr.put(fileName);
                req.put("fileNames", arr);
                String out = httpRequest("POST", getHubUrl() + "/api/fb-clones/install", req.toString(), 120000);
                JSONObject res = new JSONObject(out);
                ui.post(() -> {
                    pd.dismiss();
                    scanApps();
                    activeTab = 1;
                    renderCurrentTab();
                    Toast.makeText(this, res.optString("message", "Installed!"), Toast.LENGTH_LONG).show();
                });
            } catch (Exception e) {
                ui.post(() -> {
                    pd.dismiss();
                    Toast.makeText(this, "Install failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    private String httpRequest(String method, String urlStr, String body, int timeoutMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(6000);
        conn.setReadTimeout(timeoutMs);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        if (body != null) {
            conn.setDoOutput(true);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.getBytes("UTF-8"));
            }
        }
        int code = conn.getResponseCode();
        BufferedReader br = new BufferedReader(new InputStreamReader(
                code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream(), "UTF-8"));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = br.readLine()) != null) sb.append(line);
        br.close();
        if (code < 200 || code >= 300) throw new Exception(sb.toString());
        return sb.toString();
    }

    private Button makeTabButton(String label) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(12);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setLayoutParams(new LinearLayout.LayoutParams(0, dp(34), 1f));
        return b;
    }

    private void styleTabBtn(Button b, boolean active, String label) {
        b.setText(label);
        if (active) {
            b.setBackground(roundBox("#27272A", "#3F3F46", 9));
            b.setTextColor(Color.parseColor("#FFFFFF"));
        } else {
            b.setBackgroundColor(Color.TRANSPARENT);
            b.setTextColor(Color.parseColor("#71717A"));
        }
    }

    private TextView fieldLabel(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.parseColor("#94A3B8"));
        tv.setTextSize(12);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(0, dp(12), 0, dp(5));
        return tv;
    }

    private EditText makeDarkInput(String hint) {
        EditText et = new EditText(this);
        et.setHint(hint);
        et.setHintTextColor(Color.parseColor("#64748B"));
        et.setTextColor(Color.parseColor("#F8FAFC"));
        et.setTextSize(14);
        et.setSingleLine(true);
        et.setBackground(roundBox("#111827", "#334155", 10));
        et.setPadding(dp(12), dp(10), dp(12), dp(10));
        return et;
    }

    private TextView emptyCard(String msg) {
        TextView tv = new TextView(this);
        tv.setText(msg);
        tv.setTextColor(Color.parseColor("#94A3B8"));
        tv.setTextSize(14);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(20), dp(36), dp(20), dp(36));
        tv.setBackground(roundBox("#111827", "#1E293B", 12));
        return tv;
    }

    private Button makePill(String text, String bgHex, String fgHex) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextColor(Color.parseColor(fgHex));
        b.setTextSize(13);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        GradientDrawable gd = new GradientDrawable();
        gd.setCornerRadius(dp(9));
        gd.setColor(Color.parseColor(bgHex));
        b.setBackground(gd);
        b.setPadding(dp(12), dp(6), dp(12), dp(6));
        return b;
    }

    private GradientDrawable roundBox(String bgHex, String strokeHex, int radiusDp) {
        GradientDrawable gd = new GradientDrawable();
        gd.setCornerRadius(dp(radiusDp));
        gd.setColor(Color.parseColor(bgHex));
        gd.setStroke(dp(1), Color.parseColor(strokeHex));
        return gd;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
`;
}

async function buildClonerApk() {
  const jdk = findJdk();
  const android = findAndroidSdk();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mch-appcloner-v3-'));
  const env = { ...process.env, JAVA_HOME: jdk, PATH: `${path.join(jdk, 'bin')};${process.env.PATH || ''}` };
  const finalApk = path.join(BUILT_APKS_DIR, 'MCH_App_Cloner.apk');

  try {
    const resDir = path.join(workDir, 'res');
    const mipmapDir = path.join(resDir, 'mipmap-xxxhdpi');
    const srcDir = path.join(workDir, 'src', ...PKG.split('.'));
    const genDir = path.join(workDir, 'gen');
    const objDir = path.join(workDir, 'obj');
    const dexDir = path.join(workDir, 'dex');
    fs.mkdirSync(mipmapDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(genDir, { recursive: true });
    fs.mkdirSync(objDir, { recursive: true });
    fs.mkdirSync(dexDir, { recursive: true });

    await generateAppIcon(path.join(mipmapDir, 'ic_launcher.png'));

    const manifestPath = path.join(workDir, 'AndroidManifest.xml');
    fs.writeFileSync(manifestPath, generateManifest(), 'utf8');
    const mainJava = path.join(srcDir, 'MainActivity.java');
    fs.writeFileSync(mainJava, generateMainActivityJava(), 'utf8');

    const compiledResZip = path.join(workDir, 'res.zip');
    const baseApk = path.join(workDir, 'base.apk');
    const alignedApk = path.join(workDir, 'aligned.apk');

    await execAsync(android.aapt2, ['compile', '--dir', resDir, '-o', compiledResZip], { env });
    await execAsync(android.aapt2, [
      'link', '-o', baseApk, '-I', android.androidJar,
      '--manifest', manifestPath, '--java', genDir,
      '--min-sdk-version', '28', '--target-sdk-version', '34',
      compiledResZip,
    ], { env });

    const javaFiles = [mainJava];
    const rJava = path.join(genDir, ...PKG.split('.'), 'R.java');
    if (fs.existsSync(rJava)) javaFiles.push(rJava);

    await execAsync(path.join(jdk, 'bin', 'javac.exe'), [
      '-encoding', 'UTF-8',
      '-source', '1.8', '-target', '1.8',
      '-cp', android.androidJar,
      '-d', objDir,
      ...javaFiles,
    ], { env });

    const classFiles = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir)) {
        const p = path.join(dir, e);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.class')) classFiles.push(p);
      }
    })(objDir);

    await execAsync('cmd.exe', ['/c', android.d8, '--min-api', '28', '--lib', android.androidJar, '--output', dexDir, ...classFiles], { env });
    await execAsync(path.join(jdk, 'bin', 'jar.exe'), ['uf', baseApk, '-C', dexDir, 'classes.dex'], { env });
    await execAsync(android.zipalign, ['-f', '-p', '4', baseApk, alignedApk], { env });
    await execAsync('cmd.exe', [
      '/c', android.apksigner, 'sign',
      '--ks', KEYSTORE_PATH,
      '--ks-key-alias', 'mch_fbclone',
      '--ks-pass', 'pass:mchclone123',
      '--key-pass', 'pass:mchclone123',
      '--out', finalApk,
      alignedApk,
    ], { env });

    const st = fs.statSync(finalApk);
    console.log('BUILT:', JSON.stringify({ file: finalApk, sizeBytes: st.size, package: PKG, version: '3.0' }));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

buildClonerApk().catch((err) => {
  console.error('BUILD FAILED:', err.message);
  process.exit(1);
});
