package com.manicdolphin.archiveplayer

import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaScannerConnection
import androidx.media3.common.util.UnstableApi
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * JS -> native calls. Every call is async: AndroidBridge.invoke(id, method, argsJson)
 * runs on a worker thread and answers with Native._done(id, resultJson) on the UI thread.
 */
@UnstableApi
class NativeBridge(private val act: MainActivity, private val web: WebView) {
    private val pool = Executors.newFixedThreadPool(3)
    private val main = Handler(Looper.getMainLooper())
    private val undoDir = File(act.filesDir, "undo")
    private val seq = AtomicInteger(0)

    @JavascriptInterface
    fun invoke(id: String, method: String, args: String) {
        pool.execute {
            val res = JSONObject()
            try {
                val r = dispatch(method, JSONObject(args))
                res.put("ok", true)
                res.put("r", r ?: JSONObject.NULL)
            } catch (e: Throwable) {
                res.put("ok", false)
                res.put("err", e.message ?: e.toString())
            }
            val js = "window.Native&&Native._done(" + JSONObject.quote(id) + "," + JSONObject.quote(res.toString()) + ")"
            main.post { web.evaluateJavascript(js, null) }
        }
    }

    private fun dispatch(m: String, a: JSONObject): Any? = when (m) {
        "hasAccess" -> Environment.isExternalStorageManager()
        "requestAccess" -> {
            main.post { act.requestAllFiles() }
            true
        }
        "roots" -> roots()
        "listDir" -> listDir(File(a.getString("path")))
        "scan" -> scan(File(a.getString("path")), a.optBoolean("skipHidden", true))
        "exists" -> {
            val arr = a.getJSONArray("paths")
            val out = JSONArray()
            for (i in 0 until arr.length()) out.put(File(arr.getString(i)).exists())
            out
        }
        "writeTag" -> {
            val batch = a.optString("batch", "")
            val backup = if (batch.isNotEmpty()) {
                File(File(undoDir, safe(batch)), "${System.currentTimeMillis()}-${seq.incrementAndGet()}.bin")
            } else null
            val v1s = a.optString("v1", "")
            val r = Id3Io.writeTag(
                File(a.getString("path")), b64(a.getString("tag")), a.optString("v1mode", "keep"),
                if (v1s.isEmpty()) null else b64(v1s), backup
            )
            mediaScan(a.getString("path"))
            r
        }
        "restoreTag" -> {
            val r = Id3Io.restore(File(a.getString("path")), File(a.getString("backup")))
            mediaScan(a.getString("path"))
            r
        }
        "move" -> {
            val r = move(File(a.getString("from")), File(a.getString("to")), a.optBoolean("copy"), a.optBoolean("overwrite"))
            mediaScan(a.getString("from"), a.getString("to"))
            r
        }
        "delete" -> {
            val f = File(a.getString("path"))
            if (!f.isFile) throw IOException("Not a file")
            if (!f.delete()) throw IOException("Could not delete ${f.name}")
            mediaScan(f.absolutePath)
            true
        }
        "rmdirIfEmpty" -> rmdirs(File(a.getString("path")), a.optString("stopAt", ""))
        "mkdirs" -> {
            val d = File(a.getString("path"))
            if (!d.isDirectory && !d.mkdirs()) throw IOException("Could not create folder")
            true
        }
        "writeFile" -> {
            val f = File(a.getString("path"))
            f.parentFile?.mkdirs()
            FileOutputStream(f).use { it.write(b64(a.getString("b64"))) }
            true
        }
        "http" -> http(a.getString("url"), a.optJSONObject("headers"), a.optBoolean("binary"))
        "openUrl" -> {
            val url = a.getString("url")
            main.post { act.openExternal(url) }
            true
        }
        "player" -> Engine.command(act, a)
        "openTagForge" -> {
            val ar = a.optJSONArray("paths")
            val paths = if (ar == null) emptyList() else (0 until ar.length()).map { ar.getString(it) }
            Engine.onMain { act.openTagForge(paths) }
        }
        "takeHandback" -> act.takeHandback() ?: JSONObject.NULL
        "takeOpen" -> act.takeOpen() ?: JSONObject.NULL
        "audioIn" -> JSONArray().also { o -> (File(a.getString("path")).listFiles() ?: emptyArray()).filter { it.isFile && it.name.substringAfterLast('.', "").lowercase() in AUDIO }.forEach { o.put(it.absolutePath) } }
        "readText" -> {
            val f = File(a.getString("path"))
            if (f.length() > 4_000_000) throw IOException("File too large")
            String(f.readBytes(), Charsets.UTF_8)
        }
        "writeText" -> {
            val f = File(a.getString("path"))
            f.parentFile?.mkdirs()
            f.writeText(a.getString("text"), Charsets.UTF_8)
            mediaScan(f.absolutePath)
            true
        }
        "output" -> output()
        else -> throw IllegalArgumentException("Unknown method $m")
    }

    /** Tell Android's media index about changed/moved files so other music apps see the new tags and names. */
    private fun mediaScan(vararg paths: String) {
        try {
            MediaScannerConnection.scanFile(act, arrayOf(*paths), null, null)
        } catch (e: Exception) {
            // best effort
        }
    }

    private fun b64(s: String): ByteArray = Base64.decode(s, Base64.DEFAULT)
    private fun safe(s: String) = s.replace(Regex("[^A-Za-z0-9_-]"), "_")

