// ---------- Live: record the audio interface's inputs, then crop, loop and play the takes ----------
// Chromium opens at most two channels per input device, so a 4-input interface such as the UMC404HD
// shows up as stereo endpoints ("IN 1-2", "IN 3-4"). Each strip picks an endpoint and a side (or
// both, for stereo). Armed strips record together; each becomes a take: a WAV plus an mp4 of its
// waveform, kept in the library as a source, so a take also works in the Video tab and on the decks.

const live = {
  ready: null,            // the start-up promise (worklet, device scan, wiring)
  devices: [],            // audioinput MediaDeviceInfo
  opened: new Map(),      // deviceId -> { stream, src, split, tap, sink, chunks, onDone }
  strips: [],             // runtime, parallel to state.live.strips: { cfg, dev, node, analyser, mon, peak, clipAt, el }
  recording: null,        // { devs, armed, t0 }
  learning: false,
  take: null,             // { source, buffer }
  sel: null,              // { a, b } in seconds
  drag: null,
  cursor: 0,
  player: null,           // { src, gain, t0, a, b, loop }
  loop: false,
  snap: true,             // selection edges snap to bar lines
  peaks: null,            // the waveform's peaks, kept per width
  fit: null,              // the loop "Fit to beats" found: { beats, bpm }
};

const liveCfg = () => {
  if (!state.live) state.live = { strips: [], toPad: false, takes: 0 };
  return state.live;
};
const liveTakes = () => state.sources.filter((s) => s.live);
const pairOf = (label) => {
  const m = /^IN (\d+)-(\d+)\b/.exec(label || '');
  return m && +m[2] - +m[1] === 1 ? [+m[1], +m[2]] : null;
};

// ---------- devices ----------
async function liveScan() {
  // Device labels only appear once input access has been granted.
  if (!live.granted) {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
    live.granted = true;
  }
  live.devices = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
}

// First visit: one strip per input of a multi-input interface (IN 1-2 → Input 1 and Input 2, …),
// otherwise the default input in stereo.
function liveDefaultStrips() {
  const pairs = live.devices.map((d) => ({ d, p: pairOf(d.label) })).filter((x) => x.p).sort((x, y) => x.p[0] - y.p[0]);
  if (pairs.length) {
    return pairs.flatMap(({ d, p }) => [
      { name: `Input ${p[0]}`, device: d.label, ch: 'L', armed: p[0] === 1, monitor: false },
      { name: `Input ${p[1]}`, device: d.label, ch: 'R', armed: false, monitor: false },
    ]);
  }
  const d = live.devices.find((x) => x.deviceId === 'default') || live.devices[0];
  return d ? [{ name: 'Input', device: d.label, ch: 'LR', armed: true, monitor: false }] : [];
}

async function liveOpen(deviceId) {
  if (live.opened.has(deviceId)) return live.opened.get(deviceId);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: { exact: deviceId }, channelCount: { ideal: 2 },
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
    },
  });
  const src = ctx.createMediaStreamSource(stream);
  const split = ctx.createChannelSplitter(2);
  src.connect(split);
  const tap = new AudioWorkletNode(ctx, 'mixmage-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'discrete' });
  const sink = ctx.createGain(); // keeps the tap pulled by the audio graph without being heard
  sink.gain.value = 0;
  src.connect(tap).connect(sink).connect(ctx.destination);
  const dev = { deviceId, stream, src, split, tap, sink, chunks: null, onDone: null };
  tap.port.onmessage = (e) => {
    if (e.data.started != null) dev.startFrame = e.data.started;
    if (e.data.chunk && dev.chunks) dev.chunks.push(e.data.chunk);
    if (e.data.done && dev.onDone) dev.onDone();
  };
  live.opened.set(deviceId, dev);
  return dev;
}

function liveClose(dev) {
  try { dev.src.disconnect(); dev.split.disconnect(); dev.tap.disconnect(); dev.sink.disconnect(); } catch {}
  dev.stream.getTracks().forEach((t) => t.stop());
  live.opened.delete(dev.deviceId);
}

// Rebuilds every strip's signal path: endpoint side(s) → meter, and → master when monitoring.
async function liveWire() {
  if (live.recording) return;
  for (const s of live.strips) { try { if (s.node) s.node.disconnect(); if (s.mon) s.mon.disconnect(); if (s.rec) s.rec.disconnect(); } catch {} }
  for (const dev of live.opened.values()) { try { dev.split.disconnect(); } catch {} }
  live.strips = [];
  const used = new Set();
  for (const cfg of liveCfg().strips) {
    const r = { cfg, dev: null, node: null, analyser: null, mon: null, peak: 0, clipAt: 0, err: null };
    live.strips.push(r);
    const d = live.devices.find((x) => x.label === cfg.device);
    if (!d) { r.err = 'not connected'; continue; }
    try { r.dev = await liveOpen(d.deviceId); } catch (e) { r.err = e.message; continue; }
    used.add(d.deviceId);
    if (cfg.ch === 'LR') {
      r.node = ctx.createChannelMerger(2);
      r.dev.split.connect(r.node, 0, 0);
      r.dev.split.connect(r.node, 1, 1);
    } else {
      r.node = ctx.createGain();
      r.node.channelCount = 1;
      r.node.channelCountMode = 'explicit';
      r.dev.split.connect(r.node, cfg.ch === 'R' ? 1 : 0);
    }
    r.analyser = ctx.createAnalyser();
    r.analyser.fftSize = 1024;
    r.node.connect(r.analyser);
    // Monitor: Speakers plays the input through Mixmage (and into Record output); Rec only sends it
    // to Record output alone, for playing with the interface's own zero-delay direct monitor.
    r.mon = ctx.createGain();
    r.mon.gain.value = monGains(cfg).mon;
    r.node.connect(r.mon).connect(master);
    r.rec = ctx.createGain();
    r.rec.gain.value = monGains(cfg).rec;
    r.node.connect(r.rec).connect(mixDest);
    r.rec.connect(linkBus());
  }
  for (const dev of [...live.opened.values()]) if (!used.has(dev.deviceId)) liveClose(dev);
  liveRenderStrips();
  asioApply();
}

// Speakers plays through Mixmage, or through the ASIO driver when ASIO monitoring is on (then Mixmage
// only adds it to Record output, as Rec only does).
function monGains(cfg) {
  const speakers = cfg.monitor === true;
  return { mon: speakers && !live.asio ? 1 : 0, rec: cfg.monitor === 'rec' || (speakers && live.asio) ? 1 : 0 };
}

// ---------- direct link to XCaster ----------
// XCaster (Aux 1 → "Mixmage (direct link)") connects to a local pipe Mixmage serves, and gets the full
// mix (what Record output records: the limiter's output plus Rec-only inputs) straight from the audio
// thread: no virtual cable, no Windows output and input in between. Sent only while it is connected.
const link = { bus: null, node: null, clients: 0, starting: null };

function linkBus() {
  if (!link.bus) {
    link.bus = ctx.createGain();
    limiter.connect(link.bus);
  }
  return link.bus;
}

// Gives a sender worklet a port straight to the main process, so its audio skips this page's main
// thread; until it arrives (or without one) blocks go through the page as before.
function pcmDirect(node, kind) {
  const take = (e) => {
    if (!e.data || e.data.mixmagePcmPort !== kind || !e.ports[0]) return;
    window.removeEventListener('message', take);
    node.port.postMessage({ port: e.ports[0] }, [e.ports[0]]);
  };
  window.addEventListener('message', take);
  window.api.pcmPort(kind);
}

