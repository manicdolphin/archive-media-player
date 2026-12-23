package com.manicdolphin.archiveplayer

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.math.pow

/** The single ExoPlayer for the app, shared by the UI bridge and the media session service. */
@UnstableApi
object Engine {
    private var player: ExoPlayer? = null
    val eq = EqProcessor()
    private val main = Handler(Looper.getMainLooper())
    var onEvent: ((String) -> Unit)? = null

    private val gains = HashMap<String, Double>()  // mediaId -> ReplayGain dB for the chosen mode
    private val albums = HashMap<String, String>() // mediaId -> album key (for "sleep after album")
    private var preampDb = 0.0
    private var sleepMode = ""      // "" | "time" | "track" | "album"
    private var sleepAt = 0L        // elapsedRealtime ms
    private var loopA = -1L
    private var loopB = -1L
    private var lastId: String? = null
    private var lastPos = 0L
    private var lastDur = 0L
    private val history = JSONArray()
    private var ticking = false

    fun get(ctx: Context): ExoPlayer {
        player?.let { return it }
        val app = ctx.applicationContext
        val rf = object : DefaultRenderersFactory(app) {
            override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink? =
                DefaultAudioSink.Builder(context).setAudioProcessors(arrayOf<AudioProcessor>(eq)).build()
        }
        val p = ExoPlayer.Builder(app, rf)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .build()
        p.addListener(object : Player.Listener {
            override fun onEvents(pl: Player, events: Player.Events) {
                emit()
                if (pl.isPlaying) startTick()
            }

            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                transition(mediaItem, reason)
            }
        })
        player = p
        return p
    }

    fun <T> onMain(block: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) return block()
        val latch = CountDownLatch(1)
        var r: Result<T>? = null
        main.post {
            r = runCatching(block)
            latch.countDown()
        }
        if (!latch.await(8, TimeUnit.SECONDS)) throw IllegalStateException("Player busy")
        return r!!.getOrThrow()
    }

    private fun item(o: JSONObject): MediaItem {
        val id = o.getString("id")
        if (o.has("gain")) gains[id] = o.optDouble("gain", 0.0)
        albums[id] = o.optString("albumKey", "")
        val md = MediaMetadata.Builder()
            .setTitle(o.optString("title").ifEmpty { File(id).nameWithoutExtension })
            .setArtist(o.optString("artist").ifEmpty { null })
            .setAlbumTitle(o.optString("album").ifEmpty { null })
            .setAlbumArtist(o.optString("albumArtist").ifEmpty { null })
            .build()
        return MediaItem.Builder().setMediaId(id).setUri(if (id.startsWith("content://")) Uri.parse(id) else Uri.fromFile(File(id))).setMediaMetadata(md).build()
    }

    private fun items(a: JSONArray): List<MediaItem> {
        val out = ArrayList<MediaItem>(a.length())
        for (i in 0 until a.length()) out.add(item(a.getJSONObject(i)))
        return out
    }

    /** Handle a command from the UI. Runs on the main thread. */
    fun command(ctx: Context, a: JSONObject): Any? = onMain {
        val p = get(ctx)
        val r: Any? = when (a.getString("cmd")) {
            "setQueue" -> {
                val list = items(a.getJSONArray("items"))
                p.setMediaItems(list, a.optInt("index", 0).coerceIn(0, maxOf(0, list.size - 1)), a.optLong("pos", 0L))
                p.prepare()
                p.playWhenReady = a.optBoolean("play", true)
                applyGain()
            }
            "insert" -> {
                val list = items(a.getJSONArray("items"))
                val at = a.optInt("at", p.mediaItemCount).coerceIn(0, p.mediaItemCount)
                p.addMediaItems(at, list)
                if (p.playbackState == Player.STATE_IDLE) p.prepare()
                null
            }
            "replaceAfter" -> {
                val list = items(a.getJSONArray("items"))
                val i = p.currentMediaItemIndex
                if (i + 1 < p.mediaItemCount) p.removeMediaItems(i + 1, p.mediaItemCount)
                p.addMediaItems(list)
                null
            }
            // swap in fresh items (new tags or a new file name) without disturbing playback
            "replace" -> {
                val list = a.getJSONArray("items")
                for (k in 0 until list.length()) {
                    val o = list.getJSONObject(k)
                    val i = o.getInt("index")
                    if (i !in 0 until p.mediaItemCount || p.getMediaItemAt(i).mediaId != o.optString("was")) continue
                    val it = item(o.getJSONObject("item"))
                    val sameFile = p.getMediaItemAt(i).localConfiguration?.uri == it.localConfiguration?.uri
                    if (i == p.currentMediaItemIndex && !sameFile) {
                        val pos = p.currentPosition
                        p.replaceMediaItem(i, it)
                        p.seekTo(i, pos)
                    } else p.replaceMediaItem(i, it)
                }
                applyGain()
                null
            }
            "remove" -> {
                val i = a.getInt("index")
                if (i in 0 until p.mediaItemCount) p.removeMediaItem(i)
                null
            }
            "move" -> {
                val f = a.getInt("from")
                val t = a.getInt("to")
                if (f in 0 until p.mediaItemCount && t in 0 until p.mediaItemCount) p.moveMediaItem(f, t)
                null
            }
            "clear" -> p.clearMediaItems()
            "play" -> {
                if (p.playbackState == Player.STATE_IDLE) p.prepare()
                if (p.playbackState == Player.STATE_ENDED) p.seekTo(0, 0)
                p.play()
                null
            }
            "pause" -> p.pause()
            "toggle" -> {
                if (p.isPlaying) p.pause() else {
                    if (p.playbackState == Player.STATE_IDLE) p.prepare()
                    if (p.playbackState == Player.STATE_ENDED) p.seekTo(0, 0)
                    p.play()
                }
                null
            }
            "seek" -> p.seekTo(a.getLong("ms"))
            "skipTo" -> {
                val i = a.getInt("index")
                if (i in 0 until p.mediaItemCount) {
                    p.seekTo(i, 0)
                    if (p.playbackState == Player.STATE_IDLE) p.prepare()
                    p.play()
                }
                null
            }
            "next" -> {
                if (p.hasNextMediaItem()) p.seekToNextMediaItem()
                null
            }
            "prev" -> if (p.currentPosition > 3000 || !p.hasPreviousMediaItem()) p.seekTo(0) else p.seekToPreviousMediaItem()
            "repeat" -> p.repeatMode = when (a.optInt("mode")) { 1 -> Player.REPEAT_MODE_ALL; 2 -> Player.REPEAT_MODE_ONE; else -> Player.REPEAT_MODE_OFF }
            "eq" -> {
                val g = a.optJSONArray("gains")
                val arr = DoubleArray(10)
                if (g != null) for (i in 0 until min(10, g.length())) arr[i] = g.optDouble(i, 0.0)
                eq.set(a.optBoolean("enabled"), arr)
            }
            "gains" -> {
                preampDb = a.optDouble("preamp", 0.0)
                val m = a.optJSONObject("map")
                if (m != null) {
                    val keys = m.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        gains[k] = m.optDouble(k, 0.0)
                    }
                }
                applyGain()
            }
            "sleep" -> {
                sleepMode = a.optString("mode", "")
                sleepAt = if (sleepMode == "time") SystemClock.elapsedRealtime() + a.optLong("minutes", 30) * 60000L else 0L
                applyGain()
                startTick()
            }
            "loop" -> {
                loopA = a.optLong("a", -1L)
                loopB = a.optLong("b", -1L)
                startTick()
            }
            "queue" -> {
                val ids = JSONArray()
                for (i in 0 until p.mediaItemCount) ids.put(p.getMediaItemAt(i).mediaId)
                ids
            }
            "history" -> {
                val out = JSONArray(history.toString())
                while (history.length() > 0) history.remove(0)
                out
            }
            "state" -> null
            else -> throw IllegalArgumentException("Unknown player command")
        }
        if (r is JSONArray) r else state()
    }

    fun state(): JSONObject {
        val p = player ?: return JSONObject().put("count", 0)
        val o = JSONObject()
        o.put("playing", p.isPlaying)
        o.put("want", p.playWhenReady)
        o.put("ps", p.playbackState)
        o.put("idx", p.currentMediaItemIndex)
        o.put("count", p.mediaItemCount)
        o.put("id", p.currentMediaItem?.mediaId ?: "")
        o.put("pos", p.currentPosition)
        o.put("dur", if (p.duration == C.TIME_UNSET) 0L else p.duration)
        o.put("repeat", when (p.repeatMode) { Player.REPEAT_MODE_ALL -> 1; Player.REPEAT_MODE_ONE -> 2; else -> 0 })
        o.put("sleepMode", sleepMode)
        o.put("sleepLeft", if (sleepAt > 0) maxOf(0L, sleepAt - SystemClock.elapsedRealtime()) else 0L)
        o.put("loopA", loopA)
        o.put("loopB", loopB)
        o.put("err", p.playerError?.message ?: "")
        return o
    }

    private fun emit() {
        val cb = onEvent ?: return
        cb(state().toString())
    }

    private fun applyGain() {
        val p = player ?: return
        val id = p.currentMediaItem?.mediaId
        val db = (if (id != null) gains[id] ?: 0.0 else 0.0) + preampDb
        var v = min(1.0, 10.0.pow(db / 20.0))
        if (sleepAt > 0) {
            val left = sleepAt - SystemClock.elapsedRealtime()
            if (left < 15000) v *= (left.coerceAtLeast(0L) / 15000.0)
        }
        p.volume = v.toFloat()
    }

    private fun transition(mediaItem: MediaItem?, reason: Int) {
        val p = player ?: return
        val prev = lastId
        if (prev != null && (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO || lastPos >= 30000 || (lastDur > 0 && lastPos >= lastDur / 2))) {
            if (history.length() < 500) history.put(JSONObject().put("id", prev).put("t", System.currentTimeMillis()))
        }
        val newId = mediaItem?.mediaId
        if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO && prev != null) {
            val stop = sleepMode == "track" || (sleepMode == "album" && albums[prev] != (if (newId != null) albums[newId] else null))
            if (stop) {
                p.pause()
                sleepMode = ""
            }
        }
        if (loopA >= 0 && newId != prev) { loopA = -1L; loopB = -1L }
        lastId = newId
        lastPos = 0
        applyGain()
        emit()
    }

    private fun startTick() {
        if (ticking) return
        ticking = true
        main.post(tick)
    }

    private val tick = object : Runnable {
        override fun run() {
            val p = player
            if (p == null) { ticking = false; return }
            lastPos = p.currentPosition
            lastDur = if (p.duration == C.TIME_UNSET) 0L else p.duration
            if (loopA >= 0 && loopB > loopA && p.currentPosition >= loopB) p.seekTo(loopA)
            if (sleepAt > 0) {
                applyGain()
                if (SystemClock.elapsedRealtime() >= sleepAt) {
                    p.pause()
                    sleepAt = 0
                    sleepMode = ""
                    applyGain()
                    emit()
                }
            }
            if (p.isPlaying || sleepAt > 0) main.postDelayed(this, if (loopA >= 0) 50L else 250L) else ticking = false
        }
    }
}
