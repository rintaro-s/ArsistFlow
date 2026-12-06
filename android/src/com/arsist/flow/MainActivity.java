// ArsistFlow - 画面: サーバーのアプリの一覧と、入れる・更新する・開く
package com.arsist.flow;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public final class MainActivity extends Activity implements InstallReceiver.Listener {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private LinearLayout list;
    private TextView banner;
    private LinearLayout settings;
    private final Map<String, Row> rows = new HashMap<>();
    private String pendingUpdate; // arsistflow://update?package=… で来たもの
    private boolean loading;

    private static final class Row {
        Flow.AppEntry entry;
        TextView status;
        LinearLayout buttons;
        boolean busy;
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        buildUi();
        UpdateJob.schedule(this);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
        handle(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handle(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        InstallReceiver.foreground = true;
        InstallReceiver.listener = this;
        updateBanner();
        refresh();
    }

    @Override
    protected void onPause() {
        super.onPause();
        InstallReceiver.foreground = false;
        InstallReceiver.listener = null;
    }

    /** アプリ (拡張機能 arsist-flow) から開かれたとき。 */
    private void handle(Intent intent) {
        Uri data = intent == null ? null : intent.getData();
        if (data == null || !"arsistflow".equals(data.getScheme())) return;
        String pkg = data.getQueryParameter("package");
        if (pkg == null || pkg.isEmpty()) return;
        if ("launch".equals(data.getHost())) {
            // 起動し直し: 呼んだアプリが自分を終えるのを待ってから開く
            long delay = 600;
            try { delay = Long.parseLong(data.getQueryParameter("delay")); } catch (Exception ignored) {}
            toast(getString(R.string.launching, pkg));
            ui.postDelayed(() -> {
                Intent launch = Flow.launchIntent(this, pkg);
                if (launch != null) {
                    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
                    startActivity(launch);
                    finish();
                }
            }, Math.max(100, Math.min(delay, 10000)));
        } else if ("update".equals(data.getHost())) {
            pendingUpdate = pkg;
        }
    }

    // ---- 画面 ----

    private int dp(float v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private GradientDrawable card(int color) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(dp(10));
        return g;
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(0x16, 0x18, 0x1d));
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(16), dp(16), dp(16));
        scroll.addView(root);

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTextSize(24);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.WHITE);
        header.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button refresh = new Button(this);
        refresh.setText(R.string.refresh);
        refresh.setOnClickListener(v -> refresh());
        header.addView(refresh);
        Button gear = new Button(this);
        gear.setText(R.string.settings);
        gear.setOnClickListener(v -> settings.setVisibility(settings.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE));
        header.addView(gear);
        root.addView(header);

        banner = new TextView(this);
        banner.setPadding(dp(12), dp(10), dp(12), dp(10));
        banner.setTextColor(Color.WHITE);
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.topMargin = dp(12);
        root.addView(banner, blp);
        banner.setOnClickListener(v -> {
            if (Build.VERSION.SDK_INT >= 26 && !Flow.canInstall(this)) {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            }
        });

        settings = new LinearLayout(this);
        settings.setOrientation(LinearLayout.VERTICAL);
        settings.setPadding(dp(12), dp(8), dp(12), dp(12));
        settings.setBackground(card(Color.rgb(0x1f, 0x23, 0x2a)));
        final EditText server = field(settings, R.string.server, Flow.server(this), InputType.TYPE_TEXT_VARIATION_URI);
        final EditText channel = field(settings, R.string.channel, Flow.channel(this), InputType.TYPE_CLASS_TEXT);
        final EditText token = field(settings, R.string.token, Flow.token(this), InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        final CheckBox auto = new CheckBox(this);
        auto.setText(R.string.auto_update);
        auto.setTextColor(Color.LTGRAY);
        auto.setChecked(Flow.autoUpdate(this));
        settings.addView(auto);
        Button save = new Button(this);
        save.setText(R.string.save);
        save.setOnClickListener(v -> {
            Flow.prefs(this).edit()
                    .putString("server", server.getText().toString().trim())
                    .putString("channel", channel.getText().toString().trim())
                    .putString("token", token.getText().toString().trim())
                    .putBoolean("autoUpdate", auto.isChecked())
                    .apply();
            settings.setVisibility(View.GONE);
            refresh();
        });
        settings.addView(save);
        settings.setVisibility(View.GONE);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        slp.topMargin = dp(12);
        root.addView(settings, slp);

        list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        root.addView(list);
        setContentView(scroll);
    }

    private EditText field(LinearLayout parent, int label, String value, int type) {
        TextView l = new TextView(this);
        l.setText(label);
        l.setTextColor(Color.GRAY);
        l.setPadding(0, dp(8), 0, 0);
        parent.addView(l);
        EditText e = new EditText(this);
        e.setSingleLine(true);
        e.setInputType(type);
        e.setText(value);
        e.setTextColor(Color.WHITE);
        parent.addView(e);
        return e;
    }

    private void updateBanner() {
        boolean ok = Flow.canInstall(this);
        banner.setText(ok ? getString(R.string.perm_ok) : getString(R.string.perm_title) + "\n" + getString(R.string.perm_body));
        banner.setBackground(card(ok ? Color.rgb(0x1f, 0x3a, 0x2a) : Color.rgb(0x6b, 0x3a, 0x10)));
    }

    private void message(String text) {
        list.removeAllViews();
        rows.clear();
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(Color.LTGRAY);
        t.setPadding(0, dp(16), 0, 0);
        list.addView(t);
    }

    // ---- 一覧 ----

    private void refresh() {
        if (loading) return;
        loading = true;
        if (rows.isEmpty()) message(getString(R.string.loading));
        new Thread(() -> {
            try {
                List<Flow.AppEntry> apps = Flow.fetchApps(this);
                Map<String, String> shas = new HashMap<>();
                for (Flow.AppEntry e : apps) {
                    String s = Flow.installedSha(this, e.id);
                    if (s != null) shas.put(e.id, s);
                }
                ui.post(() -> {
                    loading = false;
                    show(apps, shas);
                });
            } catch (Exception ex) {
                ui.post(() -> {
                    loading = false;
                    message(getString(R.string.cannot_reach, Flow.server(this) + "\n" + ex.getMessage()));
                });
            }
        }, "arsist-flow-refresh").start();
    }

    private void show(List<Flow.AppEntry> apps, Map<String, String> shas) {
        // 作業中の行は作り直さない (進み具合が消えないように)
        Map<String, Row> busy = new HashMap<>();
        for (Map.Entry<String, Row> r : rows.entrySet()) if (r.getValue().busy) busy.put(r.getKey(), r.getValue());
        list.removeAllViews();
        rows.clear();
        if (apps.isEmpty()) {
            message(getString(R.string.no_apps));
            return;
        }
        for (Flow.AppEntry e : apps) {
            Row keep = busy.get(e.id);
            View v = keep != null ? (View) keep.status.getParent() : rowView(e, shas.get(e.id));
            if (keep != null) rows.put(e.id, keep);
            if (v.getParent() != null) ((ViewGroup) v.getParent()).removeView(v);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.topMargin = dp(12);
            list.addView(v, lp);
        }
        if (pendingUpdate != null) {
            Row r = rows.get(pendingUpdate);
            pendingUpdate = null;
            if (r != null && !r.busy) start(r);
        }
    }

    private View rowView(Flow.AppEntry e, String installedSha) {
        Row row = new Row();
        row.entry = e;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(14), dp(12), dp(14), dp(12));
        box.setBackground(card(Color.rgb(0x1f, 0x23, 0x2a)));

        TextView name = new TextView(this);
        name.setText(e.id.equals(getPackageName()) ? getString(R.string.self_name) : e.name);
        name.setTextSize(18);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setTextColor(Color.WHITE);
        box.addView(name);
        TextView sub = new TextView(this);
        String line = e.id + "  " + e.version + "  " + (e.uploadedAt.length() >= 16 ? e.uploadedAt.substring(0, 16).replace('T', ' ') : "");
        if (!e.contentId.isEmpty()) line += "\n" + getString(R.string.content_line, e.contentId);
        if (!e.note.isEmpty()) line += "\n" + e.note;
        sub.setText(line);
        sub.setTextColor(Color.GRAY);
        box.addView(sub);

        row.status = new TextView(this);
        row.status.setPadding(0, dp(6), 0, dp(6));
        box.addView(row.status);
        row.buttons = new LinearLayout(this);
        box.addView(row.buttons);
        rows.put(e.id, row);
        fillRow(row, installedSha);
        return box;
    }

    private void fillRow(Row row, String installedSha) {
        Flow.AppEntry e = row.entry;
        row.buttons.removeAllViews();
        PackageInfo info = Flow.installed(this, e.id);
        boolean self = e.id.equals(getPackageName());
        if (info == null) {
            row.status.setText(R.string.not_installed);
            row.status.setTextColor(Color.LTGRAY);
            button(row, R.string.install, () -> start(row));
            return;
        }
        boolean same = e.sha.equals(installedSha);
        if (same) {
            row.status.setText(getString(R.string.up_to_date) + " (" + info.versionName + ")");
            row.status.setTextColor(Color.rgb(0x9a, 0xe6, 0xb4));
        } else {
            row.status.setText(getString(R.string.update_available, e.version.isEmpty() ? e.sha.substring(0, 12) : e.version)
                    + "  ← " + info.versionName);
            row.status.setTextColor(Color.rgb(0xf6, 0xad, 0x55));
            button(row, R.string.update, () -> start(row));
        }
        if (!self && Flow.launchIntent(this, e.id) != null) {
            button(row, R.string.open, () -> {
                Intent launch = Flow.launchIntent(this, e.id);
                if (launch != null) startActivity(launch);
            });
        }
        if (same) button(row, R.string.reinstall, () -> start(row));
        if (!self) {
            button(row, R.string.uninstall, () -> startActivity(new Intent(Intent.ACTION_DELETE, Uri.parse("package:" + e.id))));
        }
    }

    private void button(Row row, int label, Runnable action) {
        Button b = new Button(this);
        b.setText(label);
        b.setOnClickListener(v -> action.run());
        row.buttons.addView(b);
    }

    /** ダウンロードしてインストール。 */
    private void start(Row row) {
        if (row.busy) return;
        if (!Flow.canInstall(this)) {
            updateBanner();
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            return;
        }
        row.busy = true;
        row.buttons.removeAllViews();
        row.status.setTextColor(Color.LTGRAY);
        row.status.setText(getString(R.string.downloading, 0));
        final Flow.AppEntry e = row.entry;
        new Thread(() -> {
            try {
                File apk = Flow.download(this, e, pct -> ui.post(() -> row.status.setText(getString(R.string.downloading, pct))));
                ui.post(() -> row.status.setText(R.string.installing));
                Flow.install(this, e.id, apk, false);
                // 結果は InstallReceiver から onInstallResult に来る
            } catch (Exception ex) {
                ui.post(() -> {
                    row.busy = false;
                    row.status.setTextColor(Color.rgb(0xfc, 0x81, 0x81));
                    row.status.setText(getString(R.string.failed, ex.getMessage()));
                    button(row, R.string.install, () -> start(row));
                });
            }
        }, "arsist-flow-install").start();
    }

    @Override
    public void onInstallResult(String pkg, boolean ok, String message) {
        ui.post(() -> {
            Row row = rows.get(pkg);
            if (row != null) {
                row.busy = false;
                if (ok) {
                    new Thread(() -> {
                        String sha = Flow.installedSha(this, pkg);
                        ui.post(() -> fillRow(row, sha));
                    }).start();
                } else {
                    row.status.setTextColor(Color.rgb(0xfc, 0x81, 0x81));
                    row.status.setText(message);
                    row.buttons.removeAllViews();
                    button(row, R.string.install, () -> start(row));
                }
            }
            toast(message);
        });
    }

    private void toast(String s) {
        Toast.makeText(this, s, Toast.LENGTH_LONG).show();
    }
}