async function linkSet(clients) {
  link.clients = clients;
  if (clients && !link.node) {
    link.starting = link.starting || (async () => {
      await liveWorklet();
      const node = new AudioWorkletNode(ctx, 'mixmage-send', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
      const z = ctx.createGain();
      z.gain.value = 0;
      linkBus().connect(node);
      node.connect(z).connect(ctx.destination);
      node.port.onmessage = (e) => window.api.linkSend(e.data.buffer, ctx.sampleRate);
      pcmDirect(node, 'link');
      link.node = node;
    })();
    await link.starting;
  }
  if (link.node) link.node.port.postMessage({ on: link.clients > 0 });
  const el = $('linkStatus');
  if (el) {
    el.classList.toggle('on', link.clients > 0);
    el.textContent = link.clients ? '🔗 XCaster linked' : '🔗 XCaster';
  }
}

// ---------- all of Mixmage through ASIO ----------
// While ASIO is on, everything Mixmage plays (outBus: pads, decks, video, monitoring, the click on
// "Same as Mixmage") streams to the ASIO helper in 128-frame blocks and plays inside the driver's
// callback; Chromium's own output is silenced. Recording and the XCaster link are not affected.
const asioPlay = { node: null, starting: null, on: false, stats: null };

async function asioPlaySet(on) {
  asioPlay.on = on;
  if (on && !asioPlay.node) {
    asioPlay.starting = asioPlay.starting || (async () => {
      await liveWorklet();
      const node = new AudioWorkletNode(ctx, 'mixmage-send', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers', processorOptions: { block: 128 } });
      const z = ctx.createGain();
      z.gain.value = 0;
      outBus.connect(node);
      node.connect(z).connect(ctx.destination);
      node.port.onmessage = (e) => window.api.asioPcm(e.data.buffer, ctx.sampleRate);
      pcmDirect(node, 'asio');
      asioPlay.node = node;
    })();
    await asioPlay.starting;
  }
  if (asioPlay.node) asioPlay.node.port.postMessage({ on: asioPlay.on });
  outGate.gain.setTargetAtTime(asioPlay.on ? 0 : 1, ctx.currentTime, 0.005);
  if (asioPlay.on) {
    window.api.asioSend(`play ${asioOutPair()}`);
    window.api.asioSend('playgain 1');
  }
}

function asioOutPair() {
  const n = live.asio ? live.asio.outputs.length : 2;
  return Math.max(0, Math.min(asioPrefs().out, n - 2));
}

// ---------- ASIO monitoring ----------
const asioPrefs = () => {
  if (!audioPrefs.asio) audioPrefs.asio = { driver: '', buffer: 64, out: 0 };
  return audioPrefs.asio;
};

// The ASIO channels a strip is: an "IN 3-4" endpoint's left side is ASIO input 2 (0-based).
function asioInputsOf(cfg) {
  const p = pairOf(cfg.device);
  const a = p ? p[0] - 1 : 0;
  return cfg.ch === 'L' ? [a] : cfg.ch === 'R' ? [a + 1] : [a, a + 1];
}

function asioApply() {
  const info = live.asio;
  if (!info) return;
  const g = asioMatrix(info);
  for (let i = 0; i < g.length; i++) for (let j = 0; j < g[i].length; j++) window.api.asioSend(`gain ${i} ${j} ${g[i][j]}`);
}

// [input][output] gains for the strips set to Speakers.
function asioMatrix(info) {
  const nIn = info.inputs.length;
  const nOut = info.outputs.length;
  const g = Array.from({ length: nIn }, () => new Array(nOut).fill(0));
  const o = Math.max(0, Math.min(asioPrefs().out, nOut - 2));
  for (const cfg of liveCfg().strips) {
    if (cfg.monitor !== true || !live.devices.some((d) => d.label === cfg.device)) continue;
    const ins = asioInputsOf(cfg).filter((c) => c < nIn);
    // Mono inputs play in the middle (both sides), stereo pairs left and right.
    if (ins.length === 1) { g[ins[0]][o] = 1; if (o + 1 < nOut) g[ins[0]][o + 1] = 1; }
    else ins.forEach((c, k) => { if (o + k < nOut) g[c][o + k] = 1; });
  }
  return g;
}

async function asioConnect() {
  const p = asioPrefs();
  live.asio = null;
  if (!p.driver) { await window.api.asioStop(); asioAfterChange(); return; }
  $('audioDelay').textContent = 'ASIO: opening…';
  const m = await window.api.asioStart({ driver: p.driver, buffer: p.buffer });
  if (m.error) {
    toast(`ASIO: ${m.error} Monitoring through Windows audio.`);
    $('audioDelay').textContent = 'ASIO: not open';
  } else live.asio = m;
  asioAfterChange();
}

function asioAfterChange() {
  asioPlaySet(!!live.asio).catch((e) => toast(`ASIO: ${e.message}`));
  for (const r of live.strips) {
    if (!r.mon) continue;
    const g = monGains(r.cfg);
    r.mon.gain.setTargetAtTime(g.mon, ctx.currentTime, 0.01);
    r.rec.gain.setTargetAtTime(g.rec, ctx.currentTime, 0.01);
  }
  asioApply();
  asioRender();
  liveRenderDelay();
}

function asioOnEvent(m) {
  if (m.ready) { live.asio = m; asioAfterChange(); }
  else if (m.play) { asioPlay.stats = m.play; if (live.asio) liveRenderDelay(); }
  else if (m.reset) $('audioDelay').textContent = 'ASIO: driver settings changed…';
  else if (m.closed) {
    if (live.asio) toast('The ASIO driver closed. Monitoring through Windows audio.');
    live.asio = null;
    asioAfterChange();
  }
}

async function asioRenderDrivers() {
  const sel = $('monEngine');
  const drivers = await window.api.asioList();
  live.asioDrivers = drivers;
  sel.innerHTML = '<option value="">Windows audio</option>';
  // The interface's own driver first; virtual and wrapper drivers after it.
  const rank = (n) => (/voicemeeter|asio4all|fl studio|realtek/i.test(n) ? 1 : 0);
  for (const d of [...drivers].sort((a, b) => rank(a) - rank(b))) {
    const o = document.createElement('option');
    o.value = d;
    o.textContent = `ASIO: ${d}`;
    sel.appendChild(o);
  }
  const p = asioPrefs();
  if (p.driver && !drivers.includes(p.driver)) { const o = document.createElement('option'); o.value = p.driver; o.textContent = `ASIO: ${p.driver} (not found)`; sel.appendChild(o); }
  asioRender();
}

function asioRender() {
  const p = asioPrefs();
  $('monEngine').value = p.driver || '';
  $('asioBuf').value = String(p.buffer);
  const outs = live.asio ? live.asio.outputs : [];
  const sel = $('asioOut');
  sel.innerHTML = '';
  for (let k = 0; k + 1 < Math.max(outs.length, 2); k += 2) {
    const o = document.createElement('option');
    o.value = String(k);
    o.textContent = outs.length ? `${outs[k]}-${String(outs[k + 1] || '').replace(/^\D+/, '')}` : `Out ${k + 1}-${k + 2}`;
    sel.appendChild(o);
  }
  sel.value = String(Math.min(p.out, Math.max(0, outs.length - 2)));
  $('audioRow').classList.toggle('asio', !!live.asio);
}

function wireAsio() {
  window.api.onAsio(asioOnEvent);
  const onLink = (m) => linkSet(m.clients).catch((e) => toast(`XCaster link: ${e.message}`));
  window.api.onLink(onLink);
  window.api.linkState().then(onLink); // a client that connected before this page loaded
  $('monEngine').addEventListener('change', (e) => { asioPrefs().driver = e.target.value; saveAudioPrefs(); asioConnect(); });
  $('asioBuf').addEventListener('change', (e) => { asioPrefs().buffer = Number(e.target.value); saveAudioPrefs(); asioConnect(); });
  $('asioOut').addEventListener('change', (e) => { asioPrefs().out = Number(e.target.value); saveAudioPrefs(); asioApply(); if (asioPlay.on) window.api.asioSend(`play ${asioOutPair()}`); });
  $('asioPanel').addEventListener('click', () => window.api.asioSend('panel'));
}

const liveWorklet = () => live.worklet || (live.worklet = ctx.audioWorklet.addModule('live-worklet.js'));

function liveStart() {
  if (!live.ready) {
    live.ready = (async () => {
      await liveWorklet();
      await liveScan();
      const cfg = liveCfg();
      if (!cfg.strips.length) { cfg.strips = liveDefaultStrips(); save(); }
      await liveWire();
      await liveRenderOutputs();
      await asioRenderDrivers();
      if (asioPrefs().driver) await asioConnect();
      navigator.mediaDevices.addEventListener('devicechange', async () => { if (live.recording) return; await liveScan(); await liveWire(); await liveRenderOutputs(); });
    })().catch((e) => { live.ready = null; toast(`Audio inputs: ${e.message}`); throw e; });
  }
  return live.ready;
}

// ---------- strips ----------
function liveRenderStrips() {
  const box = $('liveStrips');
  box.innerHTML = '';
  const cfg = liveCfg();
  if (!cfg.strips.length) box.innerHTML = '<div class="hint">No audio inputs found. Plug in the interface, then press ↻.</div>';
  cfg.strips.forEach((sc, k) => {
    const r = live.strips[k] || {};
    const row = document.createElement('div');
    row.className = `strip${sc.armed ? ' armed' : ''}${r.err ? ' missing' : ''}`;
    row.innerHTML = `<button class="arm" title="Arm: record this input when you press Record">●</button>
      <input class="sname" type="text" maxlength="24" spellcheck="false" title="Name the input (it names the takes)">
      <select class="sdev" title="Interface input pair"></select>
      <select class="sch" title="Which side of the pair, or both for a stereo take"><option value="L">Left</option><option value="R">Right</option><option value="LR">Stereo</option></select>
      <div class="meter" title="Input level. Turns red when it clips: lower the gain knob on the interface."><div class="lvl"></div></div>
      <select class="smon" title="Monitor. Speakers: hear this input through Mixmage (a little delay) and record it in Record output. Rec only: into Record output without playing it, so you hear it through the interface's DIRECT MONITOR knob with no delay. Takes record either way."><option value="off">Monitor off</option><option value="speakers">Speakers</option><option value="rec">Rec only</option></select>
      <button class="del" title="Remove this input strip">×</button>`;
    const q = (c) => row.querySelector(c);
    q('.sname').value = sc.name;
    const dev = q('.sdev');
    const labels = live.devices.map((d) => d.label);
    if (!labels.includes(sc.device)) labels.unshift(sc.device);
    for (const l of labels) {
      const o = document.createElement('option');
      o.value = l;
      o.textContent = live.devices.some((d) => d.label === l) ? l.replace(/\s*\([^)]*\)\s*$/, '') : `${l} (not connected)`;
      o.title = l;
      dev.appendChild(o);
    }
    dev.value = sc.device;
    q('.sch').value = sc.ch;
    const monVal = sc.monitor === true ? 'speakers' : sc.monitor === 'rec' ? 'rec' : 'off';
    q('.smon').value = monVal;
    q('.smon').classList.toggle('speakers', monVal === 'speakers');
    q('.arm').addEventListener('click', () => { sc.armed = !sc.armed; row.classList.toggle('armed', sc.armed); save(); });
    q('.sname').addEventListener('input', (e) => { sc.name = e.target.value; save(); });
    dev.addEventListener('change', (e) => { sc.device = e.target.value; save(); liveWire(); });
    q('.sch').addEventListener('change', (e) => { sc.ch = e.target.value; save(); liveWire(); });
    q('.smon').addEventListener('change', (e) => {
      const v = e.target.value;
      sc.monitor = v === 'speakers' ? true : v === 'rec' ? 'rec' : false;
      e.target.classList.toggle('speakers', v === 'speakers');
      if (r.mon) r.mon.gain.setTargetAtTime(monGains(sc).mon, ctx.currentTime, 0.01);
      if (r.rec) r.rec.gain.setTargetAtTime(monGains(sc).rec, ctx.currentTime, 0.01);
      asioApply();
      save();
    });
    q('.del').addEventListener('click', () => { cfg.strips.splice(k, 1); save(); liveWire(); });
    r.el = row;
    box.appendChild(row);
  });
}

function liveAddStrip() {
  const cfg = liveCfg();
  const last = cfg.strips[cfg.strips.length - 1];
  const d = live.devices.find((x) => x.deviceId === 'default') || live.devices[0];
  if (!last && !d) return toast('No audio inputs found.');
  cfg.strips.push({ name: `Input ${cfg.strips.length + 1}`, device: last ? last.device : d.label, ch: last ? last.ch : 'LR', armed: false, monitor: false });
  save();
  liveWire();
}

// Meters, the record clock and the take's playhead.
function liveTick() {
  if (!document.body.classList.contains('liveTab')) return;
  const buf = new Float32Array(1024);
  const now = performance.now();
  for (const r of live.strips) {
    if (!r.el) continue;
    let peak = 0;
    if (r.analyser) {
      r.analyser.getFloatTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > peak) peak = a; }
    }
    if (peak >= 0.99) r.clipAt = now;
    r.peak = Math.max(peak, r.peak * 0.85);
    const db = r.peak > 0 ? 20 * Math.log10(r.peak) : -100;
    const lvl = r.el.querySelector('.lvl');
    lvl.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    r.el.classList.toggle('clip', now - r.clipAt < 1500);
  }
  if (live.recording) {
    $('liveTime').textContent = fmt((now - live.recording.t0) / 1000);
    const p = live.recording.plan;
    if (p && p.countIn) {
      const left = p.bar1 - ctx.currentTime;
      $('liveRecBtn').textContent = left > 0 ? `Count-in ${Math.ceil(left / (60 / p.bpm))}…` : '■ Stop take';
    }
  }
  metroLight();
  if (live.player) liveDraw();
}

