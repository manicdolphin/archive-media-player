package com.manicdolphin.archiveplayer

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import java.io.File
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.webkit.WebViewAssetLoader
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONObject

@UnstableApi
class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var loader: WebViewAssetLoader
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var controller: ListenableFuture<MediaController>? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        volumeControlStream = AudioManager.STREAM_MUSIC
        web = WebView(this)
        web.setBackgroundColor(0xFF0E1013.toInt())
        setContentView(web)
        if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true)

        loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        val s = web.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.allowFileAccess = false
        s.allowContentAccess = true
        s.mediaPlaybackRequiresUserGesture = false
        s.textZoom = 100

        Engine.get(this)
        Engine.onEvent = { json ->
            web.post { web.evaluateJavascript("window.Player&&Player._event(" + JSONObject.quote(json) + ")", null) }
        }
        web.addJavascriptInterface(NativeBridge(this, web), "AndroidBridge")

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val u = request.url
                if (u.host == HOST && (u.path ?: "").startsWith("/fs/")) return FsServer.handle(u, request.requestHeaders ?: emptyMap())
                return loader.shouldInterceptRequest(u)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if (u.host == HOST) return false
                openExternal(u.toString())
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(webView: WebView, filePathCallback: ValueCallback<Array<Uri>>, fileChooserParams: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = filePathCallback
                return try {
                    startActivityForResult(fileChooserParams.createIntent(), REQ_FILE)
                    true
                } catch (e: Exception) {
                    fileCallback = null
                    false
                }
            }
        }
        takeIntent(intent)
        web.loadUrl("https://$HOST/assets/www/index.html")

        // Connecting a controller starts the playback service, which owns the notification and lock-screen controls.
        controller = MediaController.Builder(this, SessionToken(this, ComponentName(this, PlaybackService::class.java))).buildAsync()

        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
        }
    }

    fun openExternal(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            // no browser
        }
    }

    /** Open TagForge on these files. "ok", "old" (TagForge too old to take files: just opened it) or "missing". */
    fun openTagForge(paths: List<String>): String {
        val launch = packageManager.getLaunchIntentForPackage(TF_PKG) ?: return "missing"
        val edit = Intent(TF_ACTION).setPackage(TF_PKG)
        if (paths.isNotEmpty() && packageManager.queryIntentActivities(edit, 0).isNotEmpty()) {
            edit.putStringArrayListExtra("paths", ArrayList(paths))
                .putExtra("returnTo", packageName)
                .putExtra("returnLabel", "Archive Player")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(edit)
            return "ok"
        }
        startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return if (paths.isEmpty()) "ok" else "old"
    }

    // TagForge hands back what it changed (and renamed) when you tap Done
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        takeIntent(intent)
    }

    private fun takeIntent(i: Intent?) {
        if (i != null && i.action == Intent.ACTION_VIEW && i.data != null) { takeView(i); return }
        if (i == null || i.action != BACK_ACTION) return
        fun arr(k: String) = org.json.JSONArray(i.getStringArrayListExtra(k) ?: arrayListOf<String>())
        pendingBack = JSONObject().put("changed", arr("changed")).put("from", arr("from")).put("to", arr("to"))
        i.action = null
    }

    /** "Open with" from another app: find the real file if we can (so the rest of its folder can play), else play what we were given. */
    private fun takeView(i: Intent) {
        val u = i.data ?: return
        var path: String? = null
        if (u.scheme == "file") path = u.path
        else if (u.scheme == "content") {
            val p = u.path ?: ""
            val primary = android.os.Environment.getExternalStorageDirectory().absolutePath
            val guesses = ArrayList<String>()
            if (p.startsWith("/root/")) guesses.add(p.removePrefix("/root"))
            val k = p.indexOf("/storage/"); if (k >= 0) guesses.add(p.substring(k))
            for (pre in listOf("/external_files/", "/external/", "/external_storage_root/", "/primary/")) if (p.startsWith(pre)) guesses.add(primary + "/" + p.removePrefix(pre))
            try { contentResolver.query(u, arrayOf("_data"), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0)?.let { guesses.add(0, it) } } } catch (e: Exception) { }
            path = guesses.map { Uri.decode(it) }.firstOrNull { File(it).isFile && File(it).canRead() }
        }
        var name = ""
        if (path == null) try {
            contentResolver.query(u, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) name = c.getString(0) ?: "" }
        } catch (e: Exception) { }
        pendingOpen = JSONObject().put("path", path ?: JSONObject.NULL).put("uri", u.toString()).put("name", name)
        i.data = null; i.action = null
    }

    fun takeOpen(): JSONObject? { val o = pendingOpen; pendingOpen = null; return o }

    fun takeHandback(): JSONObject? { val o = pendingBack; pendingBack = null; return o }

    fun requestAllFiles() {
        try {
            startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")))
        } catch (e: Exception) {
            startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_FILE) {
            fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            fileCallback = null
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) web.evaluateJavascript("window.App&&App.onResume&&App.onResume()", null)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        web.evaluateJavascript("(window.App&&App.onBack())?'1':'0'") { r ->
            if (r != "\"1\"") moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        Engine.onEvent = null
        controller?.let { MediaController.releaseFuture(it) }
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    companion object {
        const val HOST = "appassets.androidplatform.net"
        const val REQ_FILE = 42
        const val REQ_NOTIFY = 43
        const val TF_PKG = "com.manicdolphin.tagforge"
        const val TF_ACTION = "com.manicdolphin.tagforge.EDIT"
        const val BACK_ACTION = "com.manicdolphin.archiveplayer.TAGS_EDITED"
        @Volatile var pendingBack: JSONObject? = null
        @Volatile var pendingOpen: JSONObject? = null
    }
}
