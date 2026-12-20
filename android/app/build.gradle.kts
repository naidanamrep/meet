import java.io.File
import java.util.Properties

plugins {
    id("com.android.application")
}

// Versinya datang dari package.json, satu tempat untuk web dan aplikasi. Polanya a.b.c dengan a
// sebagai tahun (callout docs/versioning.md): 2026 adalah 0. versionCode hanya pernah naik, karena
// Android menolak memasang APK dengan nomor lebih kecil daripada yang terpasang.
val appVersion: String = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"")
    .find(rootProject.file("../package.json").readText())?.groupValues?.get(1) ?: "0.0.0"
val appVersionCode: Int = appVersion.split(".").let { (a, b, c) ->
    (a.toInt() + 1) * 10000 + b.toInt() * 100 + c.toInt()
}

// Tanda tangan rilis: android/signing.properties (tidak pernah di-commit), atau di CI lewat
// VCALL_SIGNING_STORE_FILE dan VCALL_SIGNING_PASSWORD. APK yang ditandatangani kunci lain tidak
// bisa memperbarui aplikasi yang sudah terpasang, jadi kuncinya harus disimpan baik-baik.
val signingFile = rootProject.file("signing.properties")
val signing = Properties().apply { if (signingFile.exists()) signingFile.inputStream().use { load(it) } }
val storeFromEnv: String? = System.getenv("VCALL_SIGNING_STORE_FILE")
val passFromEnv: String? = System.getenv("VCALL_SIGNING_PASSWORD")

android {
    namespace = "id.vcall"
    compileSdk = 36

    defaultConfig {
        applicationId = "id.vcall"
        // WebView di Android 7 sudah mendukung WebRTC dan getUserMedia.
        minSdk = 24
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersion
        resourceConfigurations += listOf("in")
    }

    signingConfigs {
        create("release") {
            val path = storeFromEnv ?: signing.getProperty("storeFile")
            val pass = passFromEnv ?: signing.getProperty("storePassword")
            if (path != null && pass != null) {
                // Relatif terhadap android/, bukan android/app/.
                storeFile = if (File(path).isAbsolute) File(path) else rootProject.file(path)
                storePassword = pass
                keyAlias = signing.getProperty("keyAlias") ?: "vcall"
                keyPassword = signing.getProperty("keyPassword") ?: pass
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if ((storeFromEnv ?: signing.getProperty("storeFile")) != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // Tidak ada AndroidX, tidak ada Kotlin: hanya kerangka Android, supaya APK-nya sekecil mungkin.
    buildFeatures {
        buildConfig = false
        resValues = false
    }

    lint {
        abortOnError = true
        warningsAsErrors = false
    }
}
