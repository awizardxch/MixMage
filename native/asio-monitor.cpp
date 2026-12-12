// Mixmage ASIO monitor.
//
// Chromium (and so Electron) plays and records through Windows' shared audio path, which adds tens of
// milliseconds between an input and the speakers. ASIO drivers skip that path. This helper opens one
// ASIO driver and plays chosen inputs to chosen outputs inside the driver's own buffer callback, so
// monitoring costs only the driver's buffer (a few ms). Mixmage keeps recording through Chromium.
//
//   mixmage-asio.exe --list                      one JSON line: the installed ASIO drivers
//   mixmage-asio.exe --driver "UMC ASIO Driver"  opens it; answers {"ready":...} or {"error":...}
//       [--play PIPE]   also plays Mixmage's own sound (pads, decks, click) read from a local pipe:
//                       packets of a 16-byte "MXL1" header (rate, frames, channels; u32 LE) and
//                       float32 samples, interleaved, held in a short buffer that follows the drift
//                       between Chromium's clock and the driver's
//
// While open it reads commands on stdin, one per line:
//   gain <in> <out> <0..2>   how much of input <in> plays on output <out> (0-based ASIO channels)
//   mute                     every gain to 0
//   panel                    open the driver's control panel (buffer size and so on)
//   play <out>               play Mixmage's sound on outputs <out>, <out>+1 (-1: off)
//   playgain <0..2>          its level
//   probe <0|1>              report when a click in it reaches the outputs ({"hit": wall ms})
//   quit                     close (stdin closing does the same)
// and reports on stdout, one JSON object per line: ready, error, reset, levels, closed.
//
// The ASIO interface is declared here (the binary ABI of IASIO and its structures), so no SDK is needed
// to build. ASIO is a trademark of Steinberg Media Technologies GmbH.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <objbase.h>
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

typedef long ASIOBool;
typedef long ASIOError;
typedef double ASIOSampleRate;
typedef long ASIOSampleType;
struct ASIOSamples { unsigned long hi, lo; };
struct ASIOTimeStamp { unsigned long hi, lo; };
struct ASIOClockSource { long index; long associatedChannel; long associatedGroup; ASIOBool isCurrentSource; char name[32]; };
struct ASIOChannelInfo { long channel; ASIOBool isInput; ASIOBool isActive; long channelGroup; ASIOSampleType type; char name[32]; };
struct ASIOBufferInfo { ASIOBool isInput; long channelNum; void *buffers[2]; };
struct ASIOTime;
struct ASIOCallbacks {
  void (*bufferSwitch)(long doubleBufferIndex, ASIOBool directProcess);
  void (*sampleRateDidChange)(ASIOSampleRate sRate);
  long (*asioMessage)(long selector, long value, void *message, double *opt);
  ASIOTime *(*bufferSwitchTimeInfo)(ASIOTime *params, long doubleBufferIndex, ASIOBool directProcess);
};

struct IASIO : public IUnknown {
  virtual ASIOBool init(void *sysHandle) = 0;
  virtual void getDriverName(char *name) = 0;
  virtual long getDriverVersion() = 0;
  virtual void getErrorMessage(char *string) = 0;
  virtual ASIOError start() = 0;
  virtual ASIOError stop() = 0;
  virtual ASIOError getChannels(long *numInputChannels, long *numOutputChannels) = 0;
  virtual ASIOError getLatencies(long *inputLatency, long *outputLatency) = 0;
  virtual ASIOError getBufferSize(long *minSize, long *maxSize, long *preferredSize, long *granularity) = 0;
  virtual ASIOError canSampleRate(ASIOSampleRate sampleRate) = 0;
  virtual ASIOError getSampleRate(ASIOSampleRate *sampleRate) = 0;
  virtual ASIOError setSampleRate(ASIOSampleRate sampleRate) = 0;
  virtual ASIOError getClockSources(ASIOClockSource *clocks, long *numSources) = 0;
  virtual ASIOError setClockSource(long reference) = 0;
  virtual ASIOError getSamplePosition(ASIOSamples *sPos, ASIOTimeStamp *tStamp) = 0;
  virtual ASIOError getChannelInfo(ASIOChannelInfo *info) = 0;
  virtual ASIOError createBuffers(ASIOBufferInfo *bufferInfos, long numChannels, long bufferSize, ASIOCallbacks *callbacks) = 0;
  virtual ASIOError disposeBuffers() = 0;
  virtual ASIOError controlPanel() = 0;
  virtual ASIOError future(long selector, void *opt) = 0;
  virtual ASIOError outputReady() = 0;
};

