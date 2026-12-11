// ============================================================
//  RetortLogger.ino  –  Entry point, feature flags, setup(), loop()
//  Industrial Retort Logger - ESP32-S3
//  Autonics TNL-P46RR-RS-035 Temperature Controller
// ============================================================

#include <Arduino.h>
#include "RetortTypes.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>
#include <WiFi.h>
#include <DNSServer.h>
#include <ESPAsyncWebServer.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include "esp_task_wdt.h"
#include "esp_idf_version.h"

// Task WDT: recovery otomatis saat hang (panic → reboot, reason TASK_WDT).
#define WDT_TIMEOUT_MS 10000

static void setupWatchdog() {
#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 0, 0)
  esp_task_wdt_config_t twdt = {
    .timeout_ms = WDT_TIMEOUT_MS,
    .idle_core_mask = 0,
    .trigger_panic = true,
  };
  if (esp_task_wdt_reconfigure(&twdt) != ESP_OK) {
    esp_task_wdt_init(&twdt);
  }
#else
  esp_task_wdt_init(WDT_TIMEOUT_MS / 1000, true);
#endif
  esp_task_wdt_add(NULL);
}

// --- Feature Flags ---
#define USE_FAKE_SENSOR false  // Simulasi sensor (set true HANYA tanpa Modbus)
#define USE_MODBUS      true   // RS485 Modbus RTU - Autonics TNL
#define USE_RTC         true   // DS3231M RTC
#define USE_SD          true   // MicroSD logging
#define USE_OTA         false  // OTA update
// --- Trigger & MV: default PRODUKSI (sama uji jumper & retort sungguhan) ---
// Mulai rekam: MV>0 (DI-1/selenoid → TNL). Stop: STOP+MV0. Tanpa reflash ke retort.
#define USE_MV_SIMULATION false  // true = tombol dashboard paksa MV 50% (dev only)
#define USE_TNL_DI_TRIGGER false // true = fake MV dari DI (dev only — jangan dipakai produksi)
#if USE_TNL_DI_TRIGGER
#define TNL_REG_DI_STATUS 0x03F1
#define TNL_DI_BIT        0
#endif
// Upload CSV lengkap setelah sesi selesai; marker .ready bertahan saat offline/restart.
#define USE_STORE_FORWARD true

// --- Pin Assignments ---
#define PIN_BOOT_BTN    0    // Tombol BOOT ESP32-S3 (active LOW) — tahan 2 dtk buka/tutup portal
#define PIN_RTC_SDA     8
#define PIN_RTC_SCL     9
#define PIN_SD_CS       10
#define PIN_SD_MOSI     11
#define PIN_SD_CLK      12
#define PIN_SD_MISO     13
#define PIN_RS485_TX    15   // pinout resmi: TX2=GPIO15 (-> MAX485 DI)
#define PIN_RS485_RX    16   // pinout resmi: RX2=GPIO16 (<- MAX485 RO)
#define PIN_RS485_DE    -1   // board auto-direction (tak ada pin DE)

// --- Constants ---
#define SESSION_TIMEOUT_MS   600000UL    // 10 menit (selaras batas maksimum sesi portal)
#define DASHBOARD_POLL_MS    3000

// --- Globals ---
AppConfig   cfg;
RetortState state;
Preferences prefs;
DNSServer   dnsServer;
AsyncWebServer server(80);

PatternStep gPatternSteps[20];
uint8_t     gPatternStepCount = 0;

// Session ringan di RAM saja (aktif hanya saat Captive Portal terbuka — zero NVS wear)
char sessionToken[33]      = {0};
unsigned long sessionStart = 0;

// Deferred restart (dipicu dari AsyncWebServer, dieksekusi aman dari loop())
static volatile bool gRestartReq = false;
static unsigned long gRestartAtMs = 0;

void requestDeferredRestart(unsigned long delayMs) {
  gRestartAtMs = millis() + delayMs;
  gRestartReq = true;
}