// ---------- metronome ----------
// The click plays straight to an output, never through master: it is never in a take or in Record
// output (only what a microphone hears of it). It can have an output of its own (headphones), its
// own audio context then. A take recorded to it gets its grid from the click, latency taken off.
const metro = { ctx: null, gain: null, timer: null, next: 0, beat: 0, running: false, queue: [] };
const metroCfg = () => {
  const c = liveCfg();
  if (!c.metro) c.metro = { mode: 'off', bpm: 120, perBar: 4, countIn: 1, vol: 0.6, sinkId: '' };
  return c.metro;
};

async function metroContext() {
  const m = metroCfg();
  const want = m.sinkId || '';
  if (!want) {
    if (metro.ctx && metro.ctx !== ctx) metro.ctx.close();
    metro.ctx = ctx;
  } else if (!metro.ctx || metro.ctx === ctx || metro.ctx.sinkId !== want) {
    if (metro.ctx && metro.ctx !== ctx) metro.ctx.close();
    try { metro.ctx = new AudioContext({ latencyHint: 0, sinkId: want }); } catch (e) { toast(`Click output: ${e.message}`); metro.ctx = ctx; }
  }
  if (!metro.gain || metro.gain.context !== metro.ctx) {
    metro.gain = metro.ctx.createGain();
    metro.gain.connect(metro.ctx === ctx ? outBus : metro.ctx.destination); // never through master: not recorded
  }
  metro.gain.gain.value = m.vol;
  if (metro.ctx.state !== 'running') await metro.ctx.resume();
  return metro.ctx;
}

function metroClick(c, t, accent) {
  const o = c.createOscillator();
  const g = c.createGain();
  o.frequency.value = accent ? 1760 : 1175;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(accent ? 1 : 0.55, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
  o.connect(g).connect(metro.gain);
  o.start(t);
  o.stop(t + 0.06);
}

// Starts the click with a downbeat `delay` seconds from now; returns that time on the click's clock.
async function metroStart(delay = 0.15) {
  const c = await metroContext();
  metroStop();
  metro.running = true;
  metro.next = c.currentTime + delay;
  metro.beat = 0;
  const first = metro.next;
  const run = () => {
    const m = metroCfg();
    while (metro.next < c.currentTime + 0.12) {
      metroClick(c, metro.next, metro.beat % m.perBar === 0);
      metro.queue.push({ t: metro.next, beat: metro.beat % m.perBar });
      metro.next += 60 / m.bpm;
      metro.beat++;
    }
  };
  run();
  metro.timer = setInterval(run, 25);
  return first;
}

function metroStop() {
  clearInterval(metro.timer);
  metro.timer = null;
  metro.running = false;
  metro.queue = [];
  metroLight();
}

function metroLight() {
  const dots = $('metroDots');
  const m = metroCfg();
  if (dots.children.length !== m.perBar) dots.innerHTML = '<i></i>'.repeat(m.perBar);
  let on = -1;
  if (metro.running && metro.ctx) {
    const now = metro.ctx.currentTime - (metro.ctx.outputLatency || 0);
    while (metro.queue.length > 1 && metro.queue[1].t <= now) metro.queue.shift();
    if (metro.queue.length && metro.queue[0].t <= now && now - metro.queue[0].t < 0.15) on = metro.queue[0].beat;
  }
  [...dots.children].forEach((d, k) => { d.className = k === on ? (k === 0 ? 'one' : 'on') : ''; });
}

// Mode: off, while recording (with the count-in), or on all the time.
function metroSetMode(mode) {
  metroCfg().mode = mode;
  save();
  if (mode === 'on') metroStart();
  else if (!live.recording) metroStop();
  metroRender();
}

function metroRender() {
  const m = metroCfg();
  $('metroMode').value = m.mode;
  if (document.activeElement !== $('metroBpm')) $('metroBpm').value = m.bpm;
  $('metroPerBar').value = String(m.perBar);
  $('metroCount').value = String(m.countIn);
  $('metroVol').value = m.vol;
  $('metroRow').classList.toggle('active', m.mode !== 'off');
  $('metroFromTake').disabled = !(live.take && live.take.source.grid);
}

async function metroRenderOutputs(outs) {
  const sel = $('metroOut');
  sel.innerHTML = '';
  const add = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; o.title = text; sel.appendChild(o); };
  add('', 'Same as Mixmage');
  for (const d of outs) add(d.deviceId, d.label.replace(/\s*\([^)]*\)\s*$/, ''));
  const m = metroCfg();
  if (m.sinkId && !outs.some((d) => d.deviceId === m.sinkId)) add(m.sinkId, 'Saved output (not connected)');
  sel.value = m.sinkId || '';
}

function wireMetro() {
  const m = metroCfg;
  $('metroMode').addEventListener('change', (e) => metroSetMode(e.target.value));
  $('metroBpm').addEventListener('change', (e) => { const v = Number(e.target.value); if (v >= 30 && v <= 300) { m().bpm = +v.toFixed(2); save(); } metroRender(); });
  $('metroPerBar').addEventListener('change', (e) => { m().perBar = Number(e.target.value); save(); metroLight(); });
  $('metroCount').addEventListener('change', (e) => { m().countIn = Number(e.target.value); save(); });
  $('metroVol').addEventListener('input', (e) => { m().vol = Number(e.target.value); if (metro.gain) metro.gain.gain.value = m().vol; save(); });
  $('metroOut').addEventListener('change', async (e) => {
    m().sinkId = e.target.value;
    save();
    const wasOn = metro.running;
    metroStop();
    await metroContext();
    if (wasOn) metroStart();
  });
  $('metroFromTake').addEventListener('click', () => {
    const g = live.take && live.take.source.grid;
    if (!g) return;
    m().bpm = +gridBpm(g).toFixed(1);
    m().perBar = g.perBar;
    save();
    metroRender();
    if (metro.running && !live.recording) metroStart();
  });
  metroRender();
}

// ---------- recording ----------
async function liveRecord() {
  if (live.recording) return liveStopRecord();
  try { await liveStart(); } catch { return; }
  const armed = live.strips.filter((s) => s.cfg.armed && s.dev);
  if (!armed.length) return toast(live.strips.some((s) => s.cfg.armed) ? 'The armed input is not connected.' : 'Arm an input first (the ● beside it).');
  if (ctx.state !== 'running') await ctx.resume();
  const devs = [...new Set(armed.map((s) => s.dev))];
  // With the click: it restarts on a downbeat, the count-in plays (and is recorded, for pickups),
  // and bar 1 comes after it. Times are kept on the main audio clock.
  const m = metroCfg();
  let plan = null;
  if (m.mode !== 'off') {
    const c = await metroContext();
    const first = await metroStart(0.15);
    const toMain = c === ctx ? 0 : ctx.currentTime - c.currentTime;
    const beat = 60 / m.bpm;
    plan = { bpm: m.bpm, perBar: m.perBar, countIn: m.countIn, bar1: first + toMain + m.countIn * m.perBar * beat, outLat: c.baseLatency + (c.outputLatency || 0) };
  }
  for (const d of devs) { d.chunks = []; d.startFrame = null; d.tap.port.postMessage('start'); }
  live.recording = { devs, armed, plan, t0: performance.now() };
  document.body.classList.add('liveRec');
  $('liveRecBtn').textContent = plan && plan.countIn ? 'Count-in…' : '■ Stop take';
}

