#include <Arduino.h>
#include <errno.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// EDIT THESE 3 SETTINGS. Use the PC's Wi-Fi IPv4 address, not localhost.
constexpr char WIFI_SSID[] = "x";
constexpr char WIFI_PASSWORD[] = "x";
// Server base URL, no trailing slash. http:// = PC on the same Wi-Fi (LAN, fastest);
// https:// = a Cloudflare tunnel URL.
constexpr char SERVER_BASE_URL[] = "http://YOUR-PC-IP:8080";

constexpr int UART_RX_PIN = 17;             // STM32 PA9 (USART1 TX) -> GPIO17
constexpr int UART_TX_PIN = 18;             // optional STM32 PA10 (USART1 RX)
constexpr uint32_t UART_BAUD = 115200;
constexpr size_t UART_LINE_CAPACITY = 256;
constexpr uint16_t MAX_WAVE_PER_UART_FRAME = 10;
constexpr uint16_t WAVE_QUEUE_CAPACITY = 512;     // ~5 seconds at 100 Hz
constexpr uint16_t MAX_WAVE_PER_HTTP_POST = 200;  // must be <= server WAVE_POST_MAX; larger batches beat slow tunnel latency
constexpr uint32_t WAVE_HTTP_INTERVAL_MS = 500;
constexpr uint32_t WAVE_FLUSH_AGE_MS = 700;

static char rxLine[UART_LINE_CAPACITY];
static size_t rxLen = 0;
static bool discardLongLine = false;
static uint32_t lastWifiTry = 0;
static uint32_t lastSummaryTry = 0;
static uint32_t lastWaveTry = 0;
static uint32_t lastWaveEnqueueMs = 0;
static uint32_t lastSequence = 0;
static bool receivedSummary = false;
static uint32_t lastWaveReceivedIndex = 0;
static bool receivedWave = false;
static uint32_t discardedWaveSamples = 0;

struct SensorReading {
  uint32_t seq;
  uint32_t uptimeMs;
  long tempMilliC;
  unsigned int ir;
  unsigned int red;
  long bpm10;
  long spo2Demo10;
  bool finger;
};

struct WaveSample {
  uint32_t index;
  uint16_t ir;
  uint16_t red;
};

static SensorReading pendingSummary{};
static bool hasSummary = false;
static WaveSample waveQueue[WAVE_QUEUE_CAPACITY];
static uint16_t waveHead = 0;
static uint16_t waveCount = 0;

