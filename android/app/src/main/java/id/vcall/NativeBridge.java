package id.vcall;

import android.webkit.JavascriptInterface;

/**
 * Yang bisa dipanggil halaman VCall dari dalam aplikasi ini, lewat window.VCallNative.
 * Di browser biasa objek ini tidak ada, jadi app.js memeriksanya dulu sebelum memakai.
 */
public class NativeBridge {
    private final MainActivity activity;

    NativeBridge(MainActivity activity) {
        this.activity = activity;
    }

    /** Versi aplikasinya; dipakai halaman untuk tahu ia berjalan di dalam aplikasi Android. */
    @JavascriptInterface
    public String version() {
        try {
            return activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "";
        }
    }

    /** Layar tidak boleh mati selama panggilan berlangsung. */
    @JavascriptInterface
    public void keepAwake(boolean on) {
        activity.runOnUiThread(() -> activity.keepAwake(on));
    }

    /**
     * Sedang terhubung ke server, jadi sambungannya harus dijaga walau aplikasi tidak di layar.
     * Di browser tugas ini dipegang Web Push, yang tidak ada di dalam WebView.
     */
    @JavascriptInterface
    public void stayConnected(boolean on) {
        activity.runOnUiThread(() -> activity.stayConnected(on));
    }

    /** Buka di browser perangkat, bukan di dalam aplikasi: login Google menolak WebView. */
    @JavascriptInterface
    public void openExternal(String url) {
        activity.runOnUiThread(() -> activity.openExternal(url));
    }

    /** Layar "Alamat server VCall" lagi, dari menu pengaturan di halaman. */
    @JavascriptInterface
    public void changeServer() {
        activity.runOnUiThread(activity::askServer);
    }
}
