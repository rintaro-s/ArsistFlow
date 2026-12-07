// ArsistFlow - 裏で更新を確かめる (30 分ごと、ネットにつながっているとき)
package com.arsist.flow;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.os.Build;

import java.io.File;
import java.util.List;

public final class UpdateJob extends JobService {
    private static final int JOB_ID = 4242;

    static void schedule(Context c) {
        JobScheduler js = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(c, UpdateJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(30 * 60 * 1000L)
                .setPersisted(true)
                .build();
        try {
            js.schedule(job);
        } catch (RuntimeException e) {
            // 権限 (ACCESS_NETWORK_STATE) が無い端末・古いマニフェストでも、アプリは落とさない (手動の確認はできる)
            android.util.Log.w("ArsistFlow", "update job not scheduled", e);
        }
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        final Context c = getApplicationContext();
        new Thread(() -> {
            try {
                run(c);
            } catch (Exception ignored) {
                // 次の回にまた
            }
            jobFinished(params, false);
        }, "arsist-flow-job").start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }

    /** 入っているアプリのうち、サーバーに新しいものがあるもの。自動更新なら入れる (確認が要るものは通知)。 */
    static void run(Context c) throws Exception {
        List<Flow.AppEntry> apps = Flow.fetchApps(c);
        int pending = 0;
        for (Flow.AppEntry e : apps) {
            if (Flow.installed(c, e.id) == null) continue;
            String sha = Flow.installedSha(c, e.id);
            if (sha == null || sha.equals(e.sha)) continue;
            // ArsistFlow 自身の自動更新はしない (入れている間に自分が止まるので、画面から)
            boolean silent = Flow.autoUpdate(c) && Build.VERSION.SDK_INT >= 31 && Flow.canInstall(c) && !e.id.equals(c.getPackageName());
            if (silent) {
                try {
                    File apk = Flow.download(c, e, null);
                    Flow.install(c, e.id, apk, true);
                    continue;
                } catch (Exception ignored) {
                    // 通知に回す
                }
            }
            pending++;
        }
        if (pending > 0) Flow.notify(c, 1, c.getString(R.string.notif_updates, pending), Flow.openMain(c, null));
    }
}
