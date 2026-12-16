package expo.modules.grabbitytdlp

import android.content.Context
import android.content.Intent
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * On-device yt-dlp and FFmpeg (youtubedl-android), so the mobile app resolves, downloads and
 * fingerprints media on its own instead of asking the desktop app.
 *
 * Every call runs on the IO dispatcher: yt-dlp and FFmpeg are blocking child processes.
 * Output lines are streamed to JS as "onOutput" events tagged with the caller's processId.
 */
class GrabbitYtDlpModule : Module() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val initLock = Any()
  @Volatile private var initialized = false
  private val cancelledProcessIds = ConcurrentHashMap.newKeySet<String>()
  private val activeFfmpegProcesses = ConcurrentHashMap<String, Process>()
  @Volatile private var initialSharedText: String? = null

  private fun extractSharedText(intent: Intent?): String? {
    if (intent?.action != Intent.ACTION_SEND) return null
    val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
    return if (!text.isNullOrEmpty()) text else null
  }

  private val context: Context
    get() = appContext.reactContext?.applicationContext
      ?: throw CodedException("ERR_NO_CONTEXT", "Android context is not available", null)

  /** Unpacks Python, yt-dlp and FFmpeg on first use (several seconds on the very first launch). */
  private fun ensureInitialized() {
    if (initialized) return
    synchronized(initLock) {
      if (initialized) return
      YoutubeDL.getInstance().init(context)
      FFmpeg.getInstance().init(context)
      patchFfmpegRuntime(context)
      initialized = true
    }
  }

  /**
   * ffmpeg:0.18.1 ships librubberband.so without the libc++_shared.so it links against
   * (yausername/youtubedl-android#369), so FFmpeg cannot start. React Native apps already carry
   * that library in nativeLibraryDir: copy it next to FFmpeg's libraries, which are on the
   * LD_LIBRARY_PATH both yt-dlp and our direct FFmpeg calls use. Re-run after every init,
   * because FFmpeg.init re-extracts its folder when the package changes.
   */
  private fun patchFfmpegRuntime(ctx: Context) {
    try {
      val libDir = File(ctx.noBackupFilesDir, "youtubedl-android/packages/ffmpeg/usr/lib")
      val target = File(libDir, "libc++_shared.so")
      val source = File(ctx.applicationInfo.nativeLibraryDir, "libc++_shared.so")
      if (libDir.isDirectory && source.exists() && (!target.exists() || target.length() != source.length())) {
        source.copyTo(target, overwrite = true)
      }
    } catch (e: Throwable) {
      // FFmpeg then fails its probe and the app downloads without it
    }
  }

  override fun definition() = ModuleDefinition {
    Name("GrabbitYtDlp")

    Events("onOutput", "onSharedText")

    OnCreate {
      extractSharedText(appContext.currentActivity?.intent)?.let { text ->
        initialSharedText = text
      }
    }

    OnNewIntent { intent ->
      extractSharedText(intent)?.let { text ->
        sendEvent("onSharedText", mapOf("text" to text))
      }
    }

    /** Returns and clears any initial ACTION_SEND text that launched the app. */
    AsyncFunction("getInitialSharedText") {
      val current = initialSharedText ?: extractSharedText(appContext.currentActivity?.intent)
      initialSharedText = null
      if (current != null) {
        try {
          val activityIntent = appContext.currentActivity?.intent
          if (activityIntent?.action == Intent.ACTION_SEND) {
            activityIntent.removeExtra(Intent.EXTRA_TEXT)
          }
        } catch (_: Throwable) {
          // ignore
        }
      }
      current
    }

    OnDestroy {
      for ((_, proc) in activeFfmpegProcesses) {
        try {
          proc.destroyForcibly()
        } catch (_: Throwable) {
          // ignore
        }
      }
      activeFfmpegProcesses.clear()
      cancelledProcessIds.clear()
      scope.cancel()
    }

    /** Unpacks the runtime if needed and returns the yt-dlp version. */
    AsyncFunction("initialize") { promise: Promise ->
      scope.launch {
        try {
          ensureInitialized()
          promise.resolve(YoutubeDL.getInstance().version(context) ?: "unknown")
        } catch (e: Throwable) {
          promise.reject("ERR_YTDLP_INIT", e.message ?: "Could not start yt-dlp", e)
        }
      }
    }

    /** Updates yt-dlp itself (sites change often). Resolves "DONE", "ALREADY_UP_TO_DATE" or "UNKNOWN". */
    AsyncFunction("update") { channel: String, promise: Promise ->
      scope.launch {
        try {
          ensureInitialized()
          val updateChannel = when (channel) {
            "nightly" -> YoutubeDL.UpdateChannel.NIGHTLY
            "master" -> YoutubeDL.UpdateChannel.MASTER
            else -> YoutubeDL.UpdateChannel.STABLE
          }
          val status = YoutubeDL.getInstance().updateYoutubeDL(context, updateChannel)
          promise.resolve(status?.name ?: "UNKNOWN")
        } catch (e: Throwable) {
          promise.reject("ERR_YTDLP_UPDATE", e.message ?: "yt-dlp update failed", e)
        }
      }
    }

    /**
     * Runs yt-dlp with `args` on `url`. Resolves {exitCode, out, err}; rejects with ERR_CANCELED
     * when cancel(processId) stopped it and ERR_YTDLP when yt-dlp failed.
     */
    AsyncFunction("execute") { processId: String, url: String, args: List<String>, promise: Promise ->
      scope.launch {
        try {
          if (cancelledProcessIds.remove(processId)) {
            promise.reject("ERR_CANCELED", "Canceled", null)
            return@launch
          }
          ensureInitialized()
          if (cancelledProcessIds.remove(processId)) {
            promise.reject("ERR_CANCELED", "Canceled", null)
            return@launch
          }
          val request = YoutubeDLRequest(url)
          request.addCommands(args)
          val response = YoutubeDL.getInstance().execute(
            request,
            processId = processId,
            callback = { _: Float, _: Long, line: String ->
              if (line.isNotBlank()) {
                sendEvent("onOutput", mapOf("processId" to processId, "line" to line))
              }
            }
          )
          promise.resolve(
            mapOf("exitCode" to response.exitCode, "out" to response.out, "err" to response.err)
          )
        } catch (e: YoutubeDL.CanceledException) {
          promise.reject("ERR_CANCELED", "Canceled", e)
        } catch (e: Throwable) {
          promise.reject("ERR_YTDLP", e.message ?: "yt-dlp failed", e)
        } finally {
          cancelledProcessIds.remove(processId)
        }
      }
    }

    /** Stops a running execute() or ffmpeg call. Tracks early cancels before process registration. */
    Function("cancel") { processId: String ->
      cancelledProcessIds.add(processId)
      val ffmpegProc = activeFfmpegProcesses.remove(processId)
      var destroyed = false
      if (ffmpegProc != null) {
        try {
          ffmpegProc.destroyForcibly()
          destroyed = true
        } catch (_: Throwable) {
          // ignore
        }
      }
      val ytdlpDestroyed = try {
        YoutubeDL.getInstance().destroyProcessById(processId)
      } catch (_: Throwable) {
        false
      }
      destroyed || ytdlpDestroyed
    }

    /**
     * Runs the bundled FFmpeg binary directly (used to decode audio for song recognition).
     * Resolves {exitCode, err} with the last part of FFmpeg's log.
     */
    AsyncFunction("ffmpeg") { args: List<String>, promise: Promise ->
      val autoId = "ffmpeg-${System.nanoTime()}"
      runFfmpegProcess(autoId, args, promise)
    }

    /**
     * Runs the bundled FFmpeg binary with an explicit processId so cancel(processId) can stop it.
     */
    AsyncFunction("ffmpegWithId") { processId: String, args: List<String>, promise: Promise ->
      runFfmpegProcess(processId, args, promise)
    }
  }

  private fun runFfmpegProcess(processId: String, args: List<String>, promise: Promise) {
    scope.launch {
      var process: Process? = null
      try {
        if (cancelledProcessIds.remove(processId)) {
          promise.reject("ERR_CANCELED", "Canceled", null)
          return@launch
        }
        ensureInitialized()
        if (cancelledProcessIds.remove(processId)) {
          promise.reject("ERR_CANCELED", "Canceled", null)
          return@launch
        }
        val ctx = context
        val binary = File(ctx.applicationInfo.nativeLibraryDir, "libffmpeg.so")
        val packages = File(ctx.noBackupFilesDir, "youtubedl-android/packages")
        val builder = ProcessBuilder(listOf(binary.absolutePath) + args).redirectErrorStream(true)
        builder.environment().apply {
          this["LD_LIBRARY_PATH"] = listOf(
            File(packages, "ffmpeg/usr/lib").absolutePath,
            File(packages, "python/usr/lib").absolutePath
          ).joinToString(":")
          this["TMPDIR"] = ctx.cacheDir.absolutePath
          this["HOME"] = ctx.cacheDir.absolutePath
        }
        process = builder.start()
        activeFfmpegProcesses[processId] = process
        if (cancelledProcessIds.remove(processId)) {
          process.destroyForcibly()
          promise.reject("ERR_CANCELED", "Canceled", null)
          return@launch
        }
        val log = process.inputStream.bufferedReader().readText()
        val exitCode = process.waitFor()
        promise.resolve(mapOf("exitCode" to exitCode, "err" to log.takeLast(4000)))
      } catch (e: Throwable) {
        promise.reject("ERR_FFMPEG", e.message ?: "FFmpeg failed", e)
      } finally {
        activeFfmpegProcesses.remove(processId)
        cancelledProcessIds.remove(processId)
      }
    }
  }
}
