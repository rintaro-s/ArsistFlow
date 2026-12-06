// ArsistFlow - インストールの結果を受け取る
package com.arsist.flow;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;

public final class InstallReceiver extends BroadcastReceiver {
    /** 画面が出ていれば、結果をそこに伝える。 */
    interface Listener {
        void onInstallResult(String pkg, boolean ok, String message);
    }

    static volatile Listener listener;
    static volatile boolean foreground;

    @Override
    public void onReceive(Context c, Intent intent) {
        String pkg = intent.getStringExtra("pkg");
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        switch (status) {
            case PackageInstaller.STATUS_PENDING_USER_ACTION: {
                Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm == null) break;
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                if (foreground) {
                    c.startActivity(confirm);
                } else {
                    // 裏 (自動更新) からは画面を出せない: 通知から確認してもらう
                    PendingIntent tap = PendingIntent.getActivity(c, pkg == null ? 0 : pkg.hashCode(), confirm,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                    Flow.notify(c, pkg == null ? 1 : pkg.hashCode(), c.getString(R.string.notif_updates, 1), tap);
                }
                return;
            }
            case PackageInstaller.STATUS_SUCCESS:
                if (!foreground && pkg != null) Flow.notify(c, pkg.hashCode(), c.getString(R.string.notif_updated, pkg), null);
                report(pkg, true, c.getString(R.string.installed));
                return;
            case PackageInstaller.STATUS_FAILURE_CONFLICT:
            case PackageInstaller.STATUS_FAILURE_INCOMPATIBLE:
                report(pkg, false, c.getString(R.string.signature_mismatch) + (msg == null ? "" : "\n(" + msg + ")"));
                return;
            default:
                report(pkg, false, c.getString(R.string.failed, msg == null ? ("status " + status) : msg));
        }
    }

    private static void report(String pkg, boolean ok, String message) {
        Listener l = listener;
        if (l != null) l.onInstallResult(pkg, ok, message);
    }
}
