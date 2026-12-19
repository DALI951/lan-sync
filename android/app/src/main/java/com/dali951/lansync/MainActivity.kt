package com.dali951.lansync

import android.annotation.SuppressLint
import android.app.Activity
import android.content.res.AssetManager
import android.net.NetworkInterface
import android.os.Bundle
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.BufferedOutputStream
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.nio.charset.StandardCharsets
import org.json.JSONArray
import org.json.JSONObject

/** Serves the shared web app over http://127.0.0.1 so ES modules work in WebView. */
private class AssetServer(private val assets: AssetManager) {
  private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
  val port: Int = socket.localPort

  init {
    Thread {
      while (!socket.isClosed) {
        try {
          val client = socket.accept()
          Thread { handle(client) }.start()
        } catch (e: Exception) { if (!socket.isClosed) Log.w("LANSync", "asset accept: ${e.message}") }
      }
    }.also { it.isDaemon = true }.start()
  }

  private fun handle(client: java.net.Socket) {
    try {
      val reader = BufferedReader(InputStreamReader(client.getInputStream(), StandardCharsets.ISO_8859_1))
      val request = reader.readLine() ?: return
      val rawPath = request.split(" ").getOrNull(1) ?: "/"
      val path = rawPath.substringBefore("?").trimStart('/')
      val rel = if (path.isEmpty() || path == "index.html") "app/index.html" else path
      if (rel.contains("..")) { respond(client, 403, "forbidden".toByteArray(), "text/plain"); return }
      val mime = when {
        rel.endsWith(".html") -> "text/html; charset=utf-8"
        rel.endsWith(".js") -> "text/javascript; charset=utf-8"
        rel.endsWith(".css") -> "text/css; charset=utf-8"
        rel.endsWith(".json") -> "application/json; charset=utf-8"
        else -> "application/octet-stream"
      }
      val bytes = assets.open(rel).use { it.readBytes() }
      respond(client, 200, bytes, mime)
    } catch (e: Exception) {
      try { respond(client, 404, "not found".toByteArray(), "text/plain") } catch (_: Exception) {}
    } finally { try { client.close() } catch (_: Exception) {} }
  }

  private fun respond(client: java.net.Socket, code: Int, bytes: ByteArray, mime: String) {
    val reason = if (code == 200) "OK" else if (code == 403) "Forbidden" else "Not Found"
    val out = BufferedOutputStream(client.getOutputStream())
    out.write("HTTP/1.1 $code $reason\r\nContent-Type: $mime\r\nContent-Length: ${bytes.size}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
    out.write(bytes); out.flush()
  }
}

class MainActivity : Activity() {
  private lateinit var server: AssetServer

  @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    server = AssetServer(assets)
    val web = WebView(this)
    web.settings.javaScriptEnabled = true
    web.settings.domStorageEnabled = true
    web.settings.databaseEnabled = true
    web.webViewClient = WebViewClient()
    web.webChromeClient = object : WebChromeClient() {
      override fun onConsoleMessage(message: String, line: Int, source: String) {
        Log.d("LANSyncWeb", "$source:$line $message")
      }
    }
    web.addJavascriptInterface(JsBridge(), "LanSyncBridge")
    setContentView(web)
    web.loadUrl("http://127.0.0.1:${server.port}/?mode=client")
  }

  override fun onBackPressed() {
    // Stay in the paired app; do not walk back out of the WebView history.
    moveTaskToBack(true)
  }

  inner class JsBridge {
    @JavascriptInterface
    fun discover(): String {
      val hosts = JSONArray()
      val socket = DatagramSocket()
      socket.broadcast = true
      socket.soTimeout = 1500
      try {
        val magic = "LANSYNC_DISCOVER_v1".toByteArray(StandardCharsets.UTF_8)
        val targets = mutableListOf(InetAddress.getByName("255.255.255.255"))
        subnetBroadcast()?.let { targets.add(it) }
        for (target in targets) {
          try { socket.send(DatagramPacket(magic, magic.size, target, 47620)) } catch (e: Exception) { Log.w("LANSync", "discover send: ${e.message}") }
        }
        val deadline = System.currentTimeMillis() + 1500
        while (System.currentTimeMillis() < deadline) {
          try {
            val buf = ByteArray(2048)
            val packet = DatagramPacket(buf, buf.size)
            socket.receive(packet)
            val text = String(packet.data, 0, packet.length, StandardCharsets.UTF_8)
            if (text.contains("\"ip\"")) {
              val obj = JSONObject(text)
              hosts.put(JSONObject().put("name", obj.optString("name", "LAN Sync host")).put("ip", obj.optString("ip", packet.address.hostAddress)).put("port", obj.optInt("port", 47611)))
            }
          } catch (e: SocketTimeoutException) { break }
          catch (e: Exception) { Log.w("LANSync", "discover read: ${e.message}") }
        }
      } finally { socket.close() }
      return hosts.toString()
    }

    @JavascriptInterface
    fun version(): String = "1.0.0"

    private fun subnetBroadcast(): InetAddress? {
      for (ni in NetworkInterface.getNetworkInterfaces()) {
        for (ia in ni.inetAddresses) {
          if (ia is Inet4Address && !ia.isLoopbackAddress && !ia.isLinkLocalAddress) {
            val b = ia.address
            return InetAddress.getByName("${b[0].toInt() and 255}.${b[1].toInt() and 255}.${b[2].toInt() and 255}.255")
          }
        }
      }
      return null
    }
  }
}
