// ============================================================
//  web_settings.ino  –  Settings page (tanpa ubah password,
//  deferred restart agar aman di AsyncWebServer)
// ============================================================

extern AppConfig      cfg;
extern AsyncWebServer server;

void touchPortalActivity();
void requestDeferredRestart(unsigned long delayMs);

static const char SET_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Settings</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,Arial,sans-serif;background:#f4f5f7;color:#222;margin:0;display:flex;min-height:100vh}
nav{width:160px;flex-shrink:0;background:#1f2937}
nav a{display:block;padding:11px 16px;color:#cbd5e1;text-decoration:none;font-size:14px}
nav a:hover{background:#374151;color:#fff}
nav a.a{background:#374151;color:#fff;border-left:3px solid #2563eb}
.m{flex:1;min-width:0;padding:18px;max-width:520px}
h1{font-size:19px;margin:0 0 14px}
h3{color:#2563eb;margin:16px 0 6px;font-size:15px}
label{display:block;color:#666;font-size:13px;margin-top:8px}
input{width:100%;padding:11px;border:1px solid #ccc;border-radius:4px;
margin-top:2px;font-size:16px}
input[readonly]{background:#e5e7eb;color:#4b5563}
button{padding:12px 24px;background:#2563eb;color:#fff;border:none;
border-radius:4px;cursor:pointer;margin-top:16px;font-size:15px;width:100%}
.msg{margin-top:10px;padding:8px;border-radius:4px;font-size:13px;display:none}
.msg.ok{background:#dcfce7;color:#15803d;display:block}
.msg.er{background:#fee2e2;color:#b91c1c;display:block}
@media(min-width:641px){button{width:auto}}
@media(max-width:640px){body{flex-direction:column}
nav{width:100%;display:flex;flex-wrap:wrap}
nav a{flex:1 1 auto;text-align:center;padding:10px 4px;font-size:13px}
.m{padding:12px}}
</style></head><body>
<nav>
<a href="/dashboard">Dashboard</a>
<a href="/settings" class="a">Settings</a>
<a href="/storage">Log &amp; Storage</a>
<a href="/portal/close">Tutup Portal</a>
<a href="/logout">Logout</a>
</nav>
<div class="m">
<h1>Settings</h1>
<div id="msg" class="msg"></div>
<h3>WiFi</h3>
<label>SSID</label><input id="wssid" maxlength="32">
<label>Password</label><input id="wpass" type="password" maxlength="64" placeholder="Kosongkan jika tidak diubah">
<h3>MQTT</h3>
<p style="font-size:13px;color:#666;margin:4px 0;line-height:1.5">Broker: <b id="mqinfo">--</b><br>Diatur di firmware (<code>config.ino</code>) — reflash untuk mengubah.</p>
<h3>Identity</h3>
<label>Serial Number</label><input id="sn" readonly>
<label>Nomor Mesin (SCADA ID)</label><input id="mid" maxlength="32">
<button onclick="save()">Simpan &amp; Restart</button>
</div>
<script>
  function ah(){var t=sessionStorage.getItem('st');return t?{'X-Session':t}:{};}
  function load(){
fetch('/api/settings',{headers:ah(),credentials:'same-origin'}).then(function(r){
if(r.status===401){sessionStorage.removeItem('st');location='/login';return null}return r.json()
}).then(function(d){if(!d)return;
document.getElementById('wssid').value=d.wssid||'';
document.getElementById('mqinfo').textContent=(d.mhost||'-')+':'+(d.mport||1883);
document.getElementById('sn').value=d.sn||'';
document.getElementById('mid').value=d.mid||'';
}).catch(function(){});}
  function save(){
var ks=['wssid','wpass','mid'];
var b=ks.map(function(k){
return k+'='+encodeURIComponent(document.getElementById(k).value);}).join('&');
var m=document.getElementById('msg');
fetch('/api/settings',{method:'POST',headers:Object.assign({'Content-Type':'application/x-www-form-urlencoded'},ah()),
credentials:'same-origin',body:b})
.then(function(r){
if(r.status==401){location='/login';return null}return r.json()
}).then(function(d){if(!d)return;
m.textContent=d.msg;m.className='msg '+(d.ok?'ok':'er');
}).catch(function(){m.textContent='Error';m.className='msg er';});}
load();
</script>
</body></html>
)rawliteral";

void setupWebSettings() {
  server.on("/settings", HTTP_GET, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    if (!isSessionValid(req)) { redirectToLogin(req); return; }
    req->send_P(200, "text/html", SET_HTML);
  });

  // GET settings
  server.on("/api/settings", HTTP_GET, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    if (!isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false}");
      return;
    }
    char buf[288];
    snprintf(buf, sizeof(buf),
      "{\"wssid\":\"%s\",\"mhost\":\"%s\",\"mport\":%d,\"mid\":\"%s\",\"sn\":\"%s\"}",
      cfg.wifiSSID, cfg.mqttBroker, cfg.mqttPort, cfg.machineId, DEVICE_SERIAL_NUMBER);
    AsyncWebServerResponse* resp = req->beginResponse(200, "application/json", buf);
    resp->addHeader("Cache-Control", "no-store");
    req->send(resp);
  });

  // POST save settings (application/x-www-form-urlencoded)
  server.on("/api/settings", HTTP_POST, [](AsyncWebServerRequest* req) {
    touchPortalActivity();
    if (!isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false}");
      return;
    }

    if (req->hasParam("wssid", true)) {
      String v = req->getParam("wssid", true)->value();
      v.trim();
      if (v.length() > 0) {
        strncpy(cfg.wifiSSID, v.c_str(), sizeof(cfg.wifiSSID) - 1);
        cfg.wifiSSID[sizeof(cfg.wifiSSID) - 1] = '\0';
      }
    }
    if (req->hasParam("wpass", true)) {
      String v = req->getParam("wpass", true)->value();
      if (v.length() > 0) {
        strncpy(cfg.wifiPass, v.c_str(), sizeof(cfg.wifiPass) - 1);
        cfg.wifiPass[sizeof(cfg.wifiPass) - 1] = '\0';
      }
    }
    if (req->hasParam("mid", true)) {
      String v = req->getParam("mid", true)->value();
      v.trim();
      if (v.length() > 0 && v.length() <= 32) {
        strncpy(cfg.machineId, v.c_str(), sizeof(cfg.machineId) - 1);
        cfg.machineId[sizeof(cfg.machineId) - 1] = '\0';
      }
    }

    saveConfig();

    req->send(200, "application/json",
      "{\"ok\":true,\"msg\":\"Tersimpan. ESP restart ke mode normal...\",\"restart\":true}");
    // Restart ditunda ke loop() agar tidak memblokir task AsyncTCP / memicu WDT.
    requestDeferredRestart(1200);
  });
}