async function liveStopRecord() {
  const { devs, armed, plan } = live.recording;
  await Promise.all(devs.map((d) => new Promise((res) => { d.onDone = res; d.tap.port.postMessage('stop'); })));
  live.recording = null;
  if (metroCfg().mode !== 'on') metroStop();
  document.body.classList.remove('liveRec');
  $('liveRecBtn').textContent = '● Record take';
  // Devices recorded together start on the same audio frame and are cut to the shortest, so their
  // takes line up sample for sample.
  const startFrame = Math.max(...devs.map((d) => d.startFrame || 0));
  const skipOf = (d) => startFrame - (d.startFrame || startFrame);
  const n = Math.min(...devs.map((d) => d.chunks.reduce((a, c) => a + c[0].length, 0) - skipOf(d)));
  const joined = new Map(devs.map((d) => {
    const chans = [0, 1].map((c) => {
      const a = new Float32Array(Math.max(0, n));
      let o = 0;
      let skip = skipOf(d);
      for (const ch of d.chunks) {
        let part = ch[c];
        if (skip) { const k = Math.min(skip, part.length); part = part.subarray(k); skip -= k; }
        const k = Math.min(part.length, n - o);
        if (k <= 0) continue;
        a.set(part.subarray(0, k), o);
        o += k;
      }
      return a;
    });
    d.chunks = null;
    return [d, chans];
  }));
  if (n < ctx.sampleRate * 0.1) return toast('That take was too short.');
  const cfg = liveCfg();
  cfg.takes = (cfg.takes || 0) + 1;
  save();
  // Recorded to the click: bar 1 is where the player heard it, so the click's output delay and the
  // input's delay are added to where the click was sent.
  const gridFor = (s) => {
    if (!plan) return null;
    const inLat = s.dev.stream.getAudioTracks()[0].getSettings().latency || 0;
    const bar1 = plan.bar1 - startFrame / ctx.sampleRate + plan.outLat + inLat;
    return { ...gridFixed(plan.bpm, bar1, plan.perBar, n / ctx.sampleRate), click: true };
  };
  let last = null;
  for (const s of armed) {
    const [L, R] = joined.get(s.dev);
    const chans = s.cfg.ch === 'L' ? [L] : s.cfg.ch === 'R' ? [R] : [L, R];
    last = await liveSaveTake(chans, `${s.cfg.name || 'Input'} · take ${cfg.takes}`, gridFor(s)) || last;
  }
  if (last && cfg.toPad) await liveToPad(false);
}

// 24-bit PCM WAV.
function wav24(chans, rate) {
  const n = chans[0].length;
  const c = chans.length;
  const size = n * c * 3;
  const out = new Uint8Array(44 + size);
  const v = new DataView(out.buffer);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'); v.setUint32(4, 36 + size, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, c, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * c * 3, true); v.setUint16(32, c * 3, true); v.setUint16(34, 24, true);
  str(36, 'data'); v.setUint32(40, size, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < c; k++) {
      const x = Math.max(-1, Math.min(1, chans[k][i]));
      const s = Math.round(x < 0 ? x * 8388608 : x * 8388607);
      out[o] = s & 255; out[o + 1] = (s >> 8) & 255; out[o + 2] = (s >> 16) & 255;
      o += 3;
    }
  }
  return out;
}

async function liveSaveTake(chans, name, grid) {
  const rate = ctx.sampleRate;
  const duration = chans[0].length / rate;
  $('liveRecBtn').disabled = true;
  toast(`Saving ${name}…`);
  try {
    const source = await window.api.saveTake(wav24(chans, rate), { name, duration });
    if (!source) return null; // demo mode saves nothing
    if (grid) { source.grid = grid; source.bpm = grid.bpm; source.bpmChecked = true; }
    state.sources.push(source);
    save();
    renderSources();
    liveRenderTakes();
    await liveSelectTake(source.id);
    toast(`Saved ${name} (${fmt(duration)}).`);
    return source;
  } catch (e) {
    toast(`Saving the take failed: ${e.message}`);
    return null;
  } finally {
    $('liveRecBtn').disabled = false;
  }
}

// ---------- takes ----------
function liveRenderTakes() {
  const sel = $('liveTakes');
  const takes = liveTakes();
  sel.innerHTML = '';
  if (!takes.length) {
    const o = document.createElement('option');
    o.textContent = 'No takes yet: arm an input and press Record';
    o.value = '';
    sel.appendChild(o);
  }
  for (const t of takes.slice().reverse()) {
    const o = document.createElement('option');
    o.value = t.id;
    o.textContent = `${t.title} · ${fmt(t.duration)}`;
    sel.appendChild(o);
  }
  if (live.take) sel.value = live.take.source.id;
  const has = !!live.take;
  for (const id of ['liveTakeName', 'liveDelTake', 'livePlayBtn', 'liveLoopBtn', 'liveFitBtn', 'liveCropBtn', 'liveToPadBtn', 'liveToKeysBtn', 'liveChopBtn', 'liveOpenBtn']) $(id).disabled = !has;
  $('liveTakeName').value = has ? live.take.source.title : '';
}

async function liveSelectTake(id) {
  liveStopPlay();
  const source = state.sources.find((s) => s.id === id && s.live);
  live.take = null;
  live.sel = null;
  live.fit = null;
  live.cursor = 0;
  if (source) {
    try {
      const bytes = await window.api.takeAudio(source.id);
      const buffer = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      live.take = { source, buffer };
    } catch (e) {
      toast(`Could not open the take: ${e.message}`);
    }
  }
  liveRenderTakes();
  liveRenderGrid();
  liveDraw();
  // Tracked grids from before bar 1 followed the first note (v2) are found again.
  const sg = live.take && live.take.source.grid;
  if (live.take && (!sg || (sg.auto && sg.v !== 2))) { if (sg) live.take.source.grid = null; liveFindGrid(live.take.source); }
}

const liveRange = () => {
  const d = live.take ? live.take.buffer.duration : 0;
  return live.sel && live.sel.b - live.sel.a > 0.02 ? [live.sel.a, live.sel.b] : [0, d];
};

function liveSlice(buffer, a, b) {
  const sr = buffer.sampleRate;
  const i0 = Math.max(0, Math.floor(a * sr));
  const i1 = Math.min(buffer.length, Math.ceil(b * sr));
  return Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c).slice(i0, i1));
}

async function liveDeleteTake() {
  const t = live.take;
  if (!t || !confirm(`Delete the take "${t.source.title}"? Pads already cut from it keep their clips.`)) return;
  liveStopPlay();
  const id = t.source.id;
  state.sources = state.sources.filter((s) => s.id !== id);
  if (currentSource && currentSource.id === id) setSource(state.sources[0]);
  save();
  renderSources();
  await window.api.removeSource(id);
  const next = liveTakes().pop();
  live.take = null;
  if (next) await liveSelectTake(next.id); else { liveRenderTakes(); liveDraw(); }
}

// ---------- the bar grid ----------
// A take's grid is every beat, tracked (src/beats.js), so it follows a player who speeds up or slows
// down, plus which beat is bar 1: source.grid = { beats: [s…], first, perBar, bpm, auto }. Beats are
// carried on at the edge tempo to cover the whole take. Each fix (bar 1, ÷2, ×2, BPM) is saved with it.
const gridJobs = new Map();

function extendBeats(beats, dur) {
  const out = beats.slice();
  let added = 0;
  if (out.length < 2) return { beats: out, added };
  const p0 = out[1] - out[0];
  while (out[0] - p0 > -0.002) { out.unshift(+(out[0] - p0).toFixed(4)); added++; }
  const p1 = out[out.length - 1] - out[out.length - 2];
  while (out[out.length - 1] + p1 < dur + 0.002) out.push(+(out[out.length - 1] + p1).toFixed(4));
  return { beats: out, added };
}

// A steady grid at `bpm` with a beat on `anchor`, which becomes bar 1.
function gridFixed(bpm, anchor, perBar, dur) {
  const p = 60 / bpm;
  let t0 = anchor;
  let n = 0;
  while (t0 - p > -0.002) { t0 -= p; n++; }
  const beats = [];
  for (let t = t0; t < dur + 0.002; t += p) beats.push(+t.toFixed(4));
  return { beats, first: n, perBar, bpm, auto: false };
}