static int hexNibble(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

static bool parseUnsigned(const char *str, uint32_t maxAllowed, uint32_t *value) {
  if (!str || !*str) return false;
  for (const char *p = str; *p; ++p) {
    if (*p < '0' || *p > '9') return false;
  }
  char *end = nullptr;
  errno = 0;
  unsigned long parsed = strtoul(str, &end, 10);
  if (errno == ERANGE || *end != '\0' || parsed > maxAllowed) return false;
  *value = (uint32_t)parsed;
  return true;
}

static void clearWaveQueue() {
  waveHead = 0;
  waveCount = 0;
}

static void enqueueWave(WaveSample sample) {
  if (waveCount == WAVE_QUEUE_CAPACITY) {
    waveHead = (uint16_t)((waveHead + 1U) % WAVE_QUEUE_CAPACITY);
    --waveCount;
    ++discardedWaveSamples;
  }
  waveQueue[(waveHead + waveCount) % WAVE_QUEUE_CAPACITY] = sample;
  ++waveCount;
  lastWaveEnqueueMs = millis();
}

static WaveSample waveAt(uint16_t offset) {
  return waveQueue[(waveHead + offset) % WAVE_QUEUE_CAPACITY];
}

static void dropWave(uint16_t count) {
  if (count > waveCount) count = waveCount;
  waveHead = (uint16_t)((waveHead + count) % WAVE_QUEUE_CAPACITY);
  waveCount -= count;
}

static void handleWavePayload(char *payload) {
  // Payload: W,<first sample index>,<count>,<IR0>,<RED0>,...
  char *save = nullptr;
  char *token = strtok_r(payload, ",", &save);
  if (!token || strcmp(token, "W") != 0) return;
  token = strtok_r(nullptr, ",", &save);
  uint32_t first = 0;
  if (!parseUnsigned(token, UINT32_MAX, &first)) return;
  token = strtok_r(nullptr, ",", &save);
  uint32_t count = 0;
  if (!parseUnsigned(token, MAX_WAVE_PER_UART_FRAME, &count) || count == 0) return;

  // Validate the WHOLE packet before changing the queue.
  WaveSample batch[MAX_WAVE_PER_UART_FRAME];
  for (uint32_t i = 0; i < count; ++i) {
    uint32_t ir = 0, red = 0;
    token = strtok_r(nullptr, ",", &save);
    if (!parseUnsigned(token, 65535U, &ir)) return;
    token = strtok_r(nullptr, ",", &save);
    if (!parseUnsigned(token, 65535U, &red)) return;
    batch[i] = {first + i, (uint16_t)ir, (uint16_t)red};
  }
  if (strtok_r(nullptr, ",", &save) != nullptr) return;

  if (receivedWave && first != lastWaveReceivedIndex + 1U) {
    Serial.printf("UART WAVE gap/restart: expected=%lu got=%lu\n",
                  (unsigned long)(lastWaveReceivedIndex + 1U),
                  (unsigned long)first);
    if (first <= lastWaveReceivedIndex) {
      // STM32 reboot or out-of-order packet. Don't mix two sessions.
      clearWaveQueue();
    }
  }
  receivedWave = true;
  lastWaveReceivedIndex = first + count - 1U;
  for (uint32_t i = 0; i < count; ++i) enqueueWave(batch[i]);
}

static void handleSummaryPayload(const char *payload) {
  unsigned int version = 0, ir = 0, red = 0, finger = 0;
  unsigned long seq = 0, uptime = 0;
  long temp = 0, bpm10 = 0, spo2demo10 = 0;
  char extra = '\0';
  int fields = sscanf(payload, "%u,%lu,%lu,%ld,%u,%u,%ld,%ld,%u%c",
                      &version, &seq, &uptime, &temp, &ir, &red,
                      &bpm10, &spo2demo10, &finger, &extra);
  if (fields != 9 || version != 1 || finger > 1) {
    Serial.println("Bad UART summary frame");
    return;
  }
  if (receivedSummary && (uint32_t)seq != lastSequence + 1U) {
    Serial.printf("UART summary sequence jump: %lu -> %lu\n",
                  (unsigned long)lastSequence, seq);
  }
  receivedSummary = true;
  lastSequence = (uint32_t)seq;
  pendingSummary = {(uint32_t)seq, (uint32_t)uptime, temp, ir, red,
                    bpm10, spo2demo10, finger == 1};
  hasSummary = true;
}

static void handleUartFrame(const char *frame) {
  if (frame[0] != '@') return;
  const char *star = strrchr(frame, '*');
  if (!star || strlen(star) != 3U) return;
  const int high = hexNibble(star[1]);
  const int low = hexNibble(star[2]);
  if (high < 0 || low < 0) return;
  uint8_t checksum = 0U;
  for (const char *p = frame + 1; p < star; ++p) checksum ^= (uint8_t)*p;
  if (checksum != (uint8_t)((high << 4) | low)) {
    Serial.println("Bad UART checksum");
    return;
  }

  char payload[UART_LINE_CAPACITY];
  size_t n = (size_t)(star - frame - 1);
  if (n >= sizeof(payload)) return;
  memcpy(payload, frame + 1, n);
  payload[n] = '\0';
  if (strncmp(payload, "W,", 2) == 0) handleWavePayload(payload);
  else handleSummaryPayload(payload); // unchanged Stage 2 @1 summary format
}

static void readUart() {
  while (Serial1.available() > 0) {
    int value = Serial1.read();
    if (value < 0) break;
    char c = (char)value;
    if (c == '\r') continue;
    if (c == '\n') {
      if (!discardLongLine && rxLen != 0U) {
        rxLine[rxLen] = '\0';
        handleUartFrame(rxLine);
      }
      rxLen = 0;
      discardLongLine = false;
    } else if (!discardLongLine) {
      if (rxLen + 1 < UART_LINE_CAPACITY) rxLine[rxLen++] = c;
      else {
        discardLongLine = true;
        Serial.println("UART frame too long; discarded");
      }
    }
  }
}

static String buildSummaryJson(const SensorReading &r) {
  String body;
  body.reserve(230);
  body += "{\"device_id\":\"stm32-01\"";
  body += ",\"sequence\":" + String(r.seq);
  body += ",\"stm32_ms\":" + String(r.uptimeMs);
  body += ",\"temperature_c\":";
  body += (r.tempMilliC == -999999L) ? "null" : String(r.tempMilliC / 1000.0f, 3);
  body += ",\"ir\":" + String(r.ir);
  body += ",\"red\":" + String(r.red);
  body += ",\"bpm\":";
  body += (r.bpm10 < 0) ? "null" : String(r.bpm10 / 10.0f, 1);
  body += ",\"spo2_demo\":";
  body += (r.spo2Demo10 < 0) ? "null" : String(r.spo2Demo10 / 10.0f, 1);
  body += ",\"finger_detected\":";
  body += r.finger ? "true" : "false";
  body += "}";
  return body;
}

// A bounded HTTP POST; returns HTTP response code (negative on transport error).
static int httpPostJson(const String &path, const String &body, String *response = nullptr) {
  // The client follows SERVER_BASE_URL: http:// uses a plain socket (LAN), https://
  // uses one kept-alive TLS session (a fresh handshake per POST took 1-2 s and made
  // the waveform queue drop samples).
  static WiFiClient plainClient;
  static WiFiClientSecure tlsClient;
  static bool tlsReady = false;
  const bool useTls = strncmp(SERVER_BASE_URL, "https://", 8) == 0;
  WiFiClient &client = useTls ? static_cast<WiFiClient &>(tlsClient) : plainClient;
  if (useTls && !tlsReady) {
    tlsClient.setInsecure();  // lab use: skip certificate validation
    tlsReady = true;
  }
  HTTPClient http;
  http.setReuse(true);
  http.setTimeout(useTls ? 4000 : 1200);  // internet HTTPS needs more than the LAN
  String url = String(SERVER_BASE_URL) + path;
  if (!http.begin(client, url)) return -1;
  http.addHeader("Content-Type", "application/json");
  int status = http.POST(body);
  if (response && status >= 200 && status < 300) *response = http.getString();
  http.end();
  if (status < 0) client.stop();  // drop a broken connection so the next POST reconnects
  return status;
}

// Dashboard -> STM32 buzzer command: '@B,<0|1>*XX\n' (same XOR envelope as the
// STM32 frames). The STM32 turns the buzzer off by itself if it stops hearing
// this, so it is repeated while on.
constexpr uint32_t BUZZER_REPEAT_MS = 500;
static bool buzzerWanted = false;
static bool buzzerSentState = false;
static uint32_t buzzerLastSendMs = 0;

static void sendBuzzerCommand() {
  const uint32_t now = millis();
  const bool changed = buzzerWanted != buzzerSentState;
  if (!changed && !(buzzerWanted && now - buzzerLastSendMs >= BUZZER_REPEAT_MS)) return;
  char payload[8];
  snprintf(payload, sizeof(payload), "B,%d", buzzerWanted ? 1 : 0);
  uint8_t checksum = 0U;
  for (const char *p = payload; *p; ++p) checksum ^= (uint8_t)*p;
  Serial1.printf("@%s*%02X\n", payload, (unsigned)checksum);
  buzzerSentState = buzzerWanted;
  buzzerLastSendMs = now;
  if (changed) Serial.printf("Buzzer command: %s\n", buzzerWanted ? "ON" : "OFF");
}

static void postSummary() {
  if (!hasSummary || WiFi.status() != WL_CONNECTED) return;
  uint32_t now = millis();
  if (lastSummaryTry != 0U && now - lastSummaryTry < 2000U) return;  // server marks the device stale after 5 s
  lastSummaryTry = now;
  SensorReading sending = pendingSummary;
  String response;
  int status = httpPostJson("/api/telemetry", buildSummaryJson(sending), &response);
  Serial.printf("POST seq=%lu status=%d\n", (unsigned long)sending.seq, status);
  if (status >= 200 && status < 300) buzzerWanted = response.indexOf("\"buzzer\":true") >= 0;
  else buzzerWanted = false;
  if (status >= 200 && status < 300 && hasSummary && pendingSummary.seq == sending.seq)
    hasSummary = false;
}

static void postWave() {
  if (waveCount == 0 || WiFi.status() != WL_CONNECTED) return;
  uint32_t now = millis();
  if (lastWaveTry != 0U && now - lastWaveTry < WAVE_HTTP_INTERVAL_MS) return;
  // Post a regular batch, or flush a small partial batch after ~700 ms.
  if (waveCount < 40U && now - lastWaveEnqueueMs < WAVE_FLUSH_AGE_MS) return;
  lastWaveTry = now;

  // A POST must contain a contiguous run of sample indices.
  uint16_t n = waveCount < MAX_WAVE_PER_HTTP_POST ? waveCount : MAX_WAVE_PER_HTTP_POST;
  uint32_t first = waveAt(0).index;
  for (uint16_t i = 1U; i < n; ++i) {
    if (waveAt(i).index != first + i) { n = i; break; }
  }
  String body;
  body.reserve((size_t)n * 15U + 140U);
  body += "{\"device_id\":\"stm32-01\",\"first_sample_index\":";
  body += String(first);
  body += ",\"sample_rate_hz\":100,\"samples\":[";
  for (uint16_t i = 0; i < n; ++i) {
    WaveSample sample = waveAt(i);
    if (i > 0) body += ',';
    body += '[';
    body += String(sample.ir);
    body += ',';
    body += String(sample.red);
    body += ']';
  }
  body += "]}";

  int status = httpPostJson("/api/waveform", body);
  Serial.printf("WAVE index=%lu count=%u status=%d queue=%u dropped=%lu\n",
                (unsigned long)first, (unsigned)n, status,
                (unsigned)waveCount, (unsigned long)discardedWaveSamples);
  if (status >= 200 && status < 300) {
    dropWave(n);
  } else {
    // Avoid retrying the same unreachable server continuously.
    lastWaveTry = millis() + 1500U - WAVE_HTTP_INTERVAL_MS;
  }
}

void setup() {
  Serial.begin(115200);
  // UART receive data must survive brief blocking HTTP requests.
  Serial1.setRxBufferSize(8192);
  Serial1.begin(UART_BAUD, SERIAL_8N1, UART_RX_PIN, UART_TX_PIN);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.println("Stage 5: STM32 UART waveform + HTTP uploader");
}

static const char *wifiStatusName(wl_status_t s) {
  switch (s) {
    case WL_IDLE_STATUS: return "connecting";
    case WL_NO_SSID_AVAIL: return "NO_SSID (network not found / not 2.4GHz)";
    case WL_CONNECTED: return "connected";
    case WL_CONNECT_FAILED: return "CONNECT_FAILED (wrong password?)";
    case WL_CONNECTION_LOST: return "connection lost";
    case WL_DISCONNECTED: return "disconnected";
    default: return "other";
  }
}

// TEMPORARY DIAGNOSTIC: shows Wi-Fi state every 3 s so a silent monitor
// still proves the sketch is running. Remove once Wi-Fi works.
static void printWifiStatus() {
  static uint32_t lastPrint = 0;
  const uint32_t now = millis();
  if (now - lastPrint < 3000U) return;
  lastPrint = now;
  const wl_status_t s = WiFi.status();
  Serial.printf("[%lus] WiFi: %s", (unsigned long)(now / 1000U), wifiStatusName(s));
  if (s == WL_CONNECTED) {
    Serial.printf("  ip=%s rssi=%d", WiFi.localIP().toString().c_str(), (int)WiFi.RSSI());
  }
  Serial.printf("  uart_rx_seen=%s\n", receivedSummary ? "yes" : "no");
}

void loop() {
  printWifiStatus();
  readUart();
  if (WiFi.status() != WL_CONNECTED && millis() - lastWifiTry >= 5000U) {
    lastWifiTry = millis();
    WiFi.reconnect();
  }

  // Drain the UART between the two HTTP requests where possible.
  postSummary();
  sendBuzzerCommand();
  readUart();
  postWave();
  sendBuzzerCommand();
  readUart();
}
