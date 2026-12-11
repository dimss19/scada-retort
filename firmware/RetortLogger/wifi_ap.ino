// ============================================================
//  wifi_ap.ino  –  Mode normal STA-only + Captive Portal on-demand
//  Captive Portal (SoftAP + DNS + WebServer) HANYA menyala setelah
//  tombol BOOT (GPIO 0) ditekan tahan 2 detik, dan otomatis mati
//  setelah idle/batas waktu agar kinerja ESP tetap ringan.
// ============================================================

extern AppConfig      cfg;
extern RetortState    state;
extern DNSServer      dnsServer;
extern AsyncWebServer server;
extern int            gLastStaDiscReason;

void clearWebSession();

static const IPAddress AP_IP(192, 168, 4, 1);
static const IPAddress AP_MASK(255, 255, 255, 0);

static const unsigned long STA_RETRY_MS           = 10000UL;
static const unsigned long BOOT_HOLD_MS           = 2000UL;   // tahan BOOT 2 dtk
static const unsigned long BOOT_RELEASE_DEBOUNCE  = 50UL;
static const unsigned long PORTAL_IDLE_TIMEOUT_MS = 300000UL; // auto-off 5 mnt idle
static const unsigned long PORTAL_MAX_DURATION_MS = 600000UL; // batas maks 10 mnt

static unsigned long lastStaAttemptMs     = 0;
static bool          configApActive       = false;
static unsigned long gPortalOpenedAtMs    = 0;
static unsigned long gPortalLastActivityMs = 0;

// Deferred close (dari tombol "Tutup Portal" di browser)
static volatile bool gPortalCloseReq  = false;
static unsigned long gPortalCloseAtMs = 0;

// State machine tombol BOOT (GPIO 0, active LOW)
static bool          gBootWaitRelease = false;
static bool          gBootPressing    = false;
static bool          gBootTriggered   = false;
static unsigned long gBootPressStart  = 0;
static unsigned long gBootReleaseAt   = 0;

bool portalIsActive() {
  return configApActive;
}

void touchPortalActivity() {
  gPortalLastActivityMs = millis();
}

void requestPortalClose(unsigned long delayMs) {
  gPortalCloseAtMs = millis() + delayMs;
  gPortalCloseReq = true;
}

// ESP32 hanya punya 1 radio: saat STA mencari AP (scan semua channel),
// SoftAP ikut pindah channel → SSID portal hilang-muncul & klien terputus.
// Selama portal aktif dan STA belum tersambung, hentikan percobaan STA.
// (Simpan setting di portal selalu restart ESP, jadi STA tak perlu di sini.)
static bool gStaPausedForPortal = false;

static void pauseStaForPortal() {
  if (gStaPausedForPortal) return;
  gStaPausedForPortal = true;
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(false);   // putus STA saja, SoftAP tetap jalan
  Serial.println(F("[PORTAL] STA dijeda selama portal aktif (AP stabil)"));
}

static void resumeStaAfterPortal() {
  if (!gStaPausedForPortal) return;
  gStaPausedForPortal = false;
  WiFi.setAutoReconnect(true);
  lastStaAttemptMs = millis() - STA_RETRY_MS;  // retry segera di loop berikutnya
}

static void startConfigPortal() {
  if (configApActive) return;

  clearWebSession();
  gPortalCloseReq = false;
  gPortalOpenedAtMs = millis();
  gPortalLastActivityMs = gPortalOpenedAtMs;

  WiFi.mode(WIFI_AP_STA);
  WiFi.softAPConfig(AP_IP, AP_IP, AP_MASK);
  WiFi.softAP("RetortLogger-Config");
  dnsServer.setErrorReplyCode(DNSReplyCode::NoError);
  dnsServer.start(53, "*", AP_IP);
  server.begin();
  configApActive = true;
  if (WiFi.status() != WL_CONNECTED) pauseStaForPortal();

  Serial.printf("[PORTAL] Captive Portal ON  SSID=RetortLogger-Config  IP=%s  (auto-off %lum)\n",
                WiFi.softAPIP().toString().c_str(),
                PORTAL_IDLE_TIMEOUT_MS / 60000UL);
}

void stopConfigPortal() {
  if (!configApActive) return;

  gPortalCloseReq = false;
  clearWebSession();
  server.end();
  dnsServer.stop();
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_STA);
  configApActive = false;
  resumeStaAfterPortal();

  Serial.println(F("[PORTAL] Captive Portal OFF — kembali ke mode STA ringan"));
}

static void staConnect() {
  if (cfg.wifiSSID[0] == '\0') return;
  Serial.printf("[WiFi] STA connect → %s\n", cfg.wifiSSID);
  WiFi.disconnect(false);
  vTaskDelay(pdMS_TO_TICKS(50));
  if (cfg.wifiPass[0] == '\0') {
    WiFi.begin(cfg.wifiSSID);
  } else {
    WiFi.begin(cfg.wifiSSID, cfg.wifiPass);
  }
  lastStaAttemptMs = millis();
}