const gridBpm = (g) => (g.beats.length > 1 ? (60 * (g.beats.length - 1)) / (g.beats[g.beats.length - 1] - g.beats[0]) : g.bpm);
const mod = (a, n) => ((a % n) + n) % n;
// Bar lines: { t, n } where n = 1 is bar 1 (bars before it count 0, -1, …).
function gridBars(g) {
  const out = [];
  for (let i = mod(g.first, g.perBar); i < g.beats.length; i += g.perBar) out.push({ t: g.beats[i], n: (i - g.first) / g.perBar + 1, i });
  return out;
}
function nearestIndex(list, t) {
  let best = -1;
  for (let i = 0; i < list.length; i++) if (best < 0 || Math.abs(list[i] - t) < Math.abs(list[best] - t)) best = i;
  return best;
}

// When the playing starts: the first 10 ms window clearly above the take's noise floor.
function firstOnset(buffer) {
  const sr = buffer.sampleRate;
  const w = Math.max(1, Math.round(sr * 0.01));
  const chans = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const rms = [];
  for (let i = 0; i + w <= buffer.length; i += w) {
    let s = 0;
    for (const c of chans) for (let k = i; k < i + w; k++) s += c[k] * c[k];
    rms.push(Math.sqrt(s / (w * chans.length)));
  }
  if (!rms.length) return 0;
  const sorted = [...rms].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  const thr = Math.max(floor * 8, sorted[sorted.length - 1] * 0.12);
  const k = rms.findIndex((v) => v > thr);
  return k < 0 ? 0 : (k * w) / sr;
}

// Bar 1 of a take is the beat its playing starts on (a take is played from its own top; a pickup is
// one click of Bar 1 ▶ away). The song tracker's own downbeat guess reads chord changes and kicks,
// and on a lone instrument after a silent lead-in it can land a beat into the silence.
function barOneAtFirstNote(g, buffer) {
  if (!buffer || g.beats.length < 2) return g;
  const on = firstOnset(buffer);
  const i = nearestIndex(g.beats, on);
  const period = 60 / gridBpm(g);
  if (i >= 0 && Math.abs(g.beats[i] - on) < 0.4 * period) g.first = i;
  return g;
}

async function liveFindGrid(source) {
  if (gridJobs.has(source.id)) return gridJobs.get(source.id);
  const job = (async () => {
    $('gridLabel').textContent = 'Finding the beat…';
    const file = source.wav || source.file;
    const dur = source.duration || (live.take && live.take.source === source ? live.take.buffer.duration : 0);
    const est = await window.api.bpm({ file, duration: dur }).catch(() => null);
    const tr = await window.api.beats({ file, bpm: est || 120 }).catch(() => null);
    const buffer = live.take && live.take.source === source ? live.take.buffer : null;
    if (tr && tr.beats.length >= 4) {
      const { beats, added } = extendBeats(tr.beats, dur);
      source.grid = barOneAtFirstNote({ beats, first: tr.downbeat + added, perBar: 4, bpm: tr.bpm, auto: true, v: 2 }, buffer);
    } else if (est) source.grid = gridFixed(est, buffer ? firstOnset(buffer) : 0, 4, dur);
    else source.grid = null;
    if (source.grid) { source.bpm = gridBpm(source.grid); source.bpmChecked = true; }
    save();
    return source.grid;
  })().finally(() => gridJobs.delete(source.id));
  gridJobs.set(source.id, job);
  const g = await job;
  if (live.take && live.take.source === source) {
    if (!g) toast('No steady beat found in this take. Type its BPM to draw a grid.');
    liveAfterGridChange();
  }
  return g;
}

function liveRenderGrid() {
  const g = live.take && live.take.source.grid;
  for (const id of ['gridEarlier', 'gridLater', 'gridHere', 'gridHalf', 'gridDouble', 'gridPerBar']) $(id).disabled = !g;
  for (const id of ['gridBpm', 'gridDetect', 'gridSnapBtn']) $(id).disabled = !live.take;
  $('gridSnapBtn').classList.toggle('on', live.snap);
  if (document.activeElement !== $('gridBpm')) $('gridBpm').value = g ? gridBpm(g).toFixed(1) : '';
  $('gridPerBar').value = g ? String(g.perBar) : '4';
  if (!gridJobs.has(live.take && live.take.source.id)) {
    const bars = g ? gridBars(g).filter((b) => b.n >= 1).length : 0;
    $('gridLabel').textContent = !live.take ? '' : g ? `${bars} bar${bars === 1 ? '' : 's'}${g.auto ? ' · tracked' : g.click ? ' · from the click' : ' · steady'}` : 'No grid';
  }
  $('metroFromTake').disabled = !g;
}

// After the grid moves: edges that were on bar lines follow them, and the loop length is re-read.
function liveAfterGridChange() {
  save();
  live.fit = liveGridFit();
  liveRenderGrid();
  liveDraw();
}

function liveGridEdit(fn) {
  const t = live.take;
  if (!t || !t.source.grid) return;
  fn(t.source.grid, t.buffer.duration);
  t.source.bpm = gridBpm(t.source.grid);
  liveAfterGridChange();
}

function liveShiftBar1(d) { liveGridEdit((g) => { g.first = Math.max(0, Math.min(g.beats.length - 1, g.first + d)); }); }
function liveBar1AtCursor() { liveGridEdit((g) => { g.first = nearestIndex(g.beats, live.sel ? live.sel.a : live.cursor); }); }
function liveDoubleTime() {
  liveGridEdit((g) => {
    const out = [];
    g.beats.forEach((t, i) => { out.push(t); if (i + 1 < g.beats.length) out.push(+((t + g.beats[i + 1]) / 2).toFixed(4)); });
    g.beats = out;
    g.first *= 2;
    g.bpm *= 2;
  });
}
function liveHalfTime() {
  liveGridEdit((g) => {
    if (g.beats.length < 4) return;
    const keep = mod(g.first, 2);
    const out = g.beats.filter((_, i) => i % 2 === keep);
    g.first = (g.first - keep) / 2;
    g.beats = out;
    g.bpm /= 2;
  });
}
function liveSetBpm(v) {
  const t = live.take;
  if (!t || !(v >= 30 && v <= 300)) return liveRenderGrid();
  const g = t.source.grid;
  const anchor = g ? g.beats[g.first] : (live.sel ? live.sel.a : live.cursor);
  t.source.grid = gridFixed(v, anchor, g ? g.perBar : 4, t.buffer.duration);
  t.source.bpm = v;
  liveAfterGridChange();
}

// Snapping: bar lines, or beats with Shift; Alt (or Snap off) leaves the point free.
function liveSnap(t, e) {
  const g = live.take && live.take.source.grid;
  if (!g || !live.snap || (e && e.altKey)) return t;
  const list = e && e.shiftKey ? g.beats : gridBars(g).map((b) => b.t);
  const i = nearestIndex(list, t);
  return i < 0 ? t : list[i];
}

// What the selection is on the grid: its beats and BPM, and its bars when both edges are bar lines.
function liveGridFit() {
  const g = live.take && live.take.source.grid;
  if (!g || !live.sel) return null;
  const ia = g.beats.findIndex((t) => Math.abs(t - live.sel.a) < 0.003);
  const ib = g.beats.findIndex((t) => Math.abs(t - live.sel.b) < 0.003);
  if (ia < 0 || ib <= ia) return null;
  const beats = ib - ia;
  const onBars = mod(ia - g.first, g.perBar) === 0 && beats % g.perBar === 0;
  return { beats, bpm: (60 * beats) / (live.sel.b - live.sel.a), bars: onBars ? beats / g.perBar : null, fromBar: onBars ? (ia - g.first) / g.perBar + 1 : null };
}

// ---------- the take editor ----------
function liveDraw() {
  const cv = $('liveWave');
  const w = (cv.width = Math.max(1, cv.clientWidth * devicePixelRatio));
  const h = (cv.height = Math.max(1, cv.clientHeight * devicePixelRatio));
  const g = cv.getContext('2d');
  g.clearRect(0, 0, w, h);
  const t = live.take;
  if (!t) {
    $('liveSelLabel').textContent = '';
    return;
  }
  const d = t.buffer.duration;
  const x = (s) => (s / d) * w;
  if (live.sel) {
    g.fillStyle = 'rgba(255, 90, 54, .22)';
    g.fillRect(x(live.sel.a), 0, x(live.sel.b) - x(live.sel.a), h);
  }
  const grid = t.source.grid;
  if (grid) {
    g.fillStyle = 'rgba(255, 255, 255, .09)';
    for (const b of grid.beats) g.fillRect(Math.round(x(b)), 0, 1, h);
  }
  if (!live.peaks || live.peaks.buffer !== t.buffer || live.peaks.w !== Math.floor(w)) live.peaks = { buffer: t.buffer, w: Math.floor(w), data: livePeaks(t.buffer, Math.floor(w)) };
  const peaks = live.peaks.data;
  g.fillStyle = '#ff5a36';
  for (let i = 0; i < peaks.length / 2; i++) {
    const lo = peaks[2 * i];
    const hi = peaks[2 * i + 1];
    g.fillRect(i, h / 2 - hi * h * 0.48, 1, Math.max(1, (hi - lo) * h * 0.48));
  }
  if (grid) {
    // Bar lines over the waveform, numbered from bar 1; labels thin out when bars get narrow.
    const bars = gridBars(grid);
    const barPx = bars.length > 1 ? (x(bars[bars.length - 1].t) - x(bars[0].t)) / (bars.length - 1) : w;
    let every = 1;
    while (barPx * every < 26 * devicePixelRatio) every *= 2;
    const fs = Math.round(10 * devicePixelRatio);
    g.font = `${fs}px Consolas, monospace`;
    g.textBaseline = 'top';
    for (const b of bars) {
      const bx = Math.round(x(b.t));
      const labeled = b.n >= 1 && (b.n - 1) % every === 0;
      g.fillStyle = b.n === 1 ? 'rgba(61, 220, 151, .9)' : labeled ? 'rgba(255, 255, 255, .55)' : 'rgba(255, 255, 255, .28)';
      g.fillRect(bx, 0, Math.max(1, Math.round(devicePixelRatio)), h);
      if (labeled) {
        const label = String(b.n);
        const tw = g.measureText(label).width;
        g.fillStyle = 'rgba(12, 13, 16, .85)';
        g.fillRect(bx + 1, 0, tw + 6 * devicePixelRatio, fs + 4 * devicePixelRatio);
        g.fillStyle = b.n === 1 ? '#3ddc97' : '#e7e8ec';
        g.fillText(label, bx + 4 * devicePixelRatio, 2 * devicePixelRatio);
      }
    }
  }
  if (live.sel) {
    g.fillStyle = '#fff';
    g.fillRect(x(live.sel.a) - 1, 0, 2, h);
    g.fillRect(x(live.sel.b) - 1, 0, 2, h);
  }
  const p = live.player ? livePlayhead() : live.cursor;
  g.fillStyle = '#3ddc97';
  g.fillRect(x(p) - 1, 0, 2, h);
  const [a, b] = liveRange();
  const f = live.fit;
  const fit = !f ? '' : f.bars ? ` · bar${f.bars === 1 ? ` ${f.fromBar}` : `s ${f.fromBar}–${f.fromBar + f.bars - 1}`} (${f.bars} bar${f.bars === 1 ? '' : 's'}) at ${f.bpm.toFixed(1)} BPM`
    : ` · ${f.beats} beat${f.beats === 1 ? '' : 's'} at ${f.bpm.toFixed(1)} BPM`;
  $('liveSelLabel').textContent = live.sel ? `${fmt(a)} → ${fmt(b)} (${(b - a).toFixed(2)} s)${fit}` : `whole take · ${d.toFixed(2)} s`;
}

