# Dipanggil dari JavaScript lewat addJavascriptInterface, jadi namanya tidak boleh diubah.
-keepclassmembers class id.vcall.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
