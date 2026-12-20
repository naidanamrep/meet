package id.vcall;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;

/**
 * VCall di Android: satu WebView yang membuka server VCall milik pengguna sendiri.
 *
 * VCall dipasang sendiri-sendiri (lihat README), jadi tidak ada alamat bawaan: saat pertama dibuka
 * aplikasi menanyakan alamat servernya, lalu mengingatnya. Yang ditambahkan aplikasi ini di atas
 * halaman webnya hanya hal-hal yang tidak bisa dilakukan sebuah tab browser:
 *
 *   - memberi kamera dan mikrofon ke halaman, sesudah Android memberi izinnya ke aplikasi;
 *   - menahan layar tetap menyala selama panggilan;
 *   - menjaga sambungan tetap hidup di latar (CallService), karena Web Push tidak ada di WebView;
 *   - membuka login Google di browser perangkat, karena Google menolak login dari dalam WebView.
 *
 * Tidak ada AndroidX dan tidak ada Kotlin di sini, supaya APK-nya tetap kecil.
 */
public class MainActivity extends android.app.Activity {
    private static final int ASK_MEDIA = 1;
    private static final int ASK_NOTIFICATIONS = 2;
    private static final String[] MEDIA = {Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO};

    private FrameLayout root;
    private WebView web;
    private String server;
    private PermissionRequest pending;
    private boolean connected;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0f1115"));
        setContentView(root);
        server = App.server(this);
        if (server == null) askServer();
        else openServer(state);
    }

    // ---------------------------------------------------------------- alamat server

    /** Layar pertama: alamat server VCall. Juga dipanggil lagi dari pengaturan di halaman. */
    void askServer() {
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setGravity(Gravity.CENTER_VERTICAL);
        int pad = dp(24);
        form.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("Alamat server VCall");
        title.setTextColor(Color.parseColor("#e7e9ee"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        form.addView(title);

        TextView hint = new TextView(this);
        hint.setText("VCall dipasang sendiri. Isi alamat server yang Anda atau keluarga Anda pakai, "
                + "misalnya vcall.domainmu.com.");
        hint.setTextColor(Color.parseColor("#9aa3b2"));
        hint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        hint.setPadding(0, dp(8), 0, dp(20));
        form.addView(hint);

        EditText field = new EditText(this);
        field.setHint("vcall.domainmu.com");
        field.setSingleLine(true);
        field.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        field.setTextColor(Color.parseColor("#e7e9ee"));
        field.setHintTextColor(Color.parseColor("#6b7383"));
        if (server != null) field.setText(server);
        form.addView(field);

        Button go = new Button(this);
        go.setText("Buka");
        go.setAllCaps(false);
        LinearLayout.LayoutParams gp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        gp.topMargin = dp(20);
        go.setLayoutParams(gp);
        form.addView(go);

        go.setOnClickListener(v -> {
            String clean = App.cleanUrl(field.getText().toString());
            if (clean == null) {
                Toast.makeText(this, "Alamat itu belum benar. Contoh: vcall.domainmu.com", Toast.LENGTH_LONG).show();
                return;
            }
            App.setServer(this, clean);
            server = clean;
            if (web != null) {
                web.loadUrl(clean + "/");
                showWeb();
            } else {
                openServer(null);
            }
        });

        root.removeAllViews();
        root.addView(form, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (web != null) web.setVisibility(View.GONE);
    }

    /** Halaman tidak terbuka: satu layar dengan dua pilihan, bukan layar kosong. */
    void showProblem(String what) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#0f1115"));
        int pad = dp(24);
        box.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText(what);
        title.setTextColor(Color.parseColor("#e7e9ee"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        TextView hint = new TextView(this);
        hint.setText("Periksa koneksi internet, lalu coba lagi. Bila alamatnya salah, ganti di bawah.");
        hint.setTextColor(Color.parseColor("#9aa3b2"));
        hint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        hint.setGravity(Gravity.CENTER);
        hint.setPadding(0, dp(10), 0, dp(20));
        box.addView(hint);

        Button retry = new Button(this);
        retry.setText("Coba lagi");
        retry.setAllCaps(false);
        retry.setOnClickListener(v -> {
            showWeb();
            if (web != null) web.loadUrl(server + "/");
        });
        box.addView(retry);

        Button change = new Button(this);
        change.setText("Ganti alamat server");
        change.setAllCaps(false);
        change.setOnClickListener(v -> askServer());
        box.addView(change);

        if (web != null) web.setVisibility(View.GONE);
        root.addView(box, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void showWeb() {
        for (int i = root.getChildCount() - 1; i >= 0; i--) {
            View child = root.getChildAt(i);
            if (child != web) root.removeViewAt(i);
        }
        web.setVisibility(View.VISIBLE);
    }

    // ---------------------------------------------------------------- halaman VCall

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void openServer(Bundle state) {
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0f1115"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        // Video lawan bicara harus langsung jalan, tanpa ketukan dulu.
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " VCallAndroid");
        web.addJavascriptInterface(new NativeBridge(this), "VCallNative");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (sameServer(uri)) return false;
                openExternal(uri.toString());
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                // Hanya halaman utamanya; gambar atau skrip yang gagal tidak perlu menutupi layar.
                if (request.isForMainFrame()) showProblem("Tidak bisa membuka " + Uri.parse(server).getHost() + ".");
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, android.webkit.WebResourceResponse response) {
                if (request.isForMainFrame() && response.getStatusCode() >= 500) {
                    showProblem("Server menjawab " + response.getStatusCode() + ".");
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // Halaman minta kamera atau mikrofon. Diberikan hanya kalau Android sudah memberi
                // izinnya ke aplikasi ini; kalau belum, Android ditanya dulu.
                if (!sameServer(request.getOrigin())) {
                    request.deny();
                    return;
                }
                if (hasMedia()) {
                    request.grant(request.getResources());
                    return;
                }
                pending = request;
                requestPermissions(MEDIA, ASK_MEDIA);
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                pending = null;
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean dialog, boolean gesture, Message reply) {
                // window.open dari halaman, yang dipakai login Google. Alamatnya belum diketahui di
                // sini, jadi sebuah WebView sementara dipakai hanya untuk menangkapnya.
                WebView catcher = new WebView(view.getContext());
                catcher.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView inner, WebResourceRequest request) {
                        openExternal(request.getUrl().toString());
                        inner.destroy();
                        return true;
                    }
                });
                ((WebView.WebViewTransport) reply.obj).setWebView(catcher);
                reply.sendToTarget();
                return true;
            }
        });

        root.removeAllViews();
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        if (state != null) web.restoreState(state);
        else web.loadUrl(server + "/");
        askNotifications();
    }

    private boolean sameServer(Uri uri) {
        if (server == null || uri == null || uri.getHost() == null) return false;
        Uri mine = Uri.parse(server);
        return uri.getHost().equalsIgnoreCase(mine.getHost());
    }

    private boolean sameServer(String origin) {
        return sameServer(Uri.parse(origin));
    }

    // ---------------------------------------------------------------- yang dipanggil halaman

    void keepAwake(boolean on) {
        if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    void stayConnected(boolean on) {
        if (on == connected) return;
        connected = on;
        if (on) CallService.start(this);
        else CallService.stop(this);
    }

    void openExternal(String url) {
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme();
        if (!"https".equals(scheme) && !"http".equals(scheme)) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (Exception e) {
            Toast.makeText(this, "Tidak ada browser untuk membuka tautan ini.", Toast.LENGTH_LONG).show();
        }
    }

    // ---------------------------------------------------------------- izin

    private boolean hasMedia() {
        for (String name : MEDIA) {
            if (checkSelfPermission(name) != PackageManager.PERMISSION_GRANTED) return false;
        }
        return true;
    }

    /** Notifikasi dipakai layanan latar; tanpa izinnya sambungan tetap jalan, hanya tidak terlihat. */
    private void askNotifications() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, ASK_NOTIFICATIONS);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        if (code != ASK_MEDIA || pending == null) return;
        PermissionRequest request = pending;
        pending = null;
        if (!hasMedia()) {
            request.deny();
            Toast.makeText(this, "VCall butuh izin kamera dan mikrofon untuk menelepon.", Toast.LENGTH_LONG).show();
            return;
        }
        // Hanya yang benar-benar diminta halaman yang diberikan.
        List<String> give = new ArrayList<>();
        for (String want : request.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(want) || PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(want)) {
                give.add(want);
            }
        }
        if (give.isEmpty()) request.deny();
        else request.grant(give.toArray(new String[0]));
    }

    // ---------------------------------------------------------------- daur hidup

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (web != null) web.saveState(out);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) {
            web.onResume();
            web.resumeTimers();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        // Saat terhubung, JavaScript sengaja dibiarkan jalan: itu yang menjaga panggilan masuk
        // tetap sampai. Layanan latar yang membuat Android membiarkannya.
        if (web != null && !connected) {
            web.onPause();
            web.pauseTimers();
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.getVisibility() == View.VISIBLE && web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        stayConnected(false);
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
