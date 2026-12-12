// A soft, loopable ending for a post whose record stops dead: the last bar echoes out on the beat
// and fades to silence while the picture fades to black, and the start fades in from black, so the
// post plays naturally on a loop.
//   node scripts/soft-end.js <render.mp4> <aligned.mp4> <out.mp4> <bpm> [endAt]
// <render.mp4>: the app's render, made longer than the record (the tail is picture only).
// <aligned.mp4>: the same render with the record's own sound (scripts/original-audio.js); it ends
// where the record ends, which is found here as the start of the final silence.
// [endAt]: for a cut out of the middle of a record, where its sound should stop and echo out
// (seconds into the render), on a bar line; the record's own sound past it is dropped.
const { spawnSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');

const [render, aligned, out, bpmArg, endArg] = process.argv.slice(2);
if (!bpmArg) { console.error('usage: node scripts/soft-end.js <render.mp4> <aligned.mp4> <out.mp4> <bpm>'); process.exit(1); }
const beat = 60 / Number(bpmArg);
const probe = (args) => spawnSync(ffmpeg, ['-hide_banner', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 }).stderr;
const duration = (file) => { const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(probe(['-i', file])); return m[1] * 3600 + m[2] * 60 + Number(m[3]); };

const D = duration(render);
// Where the record stops: the start of a silence that runs to the end of the aligned file, if any.
const A = duration(aligned);
const silences = [...probe(['-i', aligned, '-af', 'silencedetect=noise=-45dB:d=0.2', '-f', 'null', '-'])
  .matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
const lastSilence = silences.filter((t) => t > A - 3).pop();
const E = endArg ? Number(endArg) : Math.min(lastSilence != null ? lastSilence : A, A);
if (D < E + 2) throw new Error(`the render (${D.toFixed(2)} s) needs at least 2 s of picture past the record's end (${E.toFixed(2)} s)`);
const L = Math.max(0, E - 4 * beat); // the last bar
const ms = (s) => Math.round(s * 1000);
const echoes = [1, 2, 3, 4, 6].map((k) => ms(k * beat)).join('|');
const decays = '0.55|0.4|0.3|0.2|0.12';
const fadeFrom = E - 0.25;
const filter = [
  `[1:a]atrim=0:${E.toFixed(3)},asetpts=N/SR/TB,afade=t=in:d=0.12,apad=whole_dur=${D.toFixed(3)}[dry]`,
  // The last bar again, silent itself (in_gain ~0), only its beat-spaced repeats heard.
  `[1:a]atrim=${L.toFixed(3)}:${E.toFixed(3)},asetpts=N/SR/TB,apad=pad_dur=${(D - L).toFixed(3)},aecho=0.001:0.9:${echoes}:${decays},adelay=${ms(L)}|${ms(L)},apad=whole_dur=${D.toFixed(3)}[wet]`,
  `[dry][wet]amix=inputs=2:normalize=0:duration=longest,atrim=0:${D.toFixed(3)},afade=t=out:st=${fadeFrom.toFixed(3)}:d=${(D - fadeFrom).toFixed(3)}[a]`,
  `[0:v]fade=t=in:d=0.3,fade=t=out:st=${(D - 1.6).toFixed(3)}:d=1.6[v]`,
].join(';');
const r = spawnSync(ffmpeg, ['-y', '-v', 'error', '-i', render, '-i', aligned, '-filter_complex', filter, '-map', '[v]', '-map', '[a]',
  '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', out], { encoding: 'utf8' });
if (r.status !== 0) { console.error(r.stderr); process.exit(1); }
console.log(`record ends at ${E.toFixed(2)} s; echo-out from ${L.toFixed(2)} s, fade to silence and black by ${D.toFixed(2)} s`);
console.log('wrote ' + out);
