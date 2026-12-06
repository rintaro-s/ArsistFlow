// ArsistFlow - サーバーとのやりとり・ダウンロード・インストール (画面を持たない部分)
package com.arsist.flow;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;

final class Flow {
    static final String DEFAULT_SERVER = "https://mirai.xn--nbks.com/arssit"; // mirai.りん.com/arssit
    static final String NOTIFY_CHANNEL = "updates";

    private Flow() {}

    // ---- 設定 ----

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("flow", Context.MODE_PRIVATE);
    }

    static String server(Context c) {
        String s = prefs(c).getString("server", DEFAULT_SERVER).trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s.isEmpty() ? DEFAULT_SERVER : s;
    }

    static String channel(Context c) {
        String s = prefs(c).getString("channel", "main").trim();
        return s.isEmpty() ? "main" : s;
    }

    static String token(Context c) {
        return prefs(c).getString("token", "").trim();
    }

    static boolean autoUpdate(Context c) {
        return prefs(c).getBoolean("autoUpdate", true);
    }

    // ---- サーバー ----

    static final class AppEntry {
        String id, name, version, sha, url, uploadedAt, note, contentId;
        long size;
    }

    static HttpURLConnection open(Context c, String url) throws IOException {
        HttpURLConnection con = (HttpURLConnection) new URL(url).openConnection();
        con.setConnectTimeout(10000);
        con.setReadTimeout(30000);
        con.setRequestProperty("User-Agent", "ArsistFlow-Android/1.0");
        String t = token(c);
        if (!t.isEmpty()) con.setRequestProperty("Authorization", "Bearer " + t);
        return con;
    }

    static JSONObject getJson(Context c, String path) throws Exception {
        HttpURLConnection con = open(c, server(c) + path);
        try {
            int code = con.getResponseCode();
            InputStream in = code >= 400 ? con.getErrorStream() : con.getInputStream();
            String text = in == null ? "" : readAll(in);
            if (code >= 400) {
                String msg = "HTTP " + code;
                try { msg += " " + new JSONObject(text).optString("error"); } catch (Exception ignored) {}
                throw new IOException(msg);
            }
            return new JSONObject(text);
        } finally {
            con.disconnect();
        }
    }

    static List<AppEntry> fetchApps(Context c) throws Exception {
        JSONObject o = getJson(c, "/api/apps?channel=" + Uri.encode(channel(c)));
        JSONArray arr = o.getJSONArray("apps");
        List<AppEntry> list = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject a = arr.getJSONObject(i);
            JSONObject l = a.optJSONObject("latest");
            if (l == null) continue;
            AppEntry e = new AppEntry();
            e.id = a.getString("id");
            e.name = a.optString("name", e.id);
            e.version = l.optString("version", "");
            e.sha = l.getString("sha256");
            e.url = l.getString("url");
            e.size = l.optLong("size");
            e.uploadedAt = l.optString("uploadedAt", "");
            e.note = l.optString("note", "");
            JSONObject content = a.optJSONObject("content");
            e.contentId = content == null ? "" : content.optString("id", "");
            list.add(e);
        }
        return list;
    }

    // ---- 端末に入っているもの ----

    static PackageInfo installed(Context c, String pkg) {
        try {
            return c.getPackageManager().getPackageInfo(pkg, 0);
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        }
    }

    /** 入っている APK の sha256 (更新時刻が同じなら前に計算したもの)。入っていなければ null。 */
    static String installedSha(Context c, String pkg) {
        PackageInfo info = installed(c, pkg);
        if (info == null || info.applicationInfo == null) return null;
        String key = "sha:" + pkg;
        String stamp = info.lastUpdateTime + ":";
        String cached = prefs(c).getString(key, "");
        if (cached.startsWith(stamp)) return cached.substring(stamp.length());
        try {
            String sha = sha256(new File(info.applicationInfo.sourceDir));
            prefs(c).edit().putString(key, stamp + sha).apply();
            return sha;
        } catch (Exception e) {
            return "";
        }
    }

    static boolean canInstall(Context c) {
        return Build.VERSION.SDK_INT < 26 || c.getPackageManager().canRequestPackageInstalls();
    }

    static Intent launchIntent(Context c, String pkg) {
        return c.getPackageManager().getLaunchIntentForPackage(pkg);
    }

    // ---- ダウンロード ----

    interface Progress {
        void onProgress(int percent);
    }

    /** APK を取って sha256 を確かめる。同じものが手元にあれば取り直さない。 */
    static File download(Context c, AppEntry e, Progress progress) throws Exception {
        File dir = new File(c.getCacheDir(), "apk");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
        File out = new File(dir, e.sha + ".apk");
        if (out.isFile() && e.sha.equals(sha256(out))) return out;
        // 古い APK を消す (容量)
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) if (!f.getName().startsWith(e.sha)) f.delete();
        File part = new File(dir, e.sha + ".part");
        HttpURLConnection con = open(c, e.url);
        try {
            int code = con.getResponseCode();
            if (code != 200) throw new IOException("HTTP " + code);
            long total = con.getContentLengthLong() > 0 ? con.getContentLengthLong() : e.size;
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            try (InputStream in = con.getInputStream(); OutputStream os = new FileOutputStream(part)) {
                byte[] buf = new byte[1 << 16];
                long done = 0;
                int last = -1;
                int n;
                while ((n = in.read(buf)) > 0) {
                    os.write(buf, 0, n);
                    md.update(buf, 0, n);
                    done += n;
                    int pct = total > 0 ? (int) (done * 100 / total) : 0;
                    if (pct != last && progress != null) { last = pct; progress.onProgress(pct); }
                }
            }
            String got = hex(md.digest());
            if (!got.equals(e.sha)) {
                part.delete();
                throw new IOException("checksum mismatch (download damaged)");
            }
            if (!part.renameTo(out)) throw new IOException("cannot move the download");
            return out;
        } finally {
            con.disconnect();
        }
    }

    // ---- インストール ----

    /**
     * PackageInstaller で入れる。Android 12 以上で、前に ArsistFlow が入れたアプリの更新なら確認無しで入る。
     * それ以外は InstallReceiver が確認の画面を出す (前に出ていれば) か、通知する。
     */
    static void install(Context c, String pkg, File apk, boolean background) throws IOException {
        PackageInstaller installer = c.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(pkg);
        params.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        if (Build.VERSION.SDK_INT >= 34) params.setRequestUpdateOwnership(true);
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            try (InputStream in = new FileInputStream(apk); OutputStream out = session.openWrite("base.apk", 0, apk.length())) {
                byte[] buf = new byte[1 << 16];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                session.fsync(out);
            }
            Intent done = new Intent(c, InstallReceiver.class)
                    .putExtra("pkg", pkg)
                    .putExtra("background", background);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent pi = PendingIntent.getBroadcast(c, id, done, flags);
            session.commit(pi.getIntentSender());
        } catch (IOException | RuntimeException e) {
            installer.abandonSession(id);
            throw e;
        }
    }

    // ---- 通知 ----

    static void notify(Context c, int id, String text, PendingIntent tap) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(NOTIFY_CHANNEL) == null) {
            nm.createNotificationChannel(new NotificationChannel(NOTIFY_CHANNEL, c.getString(R.string.notif_channel), NotificationManager.IMPORTANCE_DEFAULT));
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, NOTIFY_CHANNEL) : new Notification.Builder(c);
        b.setSmallIcon(R.drawable.ic_flow).setContentTitle(c.getString(R.string.app_name)).setContentText(text).setAutoCancel(true);
        if (tap != null) b.setContentIntent(tap);
        try {
            nm.notify(id, b.build());
        } catch (SecurityException ignored) {
            // 通知の許可が無い
        }
    }

    static PendingIntent openMain(Context c, String pkg) {
        Intent i = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (pkg != null) i.setData(Uri.parse("arsistflow://update?package=" + Uri.encode(pkg)));
        return PendingIntent.getActivity(c, pkg == null ? 0 : pkg.hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    // ---- 道具 ----

    static String sha256(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        return hex(md.digest());
    }

    static String hex(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte x : b) sb.append(String.format("%02x", x & 0xff));
        return sb.toString();
    }

    static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
        return bo.toString("UTF-8");
    }
}
