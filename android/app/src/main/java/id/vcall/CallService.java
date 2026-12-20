package id.vcall;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

/**
 * Menjaga VCall tetap hidup saat tidak di layar depan.
 *
 * Di browser, panggilan masuk datang lewat Web Push. Di dalam aplikasi ini tidak ada Web Push:
 * WebView tidak bisa berlangganan push. Gantinya sambungan WebSocket-nya yang dijaga tetap terbuka,
 * dan Android hanya mengizinkan itu untuk aplikasi yang punya layanan latar dengan notifikasi.
 *
 * Notifikasinya sengaja dibuat sesederhana mungkin: satu baris, bisa disembunyikan pengguna lewat
 * pengaturan notifikasi Android, dan hilang sendiri begitu aplikasi ditutup.
 */
public class CallService extends Service {
    private static final String CHANNEL = "sambungan";
    private static final int ID = 1;

    public static void start(Context context) {
        Intent intent = new Intent(context, CallService.class);
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
        else context.startService(intent);
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, CallService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(ID, notification());
        // Dijalankan lagi kalau Android sempat menghentikannya untuk membebaskan memori.
        return START_STICKY;
    }

    private Notification notification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && manager != null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Sambungan", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Agar panggilan masuk tetap berdering saat VCall tidak di layar.");
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        return builder
                .setSmallIcon(android.R.drawable.stat_sys_phone_call)
                .setContentTitle("VCall siap menerima panggilan")
                .setContentText("Ketuk untuk membuka.")
                .setContentIntent(tap)
                .setOngoing(true)
                .build();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