// --- Sinkronisasi task logger (akuisisi data) vs loop (jaringan/web) ---
// Modbus + tulis SD dijalankan di task khusus berprioritas tinggi (core 1)
// agar pengambilan data per-detik TIDAK pernah tertahan oleh WiFi/MQTT/web.
SemaphoreHandle_t gSdMutex = NULL;     // lindungi akses SD lintas task/core
volatile bool gLogStartReq = false;    // permintaan mulai rekam (dari web/MQTT)
volatile bool gLogStopReq  = false;    // permintaan stop rekam
char gLastTs[32] = "--/--/---- --:--:-- WIB";  // timestamp WIB (sama dengan gLastClock)
char gLastIso[26] = "1970-01-01T00:00:00+07:00";  // ISO cache (recorded_at akurat)
char gLastClock[32] = "--/--/---- --:--:-- WIB";  // jam dashboard (24 jam WIB)

// Ambil/lepas kunci SD. Timeout supaya task logger tak menunggu terlalu lama.
bool sdLock(uint32_t ms) {
  return gSdMutex && xSemaphoreTake(gSdMutex, pdMS_TO_TICKS(ms)) == pdTRUE;
}
void sdUnlock() {
  if (gSdMutex) xSemaphoreGive(gSdMutex);
}

// Diagnostik koneksi (ditampilkan di dashboard)
int gLastStaDiscReason = 0;  // kode putus WiFi STA (15=password salah)
int gLastMqttState     = 0;  // PubSubClient state saat gagal (-2=jaringan, 4=user, 5=ACL)

bool gBootEventPending = false;
const char* gResetReason = "UNKNOWN";

const char* getResetReasonStr(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON: return "POWERON";
    case ESP_RST_EXT: return "EXT";
    case ESP_RST_SW: return "SOFTWARE";
    case ESP_RST_PANIC: return "PANIC";
    case ESP_RST_INT_WDT: return "INT_WDT";
    case ESP_RST_TASK_WDT: return "TASK_WDT";
    case ESP_RST_WDT: return "WDT";
    case ESP_RST_DEEPSLEEP: return "DEEPSLEEP";
    case ESP_RST_BROWNOUT: return "BROWNOUT";
    case ESP_RST_SDIO: return "SDIO";
    default: return "UNKNOWN";
  }
}

bool isWatchdogReset(esp_reset_reason_t r) {
  return r == ESP_RST_WDT || r == ESP_RST_INT_WDT || r == ESP_RST_TASK_WDT;
}

// --- Forward Declarations ---
void loadConfig();
void saveConfig();
void saveWatchdogPending(bool pending);
bool loadWatchdogPending();
void setupWiFiAP();
void loopWiFiAP();
bool portalIsActive();
void stopConfigPortal();
void touchPortalActivity();
void requestPortalClose(unsigned long delayMs);
void setupMQTT();
void loopMQTT();
void mqttPublishState();
void setupRetortSim();
void loopRetortSim();
void startProcess();
void stopProcess();
void setupModbus();
void loopModbus();
void setupRTC();
void loopRTC();
void getTimestamp(char* buf, size_t len);
void getTimestampClock(char* buf, size_t len);
void getTimestampFile(char* buf, size_t len);
void getTimestampIso(char* buf, size_t len);
void fillTimestampFromRtc(char* clockBuf, size_t clockLen, char* isoBuf, size_t isoLen);
void rtcSyncNtp(bool force);
void rtcSyncNtpTick();
bool rtcIsOk();
bool rtcNtpIsSynced();
void setupSDLogger();
void loopSDLogger();
void sdLogEntry();
void sdServiceLog();
void sdStartLog();
void sdStopLog();
void setupOTA();
void loopOTA();
void setupWebAuth();
void setupWebDashboard();
void setupWebSettings();
void setupWebLogs();
void setupWebStorage();
void mvSimLoad();
void mvSimSetActive(bool on);
bool mvSimIsAvailable();
bool mvSimIsActive();
bool tnlDiIsActive();
float mvSimEffectivePercent();
uint16_t mvSimEffectiveRaw(uint16_t hardwareRaw);
bool mvSimTriggerStart(uint16_t hardwareMvRaw, uint16_t mvOnRaw);
bool mvSimTriggerEnd(bool ctrlRun, uint16_t hardwareMvRaw, uint16_t mvOnRaw);
bool mqttIsConnected();
bool mqttPublishRaw(const char* payload);
bool mqttPublishTopic(const char* topic, const char* payload);
const char* sdCurrentLogPath();
void forwardSetup();
void forwardTick();
void forwardNotifyNewReady();
void forwardOnAck(const char* filename, const char* transferId, const char* status, const char* message);
bool forwardIsWaitingAck();
void forwardOnMqttLost();