// Peaks (min, max pairs) of a buffer over n columns, mixed to mono.
function livePeaks(buffer, n) {
  const out = new Float32Array(2 * n);
  const chans = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const per = buffer.length / n;
  for (let i = 0; i < n; i++) {
    let lo = 0;
    let hi = 0;
    const s0 = Math.floor(i * per);
    const s1 = Math.min(buffer.length, Math.floor((i + 1) * per));
    for (let s = s0; s < s1; s++) {
      let v = 0;
      for (const c of chans) v += c[s];
      v /= chans.length;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    out[2 * i] = lo;
    out[2 * i + 1] = hi;
  }
  return out;
}

function wireLiveWave() {
  const cv = $('liveWave');
  const at = (e) => {
    const box = cv.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) * (live.take ? live.take.buffer.duration : 0);
  };
  cv.addEventListener('mousedown', (e) => {
    if (!live.take) return;
    const t = at(e);
    const px = (s) => (s / live.take.buffer.duration) * cv.clientWidth;
    const x = e.clientX - cv.getBoundingClientRect().left;
    // Grab an edge of the selection to adjust it; anywhere else starts a new one.
    if (live.sel && Math.abs(px(live.sel.a) - x) < 7) live.drag = { edge: 'a' };
    else if (live.sel && Math.abs(px(live.sel.b) - x) < 7) live.drag = { edge: 'b' };
    else { live.drag = { from: t, snapFrom: liveSnap(t, e) }; live.sel = { a: t, b: t }; }
    live.fit = null;
    liveDraw();
  });
  window.addEventListener('mousemove', (e) => {
    if (!live.drag || !live.take) return;
    const t = liveSnap(at(e), e);
    if (live.drag.edge) live.sel[live.drag.edge] = t;
    else {
      let from = live.drag.snapFrom;
      let to = t;
      // Less than a bar dragged: fall back to beats rather than collapse onto one bar line.
      if (to === from && Math.abs(at(e) - live.drag.from) > 0.05) { from = liveSnap(live.drag.from, { shiftKey: true }); to = liveSnap(at(e), { shiftKey: true }); }
      live.sel = { a: Math.min(from, to), b: Math.max(from, to) };
    }
    if (live.sel.a > live.sel.b) { live.sel = { a: live.sel.b, b: live.sel.a }; live.drag.edge = live.drag.edge === 'a' ? 'b' : 'a'; }
    liveDraw();
  });
  window.addEventListener('mouseup', (e) => {
    if (!live.drag) return;
    const wasClick = !live.drag.edge && live.sel && live.sel.b - live.sel.a < 0.02;
    if (wasClick) { live.cursor = live.drag.from; live.sel = null; }
    live.drag = null;
    live.fit = liveGridFit();
    if (live.player) livePlay(true);
    liveDraw();
  });
  cv.addEventListener('dblclick', () => { live.sel = null; live.fit = null; live.cursor = 0; liveDraw(); });
  new ResizeObserver(liveDraw).observe(cv);
}

function livePlayhead() {
  const p = live.player;
  const el = (ctx.currentTime - p.t0);
  return p.loop ? p.a + (el % (p.b - p.a)) : Math.min(p.b, p.a + el);
}

function liveStopPlay() {
  const p = live.player;
  if (!p) return;
  live.player = null;
  p.src.onended = null;
  const t = ctx.currentTime;
  try {
    p.gain.gain.setValueAtTime(p.gain.gain.value, t);
    p.gain.gain.linearRampToValueAtTime(0, t + 0.01);
    p.src.stop(t + 0.015);
  } catch {}
  $('livePlayBtn').textContent = '▶ Play';
  liveDraw();
}

// Plays the selection (or the take from the cursor), looping it when Loop is on. `restart` replays
// with the current settings if something is already playing.
function livePlay(restart) {
  if (!live.take) return;
  if (live.player && !restart) return liveStopPlay();
  liveStopPlay();
  if (ctx.state !== 'running') ctx.resume();
  let [a, b] = liveRange();
  if (!live.sel && !live.loop) a = live.cursor < b - 0.05 ? live.cursor : 0;
  const src = ctx.createBufferSource();
  const gain = ctx.createGain();
  src.buffer = live.take.buffer;
  const t0 = ctx.currentTime;
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(1, t0 + 0.004);
  src.connect(gain).connect(master);
  if (live.loop) {
    src.loop = true;
    src.loopStart = a;
    src.loopEnd = b;
    src.start(t0, a);
  } else src.start(t0, a, b - a);
  src.onended = () => { if (live.player && live.player.src === src) { live.player = null; $('livePlayBtn').textContent = '▶ Play'; liveDraw(); } };
  live.player = { src, gain, t0, a, b, loop: live.loop };
  $('livePlayBtn').textContent = '■ Stop';
}

function liveSetLoop(on) {
  live.loop = on;
  $('liveLoopBtn').classList.toggle('on', on);
  if (live.player) livePlay(true);
}

// Moves the selection onto whole beats: starts on the first hit, runs a power of two of beats.
async function liveFit() {
  const t = live.take;
  if (!t) return;
  const g = t.source.grid;
  if (g) {
    // With a grid: the selection (or the bar under the cursor) onto whole bars.
    const bars = gridBars(g).map((b) => b.t);
    const [a0, b0] = live.sel ? liveRange() : [live.cursor, live.cursor];
    let ia = nearestIndex(bars, a0);
    let ib = nearestIndex(bars, b0);
    if (!live.sel) { ia = Math.max(0, bars.findLastIndex((v) => v <= a0 + 0.002)); ib = ia + 1; }
    if (ib <= ia) ib = ia + 1;
    if (ib >= bars.length) return toast('There is no whole bar there.');
    live.sel = { a: bars[ia], b: bars[ib] };
    live.fit = liveGridFit();
    liveSetLoop(true);
    return liveDraw();
  }
  const [a, b] = liveRange();
  const sr = t.buffer.sampleRate;
  const chans = liveSlice(t.buffer, a, b);
  const sub = ctx.createBuffer(chans.length, chans[0].length, sr);
  chans.forEach((c, k) => sub.copyToChannel(c, k));
  const lp = analyzeLoop(sub, await sourceTempo(t.source.id));
  if (!lp.beats) return toast('No steady beat found in that part of the take. Drag the loop by hand instead.');
  live.sel = { a: a + lp.start, b: a + lp.end };
  live.fit = { beats: lp.beats, bpm: lp.bpm };
  liveSetLoop(true);
  liveDraw();
}

async function liveCrop() {
  const t = live.take;
  if (!t || !live.sel) return toast('Drag across the waveform to choose what to keep.');
  const [a, b] = liveRange();
  await liveSaveTake(liveSlice(t.buffer, a, b), `${t.source.title.replace(/ \(crop\)$/, '')} (crop)`);
}

// The pad a take goes to: the selected pad if it is empty, else the first empty pad on the page.
function liveTargetPad() {
  if (!state.pads[selected]) return selected;
  const empty = pageSlots(page).find((i) => !state.pads[i]);
  return empty != null ? empty : selected;
}

