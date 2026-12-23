plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.manicdolphin.archiveplayer"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.manicdolphin.archiveplayer"
        minSdk = 30
        targetSdk = 34
        versionCode = 8
        versionName = "1.7"
    }

    // Fixed key so each new build installs as an update (keeps library cache, playlists and stats).
    signingConfigs {
        create("archive") {
            storeFile = file("archiveplayer.keystore")
            storePassword = "archiveplayer"
            keyAlias = "archiveplayer"
            keyPassword = "archiveplayer"
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("archive")
        }
        debug { signingConfig = signingConfigs.getByName("archive") }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-session:1.4.1")
}