static const ASIOError ASE_OK = 0;

// ---------- output ----------
static CRITICAL_SECTION outLock;

static std::string utf8(const char *ansi) {
  wchar_t w[256];
  int n = MultiByteToWideChar(CP_ACP, 0, ansi, -1, w, 256);
  if (n <= 0) return "";
  char u[768];
  int m = WideCharToMultiByte(CP_UTF8, 0, w, -1, u, sizeof u, nullptr, nullptr);
  return m > 0 ? std::string(u) : std::string();
}

static std::string jstr(const std::string &s) {
  std::string o = "\"";
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { o += '\\'; o += (char)c; }
    else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o += b; }
    else o += (char)c;
  }
  return o + "\"";
}

static void emit(const std::string &line) {
  EnterCriticalSection(&outLock);
  fputs(line.c_str(), stdout);
  fputc('\n', stdout);
  fflush(stdout);
  LeaveCriticalSection(&outLock);
}

// ---------- driver list ----------
struct DriverEntry { std::string name; CLSID clsid; };

static std::vector<DriverEntry> listDrivers() {
  std::vector<DriverEntry> list;
  HKEY root;
  if (RegOpenKeyExA(HKEY_LOCAL_MACHINE, "SOFTWARE\\ASIO", 0, KEY_READ, &root) != ERROR_SUCCESS) return list;
  char name[256];
  for (DWORD i = 0;; i++) {
    DWORD len = sizeof name;
    if (RegEnumKeyExA(root, i, name, &len, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) break;
    HKEY k;
    if (RegOpenKeyExA(root, name, 0, KEY_READ, &k) != ERROR_SUCCESS) continue;
    char clsid[128];
    DWORD cl = sizeof clsid, type = 0;
    if (RegQueryValueExA(k, "CLSID", nullptr, &type, (BYTE *)clsid, &cl) == ERROR_SUCCESS && type == REG_SZ) {
      wchar_t w[128];
      MultiByteToWideChar(CP_ACP, 0, clsid, -1, w, 128);
      DriverEntry d;
      d.name = utf8(name);
      if (CLSIDFromString(w, &d.clsid) == NOERROR) list.push_back(d);
    }
    RegCloseKey(k);
  }
  RegCloseKey(root);
  return list;
}

// ---------- engine ----------
static const int MAXCH = 32;
static IASIO *drv = nullptr;
static long nIn = 0, nOut = 0, bufSize = 0;
static std::vector<ASIOBufferInfo> bufs;
static std::vector<ASIOChannelInfo> infos;
static bool postOutputReady = false;
static std::atomic<float> target[MAXCH][MAXCH];  // [in][out]
static float current[MAXCH][MAXCH];
static std::atomic<float> peak[MAXCH];
static std::vector<float> inF[MAXCH];
static DWORD mainThread = 0;

// ---------- Mixmage's own sound ----------
static const long RING = 1 << 16;                 // frames, stereo
static float ringBuf[RING * 2];
static std::atomic<uint64_t> ringW{0};            // written by the pipe reader
static double ringR = 0;                          // read position: the callback's own
static std::atomic<int> playOut{-1};
static std::atomic<float> playGain{1.0f};
static std::atomic<double> srcRate{48000};
static double asioRate = 48000;
static long outLatFrames = 0;
static bool playing = false;
static double playTarget = 768, playAvg = 0, playLow = 1e9;
static long playUnder = 0, lastUnder = 0, playTick = 0;
static std::atomic<float> repFill{0}, repTarget{0}, repLow{0};
static std::atomic<long> repUnder{0};
static std::atomic<bool> probeOn{false};
static std::atomic<double> probeHit{0};
static double probeLast = 0;
static float playL[4096], playR[4096];

static double wallMs() {
  FILETIME ft;
  GetSystemTimePreciseAsFileTime(&ft);
  ULARGE_INTEGER u;
  u.LowPart = ft.dwLowDateTime;
  u.HighPart = ft.dwHighDateTime;
  return (u.QuadPart - 116444736000000000ULL) / 10000.0;
}

static void readPlay(std::string name) {
  std::vector<unsigned char> buf;
  unsigned char tmp[32768];
  for (;;) {
    HANDLE h = CreateFileA(name.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) { Sleep(200); continue; }
    buf.clear();
    DWORD got = 0;
    while (ReadFile(h, tmp, sizeof tmp, &got, nullptr) && got) {
      buf.insert(buf.end(), tmp, tmp + got);
      size_t off = 0;
      while (buf.size() - off >= 16) {
        if (memcmp(&buf[off], "MXL1", 4)) { off = buf.size(); break; }
        uint32_t rate, frames, ch;
        memcpy(&rate, &buf[off + 4], 4);
        memcpy(&frames, &buf[off + 8], 4);
        memcpy(&ch, &buf[off + 12], 4);
        if (!ch) { off = buf.size(); break; }
        size_t len = 16 + (size_t)frames * ch * 4;
        if (buf.size() - off < len) break;
        srcRate.store(rate);
        const unsigned char *s = &buf[off + 16];
        uint64_t w = ringW.load(std::memory_order_relaxed);
        for (uint32_t i = 0; i < frames; i++) {
          float l, r;
          memcpy(&l, s + (size_t)i * ch * 4, 4);
          if (ch > 1) memcpy(&r, s + ((size_t)i * ch + 1) * 4, 4); else r = l;
          size_t k = (size_t)((w + i) & (RING - 1));
          ringBuf[k * 2] = l;
          ringBuf[k * 2 + 1] = r;
        }
        ringW.store(w + frames, std::memory_order_release);
        off += len;
      }
      buf.erase(buf.begin(), buf.begin() + off);
    }
    CloseHandle(h);
  }
}

// Fills playL/playR with the next n frames of Mixmage's sound; false while there is none to play.
static bool pullPlay(long n) {
  const double w = (double)ringW.load(std::memory_order_acquire);
  double fill = w - ringR;
  if (fill > RING / 2) { ringR = w - playTarget; fill = playTarget; }  // fell far behind: catch up
  if (!playing) {
    if (fill < playTarget) return false;
    playing = true;
    playAvg = fill;
  }
  playLow = std::min(playLow, fill);
  playAvg += (fill - playAvg) * 0.003;
  // Steer the read speed by up to 0.3% so the buffer stays near its target: it follows the drift
  // between Chromium's audio clock and the driver's without dropping or repeating anything.
  const double err = (playAvg - playTarget) / playTarget;
  const double ratio = srcRate.load() / asioRate * (1 + std::clamp(err * 0.004, -0.003, 0.003));
  for (long i = 0; i < n; i++) {
    if (w - ringR < 2) { playL[i] = playR[i] = 0; continue; }
    const double fl = floor(ringR);
    const float f = (float)(ringR - fl);
    const uint64_t p = (uint64_t)fl;
    const size_t a = (size_t)(p & (RING - 1)), b = (size_t)((p + 1) & (RING - 1));
    playL[i] = ringBuf[a * 2] + (ringBuf[b * 2] - ringBuf[a * 2]) * f;
    playR[i] = ringBuf[a * 2 + 1] + (ringBuf[b * 2 + 1] - ringBuf[a * 2 + 1]) * f;
    ringR += ratio;
  }
  if (w - ringR < 2) { playing = false; playUnder++; playTarget = std::min(4800.0, playTarget + 128); }  // ran dry: more margin
  // Once a second: a steady second with room to spare gives margin back.
  if ((playTick += n) >= (long)asioRate) {
    if (playUnder == lastUnder && playLow > 256) playTarget = std::max(256.0, playTarget - std::min(128.0, (playLow - 160) / 2));
    lastUnder = playUnder;
    repFill.store((float)playAvg); repTarget.store((float)playTarget); repLow.store((float)playLow); repUnder.store(playUnder);
    playTick = 0;
    playLow = 1e9;
  }
  return true;
}
static const UINT WM_PANEL = WM_APP + 1, WM_RESET = WM_APP + 2;

static float readSample(ASIOSampleType t, const void *b, long i) {
  const unsigned char *p = (const unsigned char *)b;
  switch (t) {
    case 16: return ((const int16_t *)b)[i] / 32768.0f;
    case 17: { const unsigned char *q = p + i * 3; int v = (q[0] | (q[1] << 8) | (q[2] << 16)); if (v & 0x800000) v |= ~0xffffff; return v / 8388608.0f; }
    case 18: return (float)(((const int32_t *)b)[i] / 2147483648.0);
    case 19: return ((const float *)b)[i];
    case 20: return (float)((const double *)b)[i];
    case 24: return ((const int32_t *)b)[i] / 32768.0f;
    case 25: return ((const int32_t *)b)[i] / 131072.0f;
    case 26: return ((const int32_t *)b)[i] / 524288.0f;
    case 27: return ((const int32_t *)b)[i] / 8388608.0f;
  }
  return 0;
}

static void writeSample(ASIOSampleType t, void *b, long i, float v) {
  if (v > 1) v = 1; else if (v < -1) v = -1;
  unsigned char *p = (unsigned char *)b;
  switch (t) {
    case 16: ((int16_t *)b)[i] = (int16_t)lrintf(v * 32767.0f); break;
    case 17: { int x = (int)lrint(v * 8388607.0); unsigned char *q = p + i * 3; q[0] = x & 0xff; q[1] = (x >> 8) & 0xff; q[2] = (x >> 16) & 0xff; break; }
    case 18: ((int32_t *)b)[i] = (int32_t)llrint(v * 2147483647.0); break;
    case 19: ((float *)b)[i] = v; break;
    case 20: ((double *)b)[i] = v; break;
    case 24: ((int32_t *)b)[i] = (int32_t)lrintf(v * 32767.0f); break;
    case 25: ((int32_t *)b)[i] = (int32_t)lrintf(v * 131071.0f); break;
    case 26: ((int32_t *)b)[i] = (int32_t)lrintf(v * 524287.0f); break;
    case 27: ((int32_t *)b)[i] = (int32_t)lrint(v * 8388607.0); break;
  }
}

static void bufferSwitch(long idx, ASIOBool) {
  const long n = bufSize;
  const int po = playOut.load(std::memory_order_relaxed);
  const bool havePlay = po >= 0 && pullPlay(n);
  const float pg = playGain.load(std::memory_order_relaxed);
  if (havePlay && probeOn.load(std::memory_order_relaxed)) {
    const double now = wallMs();
    for (long i = 0; i < n; i++) if (fabsf(playL[i]) > 0.5f && now - probeLast > 200) {
      probeLast = now;
      probeHit.store(now + (i + outLatFrames) * 1000.0 / asioRate);
      break;
    }
  }
  const float step = 1.0f / n;
  for (long c = 0; c < nIn; c++) {
    const void *src = bufs[c].buffers[idx];
    ASIOSampleType t = infos[c].type;
    float *d = inF[c].data(), pk = 0;
    for (long i = 0; i < n; i++) { d[i] = readSample(t, src, i); float a = fabsf(d[i]); if (a > pk) pk = a; }
    if (pk > peak[c].load(std::memory_order_relaxed)) peak[c].store(pk, std::memory_order_relaxed);
  }
  for (long o = 0; o < nOut; o++) {
    void *dst = bufs[nIn + o].buffers[idx];
    ASIOSampleType t = infos[nIn + o].type;
    // Gains glide over one buffer, so turning a monitor on or off does not click.
    float g0[MAXCH], dg[MAXCH];
    bool any = false;
    for (long c = 0; c < nIn; c++) {
      float g1 = target[c][o].load(std::memory_order_relaxed);
      g0[c] = current[c][o];
      dg[c] = (g1 - g0[c]) * step;
      current[c][o] = g1;
      if (g0[c] != 0 || g1 != 0) any = true;
    }
    for (long i = 0; i < n; i++) {
      float acc = 0;
      if (any) for (long c = 0; c < nIn; c++) if (g0[c] != 0 || dg[c] != 0) acc += inF[c][i] * (g0[c] + dg[c] * i);
      if (havePlay && (o == po || o == po + 1)) acc += (o == po ? playL[i] : playR[i]) * pg;
      writeSample(t, dst, i, acc);
    }
  }
  if (postOutputReady) drv->outputReady();
}

static ASIOTime *bufferSwitchTimeInfo(ASIOTime *params, long idx, ASIOBool direct) {
  bufferSwitch(idx, direct);
  return params;
}

static void sampleRateDidChange(ASIOSampleRate) { PostThreadMessage(mainThread, WM_RESET, 0, 0); }

static long asioMessage(long selector, long value, void *, double *) {
  switch (selector) {
    case 1: return (value >= 2 && value <= 6) ? 1 : 0;  // selector supported: engine version, reset, buffer size, resync, latencies
    case 2: return 2;                                    // engine version
    case 3: case 4: PostThreadMessage(mainThread, WM_RESET, 0, 0); return 1;  // reset request, buffer size change
    case 5: return 1;                                    // resync
    case 6: PostThreadMessage(mainThread, WM_RESET, 0, 0); return 1;  // latencies changed: report them again
    case 7: return 0;                                    // no time info: plain bufferSwitch
  }
  return 0;
}

static ASIOCallbacks callbacks = { bufferSwitch, sampleRateDidChange, asioMessage, bufferSwitchTimeInfo };

static void closeDriver() {
  if (!drv) return;
  drv->stop();
  drv->disposeBuffers();
  drv->Release();
  drv = nullptr;
}

static std::string chanList(long from, long count) {
  std::string s = "[";
  for (long c = 0; c < count; c++) { if (c) s += ","; s += jstr(utf8(infos[from + c].name)); }
  return s + "]";
}

static bool openDriver(const DriverEntry &d, HWND hwnd, long wantBuffer) {
  if (CoCreateInstance(d.clsid, nullptr, CLSCTX_INPROC_SERVER, d.clsid, (void **)&drv) != S_OK || !drv) {
    drv = nullptr;
    emit("{\"error\":" + jstr("Could not load the driver " + d.name) + "}");
    return false;
  }
  if (!drv->init(hwnd)) {
    char msg[128] = "";
    drv->getErrorMessage(msg);
    drv->Release();
    drv = nullptr;
    emit("{\"error\":" + jstr(d.name + ": " + (msg[0] ? utf8(msg) : std::string("the driver would not start")) + " (is another program, such as a DAW, using it?)") + "}");
    return false;
  }
  long ins = 0, outs = 0;
  drv->getChannels(&ins, &outs);
  nIn = ins < MAXCH ? ins : MAXCH;
  nOut = outs < MAXCH ? outs : MAXCH;
  long mn = 0, mx = 0, pref = 0, gran = 0;
  drv->getBufferSize(&mn, &mx, &pref, &gran);
  bufSize = pref;
  if (wantBuffer > 0) bufSize = wantBuffer < mn ? mn : wantBuffer > mx ? mx : wantBuffer;
  if (bufSize > 4096) bufSize = 4096;
  ASIOSampleRate rate = 0;
  drv->getSampleRate(&rate);
  bufs.assign(nIn + nOut, ASIOBufferInfo());
  infos.assign(nIn + nOut, ASIOChannelInfo());
  for (long c = 0; c < nIn + nOut; c++) {
    bufs[c].isInput = c < nIn;
    bufs[c].channelNum = c < nIn ? c : c - nIn;
    infos[c].channel = bufs[c].channelNum;
    infos[c].isInput = bufs[c].isInput;
    drv->getChannelInfo(&infos[c]);
  }
  if (drv->createBuffers(bufs.data(), nIn + nOut, bufSize, &callbacks) != ASE_OK) {
    drv->Release();
    drv = nullptr;
    emit("{\"error\":" + jstr(d.name + ": could not make audio buffers") + "}");
    return false;
  }
  for (long c = 0; c < nIn; c++) inF[c].assign(bufSize, 0.0f);
  for (long c = 0; c < nIn + nOut; c++) {
    ASIOSampleType t = infos[c].type;
    if (!((t >= 16 && t <= 20) || (t >= 24 && t <= 27))) {
      closeDriver();
      emit("{\"error\":" + jstr(d.name + ": unsupported sample format " + std::to_string(t)) + "}");
      return false;
    }
  }
  long inLat = 0, outLat = 0;
  drv->getLatencies(&inLat, &outLat);
  asioRate = rate > 0 ? rate : 48000;
  outLatFrames = outLat;
  playing = false;
  postOutputReady = drv->outputReady() == ASE_OK;
  if (drv->start() != ASE_OK) {
    closeDriver();
    emit("{\"error\":" + jstr(d.name + ": could not start") + "}");
    return false;
  }
  char head[256];
  snprintf(head, sizeof head, "{\"ready\":true,\"rate\":%.0f,\"buffer\":%ld,\"minBuffer\":%ld,\"maxBuffer\":%ld,\"inLatency\":%ld,\"outLatency\":%ld,\"driver\":",
           rate, bufSize, mn, mx, inLat, outLat);
  emit(std::string(head) + jstr(d.name) + ",\"inputs\":" + chanList(0, nIn) + ",\"outputs\":" + chanList(nIn, nOut) + "}");
  return true;
}

static void readCommands() {
  char line[256];
  while (fgets(line, sizeof line, stdin)) {
    int i, o;
    float g;
    if (sscanf(line, "gain %d %d %f", &i, &o, &g) == 3) {
      if (i >= 0 && i < MAXCH && o >= 0 && o < MAXCH) target[i][o].store(g < 0 ? 0 : g > 2 ? 2 : g);
    } else if (sscanf(line, "playgain %f", &g) == 1) {
      playGain.store(g < 0 ? 0 : g > 2 ? 2 : g);
    } else if (sscanf(line, "play %d", &i) == 1) {
      playOut.store(i);
    } else if (sscanf(line, "probe %d", &i) == 1) {
      probeOn.store(i != 0);
    } else if (!strncmp(line, "mute", 4)) {
      for (auto &r : target) for (auto &x : r) x.store(0);
    } else if (!strncmp(line, "panel", 5)) {
      PostThreadMessage(mainThread, WM_PANEL, 0, 0);
    } else if (!strncmp(line, "quit", 4)) {
      break;
    }
  }
  PostThreadMessage(mainThread, WM_QUIT, 0, 0);
}

int main(int argc, char **argv) {
  InitializeCriticalSection(&outLock);
  CoInitialize(nullptr);
  std::string want, playPipe;
  long wantBuffer = 0;
  for (int a = 1; a < argc; a++) {
    if (!strcmp(argv[a], "--list")) {
      std::string s = "{\"drivers\":[";
      bool first = true;
      for (auto &d : listDrivers()) { if (!first) s += ","; first = false; s += jstr(d.name); }
      emit(s + "]}");
      return 0;
    }
    if (!strcmp(argv[a], "--driver") && a + 1 < argc) want = argv[++a];
    else if (!strcmp(argv[a], "--buffer") && a + 1 < argc) wantBuffer = atol(argv[++a]);
    else if (!strcmp(argv[a], "--play") && a + 1 < argc) playPipe = argv[++a];
  }
  if (want.empty()) { emit("{\"error\":\"usage: mixmage-asio --list | --driver NAME [--buffer N]\"}"); return 1; }
  const DriverEntry *pick = nullptr;
  auto drivers = listDrivers();
  for (auto &d : drivers) if (d.name == want) pick = &d;
  if (!pick) { emit("{\"error\":" + jstr("No ASIO driver named " + want) + "}"); return 1; }

  for (auto &r : target) for (auto &x : r) x.store(0);
  for (auto &p : peak) p.store(0);
  memset(current, 0, sizeof current);
  mainThread = GetCurrentThreadId();
  SetPriorityClass(GetCurrentProcess(), HIGH_PRIORITY_CLASS);
  // Some drivers want a window to attach to; a hidden one does.
  HWND hwnd = CreateWindowExA(0, "STATIC", "Mixmage ASIO", 0, 0, 0, 0, 0, nullptr, nullptr, GetModuleHandle(nullptr), nullptr);
  MSG msg;
  PeekMessage(&msg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);  // makes this thread's message queue
  if (!openDriver(*pick, hwnd, wantBuffer)) return 2;
  std::thread(readCommands).detach();
  if (!playPipe.empty()) std::thread(readPlay, playPipe).detach();
  double lastHit = 0;
  SetTimer(nullptr, 1, 100, nullptr);
  while (GetMessage(&msg, nullptr, 0, 0) > 0) {
    if (msg.message == WM_PANEL && drv) drv->controlPanel();
    else if (msg.message == WM_RESET) {
      // The driver changed its buffer size, rate or latency (often from its own control panel): reopen.
      closeDriver();
      emit("{\"reset\":true}");
      if (!openDriver(*pick, hwnd, 0)) return 3;
    } else if (msg.message == WM_TIMER && drv) {
      std::string s = "{\"levels\":[";
      for (long c = 0; c < nIn; c++) { char b[16]; snprintf(b, sizeof b, "%s%.3f", c ? "," : "", peak[c].exchange(0)); s += b; }
      char pb[160];
      snprintf(pb, sizeof pb, "],\"play\":{\"fill\":%.0f,\"target\":%.0f,\"low\":%.0f,\"under\":%ld}}", repFill.load(), repTarget.load(), repLow.load() > 1e8 ? 0.0f : repLow.load(), repUnder.load());
      emit(s + pb);
      const double h = probeHit.load();
      if (h != lastHit) { lastHit = h; char hb[64]; snprintf(hb, sizeof hb, "{\"hit\":%.1f}", h); emit(hb); }
    }
    TranslateMessage(&msg);
    DispatchMessage(&msg);
  }
  closeDriver();
  emit("{\"closed\":true}");
  CoUninitialize();
  return 0;
}