async function liveToPad(keys) {
  const t = live.take;
  if (!t) return toast('Record or pick a take first.');
  const [a, b] = liveRange();
  const target = liveTargetPad();
  await doCut(target, a, b, t.source, { label: t.source.title });
  const clip = state.pads[target];
  if (!clip || !clip.id) return;
  const buf = rt[target].buffer;
  // With Loop on, the pad loops exactly what was selected.
  if (live.loop && buf) setLoop(target, { start: 0, end: buf.duration, beats: live.fit ? live.fit.beats : null, bpm: live.fit ? live.fit.bpm : null, beatLen: null }, true);
  select(target);
  const name = KEYS[target % N].toUpperCase();
  if (keys) {
    setKeysMode(true);
    toast(`On pad ${name}, played by the keyboard keys (C4 plays it as recorded).`);
  } else toast(`On pad ${name}${live.loop ? ', looping' : ''}.`);
}

// Chops the take (or the selection) across the empty pads of this page, with Auto cut.
async function liveChop() {
  const t = live.take;
  if (!t) return;
  const sel = live.sel ? liveRange() : null;
  if (!currentSource || currentSource.id !== t.source.id) {
    setSource(t.source);
    await new Promise((r) => srcVideo.addEventListener('loadedmetadata', r, { once: true }));
  }
  [markIn, markOut] = sel || [null, null];
  renderMarks();
  const mode = $('autoMode').value;
  const len = $('autoLen').value;
  $('autoMode').value = $('liveChopMode').value;
  $('autoLen').value = '0';
  try { return await autoCut(); } finally { $('autoMode').value = mode; $('autoLen').value = len; }
}

// ---------- output device and buffer ----------
function saveAudioPrefs() { localStorage.setItem('mixmage.audio', JSON.stringify(audioPrefs)); }

async function liveRenderOutputs() {
  const sel = $('audioOut');
  const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  sel.innerHTML = '';
  const add = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; o.title = text; sel.appendChild(o); };
  add('', live.defaultOut ? `Windows default: ${live.defaultOut.replace(/\s*\([^)]*\)\s*$/, '')}` : 'Windows default');
  for (const d of outs) add(d.deviceId, d.label.replace(/\s*\([^)]*\)\s*$/, '') + (/virtual|voicemeeter|cable/i.test(d.label) ? ' (virtual)' : ''));
  if (audioPrefs.sinkId && !outs.some((d) => d.deviceId === audioPrefs.sinkId)) add(audioPrefs.sinkId, `${audioPrefs.sinkLabel || 'Saved output'} (not connected)`);
  sel.value = audioPrefs.sinkId || '';
  metroRenderOutputs(outs);
  $('audioLatency').value = audioPrefs.latency === 'safe' ? 'safe' : 'low';
  liveRenderDelay();
}

function liveRenderDelay() {
  if (live.asio) {
    const a = live.asio;
    const s = asioPlay.stats;
    // Mixmage's own sound: its buffer in the helper and the driver's output, plus Chromium's render
    // block (about 10 ms) that this cannot see.
    const own = s && s.target ? ` · pads ≈ ${Math.round(((s.fill + a.outLatency) / a.rate) * 1000 + 10)} ms` : '';
    $('audioDelay').textContent = `ASIO: inputs ≈ ${(((a.inLatency + a.outLatency) / a.rate) * 1000).toFixed(1)} ms${own}`;
    return;
  }
  const input = Math.max(0, ...[...live.opened.values()].map((d) => d.stream.getAudioTracks()[0].getSettings().latency || 0));
  const ms = Math.round((input + ctx.baseLatency + (ctx.outputLatency || 0)) * 1000);
  $('audioDelay').textContent = `monitor ≈ ${ms} ms`;
}

async function liveSetOutput(id) {
  try {
    await ctx.setSinkId(id);
    audioPrefs.sinkId = id || undefined;
    const o = $('audioOut').selectedOptions[0];
    audioPrefs.sinkLabel = id && o ? o.textContent : undefined;
    saveAudioPrefs();
    if (!id) { live.defaultOut = null; await followDefaultOutput(); }
  } catch (e) {
    toast(`Could not switch output: ${e.message}`);
    $('audioOut').value = audioPrefs.sinkId || '';
  }
  setTimeout(liveRenderDelay, 600);
}

