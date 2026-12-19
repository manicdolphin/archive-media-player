package com.manicdolphin.archiveplayer

import android.media.MediaMetadataRetriever
import android.net.Uri
import android.webkit.WebResourceResponse
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.io.RandomAccessFile

/**
 * Serves local file data to the web UI through intercepted requests (binary, no base64):
 *   /fs/tag?p=PATH&art=0|1  -> container: u32 jsonLen, json meta, tag bytes, audio head bytes, ID3v1 bytes
 *   /fs/raw?p=PATH          -> the MP3 itself (supports Range for the preview player)
 */
object FsServer {

    fun handle(u: Uri, headers: Map<String, String>): WebResourceResponse {
        val p = u.getQueryParameter("p") ?: return text(400, "missing p")
        val f = File(p)
        return try {
            when (u.path) {
                "/fs/tag" -> tag(f, u.getQueryParameter("art") == "1")
                "/fs/raw" -> raw(f, headers)
                "/fs/meta" -> meta(f)
                "/fs/art" -> art(f)
                else -> text(404, "not found")
            }
        } catch (e: Exception) {
            text(500, e.toString())
        }
    }

    private fun text(code: Int, msg: String) = WebResourceResponse(
        "text/plain", "utf-8", code, if (code == 200) "OK" else "Error",
        mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(msg.toByteArray())
    )

    private fun tag(f: File, withArt: Boolean): WebResourceResponse {
        val out = ByteArrayOutputStream()
        try {
            RandomAccessFile(f, "r").use { raf ->
                val len = raf.length()
                val old = Id3Io.tagSize(raf, len)
                var tag = ByteArray(old)
                if (old > 0) {
                    raf.seek(0)
                    raf.readFully(tag)
                }
                var art = 0
                var stripped = false
                if (!withArt && old > 2048) {
                    val r = Id3Io.stripArt(tag)
                    if (r != null) {
                        tag = r.first
                        art = r.second
                        stripped = true
                    }
                }
                val v1 = Id3Io.hasV1(raf, len)
                val headLen = (len - old - (if (v1) 128 else 0)).coerceIn(0L, 16384L).toInt()
                val head = ByteArray(headLen)
                if (headLen > 0) {
                    raf.seek(old.toLong())
                    raf.readFully(head)
                }
                val v1b = ByteArray(if (v1) 128 else 0)
                if (v1) {
                    raf.seek(len - 128)
                    raf.readFully(v1b)
                }
                val meta = JSONObject()
                    .put("size", len).put("mtime", f.lastModified()).put("oldTag", old)
                    .put("tagLen", tag.size).put("headLen", headLen).put("v1Len", v1b.size)
                    .put("artCount", art).put("stripped", stripped)
                    .toString().toByteArray(Charsets.UTF_8)
                out.write(Id3Io.u32(meta.size))
                out.write(meta)
                out.write(tag)
                out.write(head)
                out.write(v1b)
            }
        } catch (e: Exception) {
            out.reset()
            val meta = JSONObject().put("error", e.message ?: e.toString()).toString().toByteArray(Charsets.UTF_8)
            out.write(Id3Io.u32(meta.size))
            out.write(meta)
        }
        return WebResourceResponse(
            "application/octet-stream", null, 200, "OK",
            mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(out.toByteArray())
        )
    }

    /** Tags for non-MP3 files (FLAC, M4A, OGG, WAV…) via Android's own reader. */
    private fun meta(f: File): WebResourceResponse {
        val o = JSONObject().put("size", f.length()).put("mtime", f.lastModified())
        val r = MediaMetadataRetriever()
        try {
            r.setDataSource(f.absolutePath)
            val keys = mapOf(
                "title" to MediaMetadataRetriever.METADATA_KEY_TITLE,
                "artist" to MediaMetadataRetriever.METADATA_KEY_ARTIST,
                "album" to MediaMetadataRetriever.METADATA_KEY_ALBUM,
                "albumartist" to MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST,
                "track" to MediaMetadataRetriever.METADATA_KEY_CD_TRACK_NUMBER,
                "disc" to MediaMetadataRetriever.METADATA_KEY_DISC_NUMBER,
                "year" to MediaMetadataRetriever.METADATA_KEY_YEAR,
                "genre" to MediaMetadataRetriever.METADATA_KEY_GENRE,
                "composer" to MediaMetadataRetriever.METADATA_KEY_COMPOSER,
                "duration" to MediaMetadataRetriever.METADATA_KEY_DURATION,
                "bitrate" to MediaMetadataRetriever.METADATA_KEY_BITRATE,
                "mime" to MediaMetadataRetriever.METADATA_KEY_MIMETYPE,
                "rate" to MediaMetadataRetriever.METADATA_KEY_SAMPLERATE
            )
            for ((k, v) in keys) {
                val x = r.extractMetadata(v)
                if (x != null) o.put(k, x)
            }
            o.put("art", r.embeddedPicture != null)
        } catch (e: Exception) {
            o.put("error", e.message ?: e.toString())
        } finally {
            try { r.release() } catch (e: Exception) { }
        }
        return WebResourceResponse("application/json", "utf-8", 200, "OK", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(o.toString().toByteArray(Charsets.UTF_8)))
    }

    private fun art(f: File): WebResourceResponse {
        val r = MediaMetadataRetriever()
        try {
            r.setDataSource(f.absolutePath)
            val b = r.embeddedPicture ?: return text(404, "no art")
            val mime = if (b.size > 1 && b[0] == 0x89.toByte()) "image/png" else "image/jpeg"
            return WebResourceResponse(mime, null, 200, "OK", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(b))
        } catch (e: Exception) {
            return text(404, "no art")
        } finally {
            try { r.release() } catch (e: Exception) { }
        }
    }

    private fun raw(f: File, headers: Map<String, String>): WebResourceResponse {
        val len = f.length()
        val h = mutableMapOf("Accept-Ranges" to "bytes", "Cache-Control" to "no-store")
        val range = headers.entries.firstOrNull { it.key.equals("Range", ignoreCase = true) }?.value
        if (range != null) {
            val m = Regex("bytes=(\\d*)-(\\d*)").find(range)
            if (m != null) {
                val start = m.groupValues[1].toLongOrNull() ?: 0L
                val end = (m.groupValues[2].toLongOrNull() ?: (len - 1)).coerceAtMost(len - 1)
                if (start in 0..end) {
                    val fis = FileInputStream(f)
                    fis.channel.position(start)
                    h["Content-Range"] = "bytes $start-$end/$len"
                    h["Content-Length"] = (end - start + 1).toString()
                    return WebResourceResponse(mimeOf(f), null, 206, "Partial Content", h, Bounded(fis, end - start + 1))
                }
            }
        }
        h["Content-Length"] = len.toString()
        return WebResourceResponse(mimeOf(f), null, 200, "OK", h, FileInputStream(f))
    }

    private fun mimeOf(f: File) = when (f.extension.lowercase()) {
        "flac" -> "audio/flac"
        "m4a", "aac", "mp4" -> "audio/mp4"
        "ogg", "opus" -> "audio/ogg"
        "wav" -> "audio/wav"
        else -> "audio/mpeg"
    }

    private class Bounded(private val src: InputStream, private var left: Long) : InputStream() {
        override fun read(): Int {
            if (left <= 0) return -1
            val r = src.read()
            if (r >= 0) left--
            return r
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (left <= 0) return -1
            val n = src.read(b, off, minOf(len.toLong(), left).toInt())
            if (n > 0) left -= n
            return n
        }

        override fun close() = src.close()
    }
}
