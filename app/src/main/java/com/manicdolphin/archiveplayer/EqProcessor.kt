package com.manicdolphin.archiveplayer

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.tanh

/**
 * 10-band peaking equaliser (31 Hz – 16 kHz, RBJ biquads) on 16-bit PCM, with automatic pre-amp
 * so boosts don't clip, and a soft limiter as a final safety net.
 */
@UnstableApi
class EqProcessor : BaseAudioProcessor() {
    private val freqs = doubleArrayOf(31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0)

    @Volatile var enabled = false
    @Volatile private var gains = DoubleArray(10)
    @Volatile private var dirty = true

    private var rate = 44100
    private var channels = 2
    private var coef = Array(10) { DoubleArray(5) }
    private var active = BooleanArray(10)
    private var z = Array(0) { DoubleArray(2) } // per (channel, band): z1, z2
    private var pre = 1.0

    fun set(on: Boolean, g: DoubleArray) {
        enabled = on
        gains = g.copyOf(10)
        dirty = true
    }

    override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT) throw AudioProcessor.UnhandledAudioFormatException(inputAudioFormat)
        rate = inputAudioFormat.sampleRate
        channels = inputAudioFormat.channelCount
        z = Array(channels * 10) { DoubleArray(2) }
        dirty = true
        return inputAudioFormat
    }

    private fun recompute() {
        val g = gains
        var maxBoost = 0.0
        for (b in 0 until 10) {
            val db = g[b]
            active[b] = db != 0.0 && freqs[b] < rate * 0.45
            if (!active[b]) continue
            maxBoost = max(maxBoost, db)
            val a = 10.0.pow(db / 40.0)
            val w0 = 2.0 * PI * freqs[b] / rate
            val alpha = sin(w0) / (2.0 * 1.1)
            val cw = cos(w0)
            val a0 = 1.0 + alpha / a
            coef[b][0] = (1.0 + alpha * a) / a0
            coef[b][1] = (-2.0 * cw) / a0
            coef[b][2] = (1.0 - alpha * a) / a0
            coef[b][3] = (-2.0 * cw) / a0
            coef[b][4] = (1.0 - alpha / a) / a0
        }
        pre = 10.0.pow(-maxBoost * 0.85 / 20.0)
        dirty = false
    }

    override fun queueInput(inputBuffer: ByteBuffer) {
        val n = inputBuffer.remaining()
        if (n == 0) return
        val out = replaceOutputBuffer(n)
        if (!enabled) {
            out.put(inputBuffer)
            out.flip()
            return
        }
        if (dirty) recompute()
        val frames = n / (2 * channels)
        for (i in 0 until frames) {
            for (c in 0 until channels) {
                var x = inputBuffer.getShort().toDouble() / 32768.0 * pre
                for (b in 0 until 10) {
                    if (!active[b]) continue
                    val k = coef[b]
                    val s = z[c * 10 + b]
                    val y = k[0] * x + s[0]
                    s[0] = k[1] * x - k[3] * y + s[1]
                    s[1] = k[2] * x - k[4] * y
                    x = y
                }
                // soft knee limiter above -1 dBFS (continuous at the threshold)
                val t = 0.89
                if (x > t) x = t + (1.0 - t) * tanh((x - t) / (1.0 - t))
                else if (x < -t) x = -t - (1.0 - t) * tanh((-x - t) / (1.0 - t))
                val v = (x * 32767.0).toInt().coerceIn(-32768, 32767)
                out.putShort(v.toShort())
            }
        }
        // any trailing partial frame bytes
        while (inputBuffer.hasRemaining()) out.put(inputBuffer.get())
        out.flip()
    }

    override fun onFlush() {
        for (s in z) { s[0] = 0.0; s[1] = 0.0 }
    }

    override fun onReset() {
        z = Array(channels * 10) { DoubleArray(2) }
    }
}