// --- Session (RAM-only selama Captive Portal aktif) ---
void clearWebSession() {
  sessionToken[0] = '\0';
  sessionStart = 0;
}

void generateSession() {
  snprintf(sessionToken, sizeof(sessionToken), "%08lx%08lx%08lx%08lx",
           (unsigned long)esp_random(), (unsigned long)esp_random(),
           (unsigned long)esp_random(), (unsigned long)esp_random());
  sessionStart = millis();
}

static bool tokenMatchesSession(const String& v) {
  if (v.length() == 0 || v.length() > 32) return false;
  if (!v.equals(sessionToken)) return false;
  sessionStart = millis();
  return true;
}

bool isSessionValid(AsyncWebServerRequest* req) {
  if (!portalIsActive() || sessionToken[0] == '\0') return false;
  if (millis() - sessionStart > SESSION_TIMEOUT_MS) {
    clearWebSession();
    return false;
  }
  if (req->hasHeader("Cookie")) {
    String c = req->header("Cookie");
    int i = c.indexOf("session=");
    if (i >= 0) {
      int start = i + 8;
      int end = c.indexOf(';', start);
      String v = (end > start) ? c.substring(start, end) : c.substring(start);
      v.trim();
      if (tokenMatchesSession(v)) return true;
    }
  }
  if (req->hasHeader("X-Session")) {
    if (tokenMatchesSession(req->header("X-Session"))) return true;
  }
  if (req->hasParam("t")) {
    if (tokenMatchesSession(req->getParam("t")->value())) return true;
  }
  return false;
}

void redirectToLogin(AsyncWebServerRequest* req) {
  req->redirect("/login");
}

const char* phaseName(RetortPhase p) {
  switch (p) {
    case PHASE_HEATING: return "HEATING";
    case PHASE_HOLDING: return "HOLDING";
    case PHASE_COOLING: return "COOLING";
    default:            return "IDLE";
  }
}

// Format P/S mirror TNL: "pattern-step" (contoh "2-01").
void tnlFormatPs(char* out, size_t outLen) {
  snprintf(out, outLen, "%u-%02u", (unsigned)state.pattern, (unsigned)state.step);
}

// ============================================================
//  Task logger: akuisisi Modbus + tulis SD, presisi 1 detik.
//  Prioritas lebih tinggi dari loop() Arduino, dipin ke core 1, jadi
//  walaupun loop() ke-block oleh mqtt.connect()/web, sampling tetap jalan.
// ============================================================
static void loggerTask(void* pv) {
  esp_task_wdt_add(NULL);
  TickType_t last = xTaskGetTickCount();
  const TickType_t period = pdMS_TO_TICKS(1000);
  for (;;) {
    // Satu baca RTC/I2C per detik — cache clock + ISO + ts.
    fillTimestampFromRtc(gLastClock, sizeof(gLastClock), gLastIso, sizeof(gLastIso));
    strncpy(gLastTs, gLastClock, sizeof(gLastTs) - 1);
    gLastTs[sizeof(gLastTs) - 1] = '\0';
#if USE_MODBUS
    loopModbus();      // 1x poll PV+SV (yields saat tunggu UART, tak busy-spin)
#endif
#if USE_SD
    sdServiceLog();    // tangani start/stop rekam + tulis 1 baris TXT
#endif
    esp_task_wdt_reset();
    vTaskDelayUntil(&last, period);  // jaga periode tepat 1000 ms
  }
}

