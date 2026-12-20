package id.vcall;

import android.app.Application;
import android.content.Context;
import android.content.SharedPreferences;

/** Satu tempat untuk alamat server VCall yang dipakai perangkat ini. */
public class App extends Application {
    public static final String PREFS = "vcall";
    private static final String SERVER = "server";

    public static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Alamat server yang tersimpan, atau null kalau belum pernah diisi. */
    public static String server(Context context) {
        String saved = prefs(context).getString(SERVER, null);
        return saved == null || saved.isEmpty() ? null : saved;
    }

    public static void setServer(Context context, String url) {
        prefs(context).edit().putString(SERVER, url).apply();
    }

    /**
     * Alamat yang diketik pengguna, dirapikan jadi "https://host" tanpa garis miring di belakang,
     * atau null kalau bukan alamat yang masuk akal. http:// hanya diterima untuk alamat di jaringan
     * sendiri, karena kamera dan mikrofon tidak jalan di halaman yang tidak terenkripsi.
     */
    public static String cleanUrl(String typed) {
        String text = typed == null ? "" : typed.trim();
        if (text.isEmpty()) return null;
        if (!text.contains("://")) text = "https://" + text;
        android.net.Uri uri = android.net.Uri.parse(text);
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (host == null || host.isEmpty() || !host.contains(".") && !"localhost".equals(host)) return null;
        if (scheme == null) return null;
        boolean local = host.equals("localhost") || host.startsWith("192.168.") || host.startsWith("10.")
                || host.equals("127.0.0.1");
        if (scheme.equals("http") && !local) return null;
        if (!scheme.equals("http") && !scheme.equals("https")) return null;
        String port = uri.getPort() == -1 ? "" : ":" + uri.getPort();
        return scheme + "://" + host + port;
    }
}