    private fun roots(): JSONArray {
        val out = JSONArray()
        val primary = Environment.getExternalStorageDirectory().absolutePath
        out.put(JSONObject().put("name", "Phone").put("path", primary))
        for (d in act.getExternalFilesDirs(null)) {
            if (d == null) continue
            val p = d.absolutePath
            val i = p.indexOf("/Android/")
            if (i <= 0) continue
            val root = p.substring(0, i)
            if (root == primary) continue
            out.put(JSONObject().put("name", "SD card").put("path", root))
        }
        return out
    }

    private fun listDir(d: File): JSONObject {
        val list = d.listFiles() ?: throw IOException("Cannot open ${d.absolutePath}")
        val dirs = JSONArray()
        var mp3 = 0
        for (f in list) {
            if (f.isDirectory) dirs.put(f.name)
            else if (f.name.substringAfterLast('.', "").lowercase() in AUDIO) mp3++
        }
        return JSONObject().put("dirs", dirs).put("mp3", mp3)
    }

    private fun scan(root: File, skipHidden: Boolean): JSONArray {
        val out = JSONArray()
        val stack = ArrayDeque<File>()
        stack.addLast(root)
        val androidDir = File(Environment.getExternalStorageDirectory(), "Android").absolutePath
        while (stack.isNotEmpty()) {
            val d = stack.removeLast()
            val list = d.listFiles() ?: continue
            for (f in list) {
                val n = f.name
                if (skipHidden && n.startsWith(".")) continue
                if (f.isDirectory) {
                    if (f.absolutePath != androidDir) stack.addLast(f)
                } else {
                    val ext = n.substringAfterLast('.', "").lowercase()
                    if (ext in AUDIO || ext == "m3u" || ext == "m3u8") {
                        out.put(JSONArray().put(f.absolutePath).put(f.length()).put(f.lastModified()))
                    }
                }
            }
        }
        return out
    }

    private fun move(from: File, to: File, copy: Boolean, overwrite: Boolean): JSONObject {
        if (!from.isFile) throw IOException("Source file not found")
        val caseOnly = from.absolutePath != to.absolutePath && from.absolutePath.equals(to.absolutePath, ignoreCase = true)
        if (to.exists() && !overwrite && !caseOnly) throw IOException("Target already exists")
        val parent = to.parentFile
        if (parent != null && !parent.isDirectory && !parent.mkdirs()) throw IOException("Could not create folder ${parent.absolutePath}")
        when {
            copy -> copyFile(from, to)
            caseOnly -> {
                val tmp = File(from.parentFile, from.name + ".tfcase")
                if (!from.renameTo(tmp)) throw IOException("Rename failed")
                if (!tmp.renameTo(to)) {
                    tmp.renameTo(from)
                    throw IOException("Rename failed")
                }
            }
            else -> {
                if (overwrite && to.exists() && !to.delete()) throw IOException("Could not replace existing file")
                if (!from.renameTo(to)) {
                    copyFile(from, to)
                    if (!from.delete()) throw IOException("Copied, but could not remove the original")
                }
            }
        }
        return JSONObject().put("size", to.length()).put("mtime", to.lastModified())
    }

    private fun copyFile(from: File, to: File) {
        FileInputStream(from).use { i -> FileOutputStream(to).use { o -> i.copyTo(o, 1 shl 20) } }
        if (to.length() != from.length()) {
            to.delete()
            throw IOException("Copy failed")
        }
    }

    private fun rmdirs(start: File, stopAt: String): Int {
        var d: File? = start
        var n = 0
        while (d != null && stopAt.isNotEmpty() && d.absolutePath != stopAt && d.absolutePath.startsWith("$stopAt/")) {
            val kids = d.list() ?: break
            if (kids.isNotEmpty() || !d.delete()) break
            n++
            d = d.parentFile
        }
        return n
    }

    private fun http(url: String, headers: JSONObject?, binary: Boolean): JSONObject {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15000
            conn.readTimeout = 30000
            conn.instanceFollowRedirects = true
            conn.setRequestProperty("User-Agent", UA)
            if (headers != null) {
                val keys = headers.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    conn.setRequestProperty(k, headers.getString(k))
                }
            }
            val code = conn.responseCode
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            val out = JSONObject().put("status", code)
            if (binary) {
                out.put("b64", Base64.encodeToString(bytes, Base64.NO_WRAP)).put("type", conn.contentType ?: "")
            } else {
                out.put("body", String(bytes, Charsets.UTF_8))
            }
            return out
        } finally {
            conn.disconnect()
        }
    }

    private fun purge(keep: JSONArray?): Boolean {
        val k = HashSet<String>()
        if (keep != null) for (i in 0 until keep.length()) k.add(safe(keep.getString(i)))
        undoDir.listFiles()?.forEach { if (it.name !in k) it.deleteRecursively() }
        return true
    }

    private fun output(): JSONObject {
        val am = act.getSystemService(AudioManager::class.java)
        val devs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val order = intArrayOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET
        )
        for (t in order) {
            val d = devs.firstOrNull { it.type == t }
            if (d != null) {
                val kind = when (t) {
                    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLE_HEADSET -> "Bluetooth"
                    AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE -> "USB"
                    else -> "Wired"
                }
                return JSONObject().put("name", d.productName?.toString() ?: kind).put("kind", kind)
            }
        }
        return JSONObject().put("name", "Phone speaker").put("kind", "Speaker")
    }

    companion object {
        const val UA = "ArchivePlayer/1.0 ( https://github.com/manicdolphin )"
        val AUDIO = setOf("mp3", "flac", "m4a", "aac", "ogg", "opus", "wav")
    }
}
