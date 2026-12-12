const { contextBridge, ipcRenderer } = require('electron');

// A sender worklet's direct port to the main process (see 'pcm:port' in main.js): handed to the page
// with window.postMessage, since contextBridge cannot carry a MessagePort.
ipcRenderer.on('pcm:port', (e, kind) => window.postMessage({ mixmagePcmPort: kind }, '*', e.ports));

contextBridge.exposeInMainWorld('api', {
  pcmPort: (kind) => ipcRenderer.send('pcm:port', kind),
  load: () => ipcRenderer.invoke('state:load'),
  save: (state) => ipcRenderer.invoke('state:save', state),
  addSource: (url) => ipcRenderer.invoke('source:add', url),
  removeSource: (id) => ipcRenderer.invoke('source:remove', id),
  cut: (opts) => ipcRenderer.invoke('clip:cut', opts),
  findHits: (opts) => ipcRenderer.invoke('source:hits', opts),
  search: (q) => ipcRenderer.invoke('yt:search', q),
  findSounds: (opts) => ipcRenderer.invoke('source:sounds', opts),
  level: (opts) => ipcRenderer.invoke('media:level', opts),
  bpm: (opts) => ipcRenderer.invoke('media:bpm', opts),
  beats: (opts) => ipcRenderer.invoke('media:beats', opts),
  saveRecording: (bytes, title) => ipcRenderer.invoke('rec:save', bytes, title),
  removeRecording: (id) => ipcRenderer.invoke('rec:remove', id),
  audio: (clipId) => ipcRenderer.invoke('clip:audio', clipId),
  removeClip: (clipId) => ipcRenderer.invoke('clip:remove', clipId),
  saveTake: (bytes, meta) => ipcRenderer.invoke('live:save', bytes, meta),
  takeAudio: (id) => ipcRenderer.invoke('live:audio', id),
  asioList: () => ipcRenderer.invoke('asio:list'),
  asioStart: (opts) => ipcRenderer.invoke('asio:start', opts),
  asioSend: (line) => ipcRenderer.invoke('asio:send', line),
  asioStop: () => ipcRenderer.invoke('asio:stop'),
  onAsio: (cb) => ipcRenderer.on('asio', (_e, m) => cb(m)),
  linkSend: (buf, rate) => ipcRenderer.send('link:pcm', buf, rate),
  asioPcm: (buf, rate) => ipcRenderer.send('asio:pcm', buf, rate),
  onLink: (cb) => ipcRenderer.on('link', (_e, m) => cb(m)),
  linkState: () => ipcRenderer.invoke('link:state'),
  linkPipe: () => ipcRenderer.invoke('link:pipe'),
  openFolder: () => ipcRenderer.invoke('folder:open'),
  onProgress: (cb) => ipcRenderer.on('progress', (_e, d) => cb(d)),
});