// With Output on "Windows default", everything Mixmage plays (pads, decks, video, monitoring, the click
// on "Same as Mixmage") goes to the device Windows calls default, and moves when that changes: a running
// audio context does not move by itself. Chromium lists the default as "Default - <device name>".
async function followDefaultOutput() {
  if (audioPrefs.sinkId) return; // an output picked in Mixmage stays
  const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
  const def = outs.find((d) => d.deviceId === 'default');
  if (!def || !def.label) return;
  const name = def.label.replace(/^Default\s*-\s*/, '');
  const dev = outs.find((d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && d.label === name);
  const id = dev ? dev.deviceId : '';
  if (live.defaultOut === name && ctx.sinkId === id) return;
  const first = live.defaultOut == null;
  try { await ctx.setSinkId(id); } catch (e) { toast(`Could not follow the Windows default output: ${e.message}`); return; }
  live.defaultOut = name;
  if (!first) toast(`Playing on ${name.replace(/\s*\([^)]*\)\s*$/, '')} (the Windows default).`);
  const o = $('audioOut').querySelector('option[value=""]');
  if (o) o.textContent = `Windows default: ${name.replace(/\s*\([^)]*\)\s*$/, '')}`;
  setTimeout(liveRenderDelay, 600);
}

// The buffer is fixed when the audio context is made, so a change reloads the page (state is saved first).
async function liveSetLatency(v) {
  if (v === (audioPrefs.latency === 'safe' ? 'safe' : 'low')) return;
  if (live.recording || !confirm('Restart Mixmage\'s audio with the new buffer? Playing sound stops for a moment.')) {
    $('audioLatency').value = audioPrefs.latency === 'safe' ? 'safe' : 'low';
    return;
  }
  audioPrefs.latency = v;
  saveAudioPrefs();
  clearTimeout(saveTimer);
  await window.api.save(state);
  location.reload();
}

// ---------- tabs and controller ----------
function showSourceTab(name) {
  const isLive = name === 'live';
  document.body.classList.toggle('liveTab', isLive);
  for (const b of document.querySelectorAll('.srcTab')) b.classList.toggle('on', b.dataset.tab === name);
  $('livePanel').hidden = !isLive;
  if (isLive) { liveStart().catch(() => {}); liveRenderTakes(); requestAnimationFrame(liveDraw); }
}

function setLiveLearning(on) {
  live.learning = on;
  $('liveLearnBtn').classList.toggle('on', on);
  const k = state.midiActions && state.midiActions.rec;
  $('liveLearnBtn').textContent = on ? 'Press a controller button…' : 'Learn record button';
  $('liveLearnBtn').title = `Bind a controller button or pad to start and stop takes. Now: ${k ? k.replace('note:', 'note ').replace('cc:', 'CC ') : 'not set'}.`;
}

// Called by pageControl for every controller button press; true when it was the record button.
function liveMidi(key) {
  if (live.learning) {
    for (const k of ['prev', 'next']) if (state.midiActions[k] === key) delete state.midiActions[k];
    state.midiActions.rec = key;
    save();
    setLiveLearning(false);
    toast('Record button learned.');
    return true;
  }
  if (state.midiActions.rec === key) { liveRecord(); return true; }
  return false;
}

function initLive() {
  for (const b of document.querySelectorAll('.srcTab')) b.addEventListener('click', () => showSourceTab(b.dataset.tab));
  $('liveRecBtn').addEventListener('click', liveRecord);
  $('liveToPad').checked = !!liveCfg().toPad;
  $('liveToPad').addEventListener('change', (e) => { liveCfg().toPad = e.target.checked; save(); });
  $('liveLearnBtn').addEventListener('click', () => setLiveLearning(!live.learning));
  $('liveAddStrip').addEventListener('click', () => liveStart().then(liveAddStrip, () => {}));
  $('liveRescan').addEventListener('click', async () => { try { await liveStart(); await liveScan(); await liveWire(); toast(`${live.devices.length} audio input${live.devices.length === 1 ? '' : 's'} found.`); } catch {} });
  $('liveTakes').addEventListener('change', (e) => e.target.value && liveSelectTake(e.target.value));
  $('liveTakeName').addEventListener('input', (e) => {
    if (!live.take) return;
    live.take.source.title = e.target.value;
    save();
    renderSources();
    const o = $('liveTakes').selectedOptions[0];
    if (o) o.textContent = `${e.target.value} · ${fmt(live.take.source.duration)}`;
  });
  $('liveDelTake').addEventListener('click', liveDeleteTake);
  $('livePlayBtn').addEventListener('click', () => livePlay());
  $('liveLoopBtn').addEventListener('click', () => liveSetLoop(!live.loop));
  $('liveFitBtn').addEventListener('click', liveFit);
  $('gridSnapBtn').addEventListener('click', () => { live.snap = !live.snap; state.live.snap = live.snap; save(); liveRenderGrid(); });
  $('gridEarlier').addEventListener('click', () => liveShiftBar1(-1));
  $('gridLater').addEventListener('click', () => liveShiftBar1(1));
  $('gridHere').addEventListener('click', liveBar1AtCursor);
  $('gridHalf').addEventListener('click', liveHalfTime);
  $('gridDouble').addEventListener('click', liveDoubleTime);
  $('gridBpm').addEventListener('change', (e) => liveSetBpm(Number(e.target.value)));
  $('gridPerBar').addEventListener('change', (e) => liveGridEdit((g) => { g.perBar = Number(e.target.value); }));
  $('gridDetect').addEventListener('click', () => { if (live.take) { live.take.source.grid = null; liveFindGrid(live.take.source); } });
  live.snap = liveCfg().snap !== false;
  $('liveCropBtn').addEventListener('click', liveCrop);
  $('liveToPadBtn').addEventListener('click', () => liveToPad(false));
  $('liveToKeysBtn').addEventListener('click', () => liveToPad(true));
  $('liveChopBtn').addEventListener('click', liveChop);
  $('liveOpenBtn').addEventListener('click', () => { if (live.take) { setSource(live.take.source); showSourceTab('video'); } });
  $('audioOut').addEventListener('change', (e) => liveSetOutput(e.target.value));
  wireMetro();
  wireAsio();
  navigator.mediaDevices.addEventListener('devicechange', () => followDefaultOutput().catch(() => {}));
  followDefaultOutput().catch(() => {});
  if (metroCfg().mode === 'on') metroCfg().mode = 'off'; // never start clicking by itself at launch
  metroRender();
  $('audioLatency').addEventListener('change', (e) => liveSetLatency(e.target.value));
  wireLiveWave();
  setLiveLearning(false);
  liveRenderTakes();
  liveRenderGrid();
  const last = liveTakes().pop();
  if (last) liveSelectTake(last.id);
  setInterval(liveTick, 50);
}

// Smoke-test only (Chromium's fake microphone): record a take, edit it, and send it to pads and keys.
window.__smokeLive = async () => {
  const out = {};
  addPage(); // a page of its own, so the pad and the chops have room
  showSourceTab('live');
  await liveStart();
  out.devices = live.devices.length;
  out.audio = { buffer: $('audioLatency').value, baseMs: +(ctx.baseLatency * 1000).toFixed(1), outputs: $('audioOut').options.length, delay: $('audioDelay').textContent };
  const smon = live.strips[0].el.querySelector('.smon');
  smon.value = 'rec'; smon.dispatchEvent(new Event('change'));
  out.recOnly = liveCfg().strips[0].monitor === 'rec' && live.strips[0].rec.gain.value > 0.5 || liveCfg().strips[0].monitor === 'rec';
  smon.value = 'off'; smon.dispatchEvent(new Event('change'));
  out.strips = live.strips.map((s) => ({ ch: s.cfg.ch, ok: !!s.dev }));
  for (const s of liveCfg().strips) s.armed = false;
  liveCfg().strips[0].armed = true;
  const before = liveTakes().length;
  await liveRecord();
  out.recording = !!live.recording;
  await new Promise((r) => setTimeout(r, 1500));
  await liveRecord();
  const take = liveTakes()[liveTakes().length - 1];
  out.take = take && { added: liveTakes().length === before + 1, seconds: +take.duration.toFixed(2), decoded: live.take ? +live.take.buffer.duration.toFixed(2) : 0, selected: live.take && live.take.source.id === take.id };
  // Crop 0.2–1.0 s to a new take.
  live.sel = { a: 0.2, b: 1.0 };
  await liveCrop();
  out.crop = live.take && +live.take.buffer.duration.toFixed(2);
  // The crop to a pad, looping.
  live.sel = null;
  liveSetLoop(true);
  livePlay();
  await new Promise((r) => setTimeout(r, 1000));
  out.previewLooping = !!live.player && live.player.loop;
  liveStopPlay();
  const pad = liveTargetPad();
  await liveToPad(true);
  const clip = state.pads[pad];
  out.pad = clip && { mode: clip.mode, seconds: rt[pad].buffer && +rt[pad].buffer.duration.toFixed(2), loopEnd: clip.loop && +clip.loop.end.toFixed(2), keys: keysMode };
  playNote(pad, 67, 1);
  await new Promise((r) => setTimeout(r, 200));
  out.notePlays = keyVoices.has(67);
  stopNote(67, true);
  setKeysMode(false);
  liveSetLoop(false);
  // Equal chops of the first take onto what is left of the page.
  await liveSelectTake(take.id);
  $('liveChopMode').value = 'equal';
  out.chopped = await liveChop();
  // Bar grid on a synthetic 120 BPM take (16 s): a low thump on each downbeat, clicks on the beats.
  {
    const sr = ctx.sampleRate;
    const n = sr * 16;
    const L = new Float32Array(n);
    for (let k = 0; k < 32; k++) {
      const t0 = 0.5 + k * 0.5;
      const down = k % 4 === 0;
      for (let i = 0; i < sr * 0.25; i++) {
        const t = i / sr;
        L[Math.floor(t0 * sr) + i] += (down ? 0.9 * Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t * 14) : 0) + 0.5 * Math.sin(2 * Math.PI * (down ? 220 : 880) * t) * Math.exp(-t * 40);
      }
    }
    await liveSaveTake([L], 'Grid · take');
    const g = await liveFindGrid(live.take.source);
    const bars = g ? gridBars(g) : [];
    const one = bars.find((b) => b.n === 1);
    live.sel = { a: liveSnap(2.3), b: liveSnap(5.6) };
    live.fit = liveGridFit();
    const fitBars = live.fit && live.fit.bars;
    const bpm0 = g && gridBpm(g);
    liveDoubleTime();
    const doubled = gridBpm(live.take.source.grid);
    liveHalfTime();
    const halved = gridBpm(live.take.source.grid);
    const first0 = live.take.source.grid.first;
    liveShiftBar1(1);
    const shifted = live.take.source.grid.first - first0;
    liveDraw();
    out.grid = g && { bpm: +bpm0.toFixed(1), bars: bars.filter((b) => b.n >= 1).length, bar1: one && one.t, sel: [+live.sel.a.toFixed(2), +live.sel.b.toFixed(2)], fitBars, doubled: +doubled.toFixed(1), halved: +halved.toFixed(1), shifted, saved: !!state.sources.find((s) => s.id === live.take.source.id).grid };
    // Unaccented clicks at 140 BPM after 1.3 s of silence: bar 1 must be the first note, not the silence.
    {
      const n2 = sr * 12;
      const S = new Float32Array(n2);
      for (let t0 = 1.3; t0 < 11.5; t0 += 60 / 140) for (let i = 0; i < sr * 0.12; i++) S[Math.floor(t0 * sr) + i] += 0.6 * Math.sin(2 * Math.PI * 440 * (i / sr)) * Math.exp(-(i / sr) * 30);
      await liveSaveTake([S], 'Lead-in · take');
      const g2 = await liveFindGrid(live.take.source);
      const b1 = g2 && gridBars(g2).find((b) => b.n === 1);
      out.leadIn = { bpm: g2 && +gridBpm(g2).toFixed(1), bar1: b1 && +b1.t.toFixed(3) };
    }
  }
  // Metronome: a take recorded to a 120 BPM click with a 1-bar count-in gets its grid from the click.
  {
    const m = metroCfg();
    Object.assign(m, { mode: 'rec', bpm: 120, perBar: 4, countIn: 1 });
    await liveRecord();
    const counting = $('liveRecBtn').textContent;
    await new Promise((r) => setTimeout(r, 800));
    const clickedBeforeBar1 = metro.running && metro.beat > 0;
    await new Promise((r) => setTimeout(r, 2600));
    const afterCount = $('liveRecBtn').textContent;
    await liveRecord();
    const g = live.take.source.grid;
    const one = g && gridBars(g).find((b) => b.n === 1);
    out.metro = { counting, afterCount, clickedBeforeBar1, stopped: !metro.running, click: !!(g && g.click), bpm: g && +gridBpm(g).toFixed(2), bar1: one && +one.t.toFixed(3), seconds: +live.take.buffer.duration.toFixed(2) };
    m.mode = 'off';
  }
  // ASIO monitoring: endpoint sides map to ASIO channels; Speakers moves off Windows audio while it is on.
  {
    const umc = (n) => `IN ${n} (2- BEHRINGER UMC 404HD 192k)`;
    const info = { inputs: ['In 1', 'In 2', 'In 3', 'In 4'], outputs: ['Out 1', 'Out 2', 'Out 3', 'Out 4'] };
    const keep = { strips: liveCfg().strips, devices: live.devices, out: asioPrefs().out };
    live.devices = [{ label: umc('1-2') }, { label: umc('3-4') }];
    liveCfg().strips = [{ device: umc('1-2'), ch: 'R', monitor: true }, { device: umc('3-4'), ch: 'LR', monitor: true }, { device: umc('3-4'), ch: 'L', monitor: 'rec' }];
    asioPrefs().out = 2;
    const m = asioMatrix(info);
    const was = live.asio;
    live.asio = info;
    const onAsio = monGains({ monitor: true });
    live.asio = was;
    out.asio = { inputs: asioInputsOf({ device: umc('3-4'), ch: 'R' }), m: m.map((r) => r.join('')).join(' '), onAsio, offAsio: monGains({ monitor: true }), helper: (await window.api.asioList()).length >= 0 };
    liveCfg().strips = keep.strips;
    live.devices = keep.devices;
    asioPrefs().out = keep.out;
  }
  // Tidy up: delete the five takes.
  const realConfirm = window.confirm;
  window.confirm = () => true;
  await liveDeleteTake();
  await liveDeleteTake();
  await liveDeleteTake();
  await liveDeleteTake();
  await liveDeleteTake();
  window.confirm = realConfirm;
  out.takesLeft = liveTakes().length - before;
  showSourceTab('video');
  return out;
};