void setup() {
  Serial.begin(115200);
  Serial.setTxTimeoutMs(0);
  delay(300);
  Serial.println(F("\n=== RetortLogger ==="));

  esp_reset_reason_t reason = esp_reset_reason();
  gResetReason = getResetReasonStr(reason);

  loadConfig();

  if (isWatchdogReset(reason)) {
    saveWatchdogPending(true);
    gBootEventPending = true;
  } else {
    gBootEventPending = loadWatchdogPending();
  }

  Serial.printf("Reset reason: %s%s\n", gResetReason,
                gBootEventPending ? " (watchdog event pending)" : "");

  // Turunkan clock CPU: 160 MHz cukup cepat untuk Modbus + MQTT + portal sesaat,
  // mengurangi panas & konsumsi daya ESP32-S3.
  setCpuFrequencyMhz(160);

  state.phase        = PHASE_IDLE;
  state.temperature  = 25.0f;
  state.setpoint     = 121.0f;
  state.pressure     = 1.013f;
  state.mv           = 0.0f;
  state.ctrlRun      = false;
  state.pattern      = 0;
  state.step         = 0;
  strncpy(state.totMs, "00:00", sizeof(state.totMs));
  strncpy(state.stpMs, "00:00", sizeof(state.stpMs));
  state.phaseStartMs = 0;
  state.wifiConnected = false;
  state.mqttConnected = false;
  state.sdReady       = false;
  state.logging       = false;

  mvSimLoad();
  forwardSetup();
  state.setpoint = cfg.targetTemp;

  // Daftarkan route web sekali saja; server.begin() TIDAK dipanggil saat boot.
  // WebServer + SoftAP + DNS hanya menyala setelah tombol BOOT (GPIO 0) ditekan.
  setupWebAuth();
  setupWebDashboard();
  setupWebSettings();
  setupWebLogs();
  setupWebStorage();

  setupWiFiAP();
  setupMQTT();

#if USE_RTC
  setupRTC();
#endif
#if USE_SD
  setupSDLogger();
#endif
#if USE_MODBUS
  setupModbus();
#endif
#if USE_FAKE_SENSOR
  setupRetortSim();
#endif
#if USE_OTA
  setupOTA();
#endif

  // Buat mutex SD & seed timestamp SEBELUM task logger jalan.
  gSdMutex = xSemaphoreCreateMutex();
  fillTimestampFromRtc(gLastClock, sizeof(gLastClock), gLastIso, sizeof(gLastIso));
  strncpy(gLastTs, gLastClock, sizeof(gLastTs) - 1);
  gLastTs[sizeof(gLastTs) - 1] = '\0';

  // Task logger di core 1, prioritas 3 (di atas loop Arduino = prioritas 1).
  // Stack 8 KB cukup untuk SD + snprintf.
  setupWatchdog();
  xTaskCreatePinnedToCore(loggerTask, "logger", 8192, NULL, 3, NULL, 1);

  Serial.println(F("=== Ready (mode normal STA — tahan BOOT 2 dtk untuk Captive Portal) ==="));
}

void loop() {
  esp_task_wdt_reset();

  if (gRestartReq && (long)(millis() - gRestartAtMs) >= 0) {
    gRestartReq = false;
    stopConfigPortal();
    delay(100);
    ESP.restart();
  }

  loopWiFiAP();
  loopMQTT();
#if USE_RTC
  loopRTC();
#endif
#if USE_FAKE_SENSOR
  loopRetortSim();
#endif
#if USE_OTA
  loopOTA();
#endif
  // Yield hemat CPU: 2 ms saat portal aktif (DNS responsif), 5 ms saat mode normal.
  vTaskDelay(pdMS_TO_TICKS(portalIsActive() ? 2 : 5));
}