static void onWiFiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_CONNECTED:
      Serial.println(F("[WiFi] STA associated"));
      break;
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      Serial.printf("[WiFi] STA IP=%s\n",
                    WiFi.localIP().toString().c_str());
      break;
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      gLastStaDiscReason = info.wifi_sta_disconnected.reason;
      state.wifiConnected = false;
      Serial.printf("[WiFi] STA putus, reason=%d\n", gLastStaDiscReason);
      // JANGAN otomatis nyalakan AP saat putus — AP hanya aktif via tombol BOOT.
      break;
    default:
      break;
  }
}

static void pollBootButton() {
  bool pressed = (digitalRead(PIN_BOOT_BTN) == LOW);
  unsigned long now = millis();

  // Jika tombol masih tertekan saat power-on/reset, tunggu dilepas dulu.
  if (gBootWaitRelease) {
    if (!pressed) {
      if (gBootReleaseAt == 0) gBootReleaseAt = now;
      else if (now - gBootReleaseAt >= BOOT_RELEASE_DEBOUNCE) {
        gBootWaitRelease = false;
        gBootReleaseAt = 0;
      }
    } else {
      gBootReleaseAt = 0;
    }
    return;
  }

  if (pressed) {
    gBootReleaseAt = 0;
    if (!gBootPressing) {
      gBootPressing = true;
      gBootTriggered = false;
      gBootPressStart = now;
    } else if (!gBootTriggered && (now - gBootPressStart >= BOOT_HOLD_MS)) {
      gBootTriggered = true;
      if (!configApActive) {
        Serial.println(F("[BOOT] Tombol BOOT ditahan 2 dtk → buka Captive Portal"));
        startConfigPortal();
      } else {
        Serial.println(F("[BOOT] Tombol BOOT ditahan 2 dtk → tutup Captive Portal"));
        stopConfigPortal();
      }
    }
  } else if (gBootPressing) {
    if (gBootReleaseAt == 0) gBootReleaseAt = now;
    else if (now - gBootReleaseAt >= BOOT_RELEASE_DEBOUNCE) {
      gBootPressing = false;
      gBootTriggered = false;
      gBootReleaseAt = 0;
    }
  }
}

void setupWiFiAP() {
  pinMode(PIN_BOOT_BTN, INPUT_PULLUP);
  gBootWaitRelease = (digitalRead(PIN_BOOT_BTN) == LOW);

  WiFi.onEvent(onWiFiEvent);
  // persistent(false): hindari tulis NVS flash berulang tiap WiFi.begin() retry.
  WiFi.persistent(false);
  // Mode normal: STA saja (tanpa SoftAP / DNS / WebServer).
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);
  WiFi.setTxPower(WIFI_POWER_19_5dBm);

  if (cfg.wifiSSID[0] != '\0') {
    staConnect();
  } else {
    Serial.println(F("[WiFi] SSID kosong — tahan tombol BOOT 2 dtk untuk buka Captive Portal"));
  }
}

void loopWiFiAP() {
  pollBootButton();

  if (configApActive) {
    dnsServer.processNextRequest();

    unsigned long now = millis();
    if (gPortalCloseReq && (long)(now - gPortalCloseAtMs) >= 0) {
      stopConfigPortal();
    } else if (now - gPortalLastActivityMs >= PORTAL_IDLE_TIMEOUT_MS) {
      Serial.println(F("[PORTAL] Idle timeout — menutup Captive Portal"));
      stopConfigPortal();
    } else if (now - gPortalOpenedAtMs >= PORTAL_MAX_DURATION_MS) {
      Serial.println(F("[PORTAL] Batas durasi maksimum — menutup Captive Portal"));
      stopConfigPortal();
    }
  }

  bool connected = (WiFi.status() == WL_CONNECTED);

  if (connected && !state.wifiConnected) {
    gLastStaDiscReason = 0;
    state.wifiConnected = true;
    Serial.printf("[WiFi] STA OK  IP=%s  RSSI=%d\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
    rtcSyncNtp(true);
  } else if (!connected && state.wifiConnected) {
    state.wifiConnected = false;
    Serial.println(F("[WiFi] STA lost"));
  }

  // STA putus saat portal aktif → jeda STA agar AP tidak ikut scan/pindah channel.
  if (!connected && configApActive) pauseStaForPortal();

  if (!connected && !configApActive && cfg.wifiSSID[0] != '\0') {
    if (millis() - lastStaAttemptMs > STA_RETRY_MS) {
      Serial.println(F("[WiFi] Retry STA..."));
      staConnect();
    }
  }

  if (connected) {
    rtcSyncNtp(false);
    rtcSyncNtpTick();
  }
}
