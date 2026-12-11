// ============================================================
//  web_auth.ino  –  Simple Serial Number access + Captive Portal
//  Portal hanya aktif setelah tombol BOOT (GPIO 0) ditekan.
//  Tanpa username/password, tanpa SHA-256, session di RAM saja.
// ============================================================

extern AppConfig      cfg;
extern AsyncWebServer server;
extern char           sessionToken[33];
extern unsigned long  sessionStart;

void clearWebSession();
void touchPortalActivity();
void requestPortalClose(unsigned long delayMs);

static const char LOGIN_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RetortLogger</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,Arial,sans-serif;background:#f4f5f7;color:#222;margin:0;
display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}
.box{background:#fff;padding:24px;border:1px solid #ddd;border-radius:6px;width:100%;max-width:320px}
h2{margin:0 0 6px;text-align:center;font-size:18px}
.sub{margin:0 0 16px;text-align:center;font-size:12px;color:#666}
input{width:100%;padding:11px;margin:5px 0;border:1px solid #ccc;
border-radius:4px;font-size:16px}
button{width:100%;padding:12px;margin-top:10px;background:#2563eb;color:#fff;
border:none;border-radius:4px;cursor:pointer;font-size:15px}
.e{color:#c00;margin-top:8px;display:none;font-size:13px}
</style></head><body>
<div class="box">
<h2>RetortLogger</h2>
<p class="sub">Masukkan Serial Number perangkat</p>
<form id="f">
<input id="sn" placeholder="Serial Number (cth: rt-1226-001)" autocomplete="off" required>
<button type="submit">Masuk</button>
</form>
<div class="e" id="e"></div>
</div>
<script>
document.getElementById('f').onsubmit=function(ev){
  ev.preventDefault();
  var e=document.getElementById('e');e.style.display='none';
  var b='sn='+encodeURIComponent(document.getElementById('sn').value.trim());
  fetch('/api/login',{method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b})
  .then(function(r){return r.json()})
  .then(function(d){
    if(d.ok){
      if(d.token)sessionStorage.setItem('st',d.token);
      window.location='/dashboard';
    }else{e.textContent=d.msg||'Serial Number tidak cocok';e.style.display='block';}
  }).catch(function(){e.textContent='Error koneksi';e.style.display='block';});
};
</script>
</body></html>
)rawliteral";

static const char CLOSED_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Portal Ditutup</title>
<style>
body{font-family:system-ui,Arial,sans-serif;background:#f4f5f7;color:#222;margin:0;
display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}
.box{background:#fff;padding:24px;border:1px solid #ddd;border-radius:6px;max-width:340px;text-align:center}
h2{margin:0 0 8px;font-size:18px}
p{margin:0;font-size:14px;color:#555;line-height:1.5}
</style></head><body>
<div class="box">
<h2>Captive Portal Ditutup</h2>
<p>ESP kembali ke mode normal (hemat daya &amp; performa optimal).<br>Tahan tombol <b>BOOT</b> 2 detik di perangkat untuk membuka portal kembali.</p>
</div></body></html>
)rawliteral";

void setupWebAuth() {
  server.on("/login", HTTP_GET, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    req->send_P(200, "text/html", LOGIN_HTML);
  });

  server.on("/", HTTP_GET, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    if (isSessionValid(req)) req->redirect("/dashboard");
    else req->redirect("/login");
  });

  // Captive portal probe endpoints (Android, Windows, iOS/macOS)
  server.on("/generate_204", HTTP_GET, [](AsyncWebServerRequest* req) {
    req->redirect(String("http://") + req->host() + "/login");
  });
  server.on("/fwlink", HTTP_GET, [](AsyncWebServerRequest* req) {
    req->redirect(String("http://") + req->host() + "/login");
  });
  server.on("/hotspot-detect.html", HTTP_GET, [](AsyncWebServerRequest* req) {
    req->redirect(String("http://") + req->host() + "/login");
  });
  server.on("/connecttest.txt", HTTP_GET, [](AsyncWebServerRequest* req) {
    req->redirect(String("http://") + req->host() + "/login");
  });

  // Simple Serial Number login API (case-insensitive, tanpa password)
  server.on("/api/login", HTTP_POST, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    if (!req->hasParam("sn", true)) {
      req->send(200, "application/json", "{\"ok\":false,\"msg\":\"Serial Number wajib diisi\"}");
      return;
    }
    String inputSn = req->getParam("sn", true)->value();
    inputSn.trim();

    if (inputSn.length() == 0 || strcasecmp(inputSn.c_str(), DEVICE_SERIAL_NUMBER) != 0) {
      req->send(200, "application/json", "{\"ok\":false,\"msg\":\"Serial Number salah\"}");
      return;
    }

    generateSession();
    char cookie[96];
    snprintf(cookie, sizeof(cookie),
      "session=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=600", sessionToken);
    char body[96];
    snprintf(body, sizeof(body), "{\"ok\":true,\"token\":\"%s\"}", sessionToken);
    AsyncWebServerResponse* resp = req->beginResponse(200,
      "application/json", body);
    resp->addHeader("Set-Cookie", cookie);
    req->send(resp);
  });

  // Logout
  server.on("/logout", HTTP_GET, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    clearWebSession();
    AsyncWebServerResponse* resp = req->beginResponse(302);
    resp->addHeader("Location", "/login");
    resp->addHeader("Set-Cookie", "session=; Path=/; Max-Age=0");
    req->send(resp);
  });

  server.on("/api/logout", HTTP_POST, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    clearWebSession();
    AsyncWebServerResponse* resp = req->beginResponse(200,
      "application/json", "{\"ok\":true}");
    resp->addHeader("Set-Cookie", "session=; Path=/; Max-Age=0");
    req->send(resp);
  });

  // Tutup Captive Portal secara manual dari browser (kembali ke mode normal ringan)
  server.on("/portal/close", HTTP_GET, [](AsyncWebServerRequest* req) {
    if (!isSessionValid(req)) { redirectToLogin(req); return; }
    clearWebSession();
    AsyncWebServerResponse* resp = req->beginResponse_P(200, "text/html", CLOSED_HTML);
    resp->addHeader("Set-Cookie", "session=; Path=/; Max-Age=0");
    req->send(resp);
    requestPortalClose(800);
  });

  // Catch-all
  server.onNotFound([](AsyncWebServerRequest* req) {
    req->redirect("/login");
  });
}
