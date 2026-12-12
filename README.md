# Mixmage

*The spellweaver of sound and vision.*

Mixmage is a desktop sampler, two-deck mixer and recorder for audio **and** video. Fetch a video,
cut it into pads, play the pads from a MIDI controller (built on a Launchkey Mini MK3), mix two
decks with tempo sync and a crossfader, and record the finished output, picture and sound together.
It is the digital, AI-era take on 1980s turntable mixing and sampling.

## Features

- **Pads with pages.** 16 pads a page, as many pages as a song needs. Drag to rearrange, Delete to
  clear, MIDI-learn any pad or page button.
- **Auto cut.** Cut a source on its hits, into equal bars at the source's own tempo, or into isolated
  sounds that play as instruments across the keyboard (pitch, speed, trim).
- **Clean playback.** Click-free starts, loops snapped to the tempo and zero crossings, level matching
  across sources, and a limiter on the output.
- **Two decks and a mixer.** BPM detection and sync, an equal-power crossfader, and a bass control
  for blends and bass cuts.
- **Beat box.** A synthesized 909-style kit (kick, clap, hats, off-beat bass) that follows the playing
  record's own tracked beats, so it stays with a live drummer, pumping the decks on every kick, plus a
  low-cut sweep for builds.
- **One viewer.** Shows whatever is playing, with dissolves between clips.
- **Music-video effects.** Presets by mood (Shroom, Rodeo, Archival film, VHS party, Neon club, Comic,
  Heat, Night vision, Noir, Brand duotone, Split on the beat, Dream, Disco space, Warp, Laser show,
  Cosmos) or any mix of single effects: zoom punch, shake, strobe, stutter, freeze, film, VHS, color
  grades, duotone, halftone, thermal, night vision, kaleidoscope, trails, warp stars, mirror-ball
  light, lasers, glow, split screen, picture in picture, double exposure, chroma key, and
  beat-timed text. They pulse on the song's tracked beats, show in the viewer and record into the
  output. Strobes are capped at 3 flashes a second.
- **Live instruments.** The 🎙️ Live tab records the audio interface's inputs (one strip per input:
  arm, name, pair and side, level meter, monitor). Armed inputs record together, each to its own take,
  a 24-bit WAV kept in the library with a moving-waveform video. Drag across a take to crop or loop it,
  fit the loop to whole beats, then send it to a pad, to the keys (pitched by semitone), or chop it
  across the page. A controller button can be learned to start and stop takes. Monitor per input:
  Speakers (heard through Mixmage, with Windows' audio delay) or Rec only (into Record output
  unheard, for playing over the interface's zero-delay direct monitor). The Output picker and
  Buffer setting (lowest delay by default) apply to all of Mixmage's sound. Each take gets a bar
  grid: every beat is tracked (it follows a player who drifts), bars are numbered from bar 1, and
  selections snap to bar lines (Shift: beats, Alt: free). Fix the grid with Bar 1 ◀ ▶, Bar 1 at
  cursor, a typed BPM, ÷2 / ×2 and beats per bar; the grid is saved with the take, and a bar-snapped
  loop sent to a pad keeps its bars and beats. A metronome (off, while recording, or on) counts
  takes in by 0-2 bars (recorded, for pickups) and lays the take's grid from the click, its output
  and input delay taken off. The click goes straight to an output (its own if chosen, for
  headphones), never into takes or Record output; only a microphone near speakers would hear it. Chromium opens two
  channels per device, so a 4-input interface such as the UMC404HD is used as its "IN 1-2" and
  "IN 3-4" endpoints.
- **Recording.** Record pads into a deck, or record the final output with titles to MP4.
- **YouTube search** from the address box.

## Setup

Requires Node.js 18 or newer.

```
npm install     # also downloads yt-dlp into bin/
npm start
```

Your library lives in `Videos/Video Sampler` (the app's original name).

#### ASIO: monitoring and playing through the interface's driver

Mixmage plays through Chromium's audio engine, which goes through Windows' shared audio path:
around 50 ms from an input to the speakers on a UMC404HD. In the Live tab, **Monitor → ASIO: <your
interface's driver>** monitors inputs set to *Speakers* inside the interface's own ASIO driver
instead, like a DAW does: about 6 ms at a 64-sample buffer. Everything else Mixmage plays (pads,
decks, keys, video sound and the click) goes through the driver too, streamed from the audio thread
into a short buffer that follows the clock difference: about 20-30 ms from a pad press to the
interface's outputs, against about 55 ms through Windows audio (Chromium still makes the sound, in
its ~10 ms blocks). Pick the buffer (32-256 samples) and which outputs it plays on beside it; ⚙
opens the driver's settings; the row shows both delays. Takes, Record output and the XCaster link
are not affected. Set Mixmage's Output to the interface's own outputs too, so both share one clock.
While Mixmage holds an ASIO driver, other programs (Ableton and so on) cannot use it; set Monitor
back to *Windows audio* to let go of it.

It is a small native helper, `bin/mixmage-asio.exe`, built from `native/asio-monitor.cpp` with the
Visual Studio C++ build tools (`npm run asio`; `npm run dist` builds it first). ASIO is a trademark
of Steinberg Media Technologies GmbH.

### Direct link to XCaster

[XCaster](https://github.com/awizardxch/xCaster) (the X Spaces host) can take Mixmage's whole mix
straight from Mixmage: in XCaster pick **Aux 1 → Mixmage (direct link)**. The audio row's
**🔗 XCaster** lights up while it is connected. It carries what Record output records (the limiter's
output and inputs on *Rec only*), taken from the audio thread, so there is no virtual cable and no
Windows output and input in between: about 45 ms from Mixmage to XCaster's mixer, against 142 ms
through VB-Cable on the same machine. Mixmage sends only while XCaster is connected.

The link is a local pipe, `\\.\pipe\mixmage-link` (`MIXMAGE_LINK_PIPE` overrides it), that Mixmage
serves. Each packet is a 16-byte header, `MXL1` then the sample rate, frame count and channel count
as little-endian u32, followed by frames × channels float32 samples, interleaved. Any program can
read it the same way.

## Building the Windows app

```
npm run dist    # dist/Mixmage-Setup-<version>.exe, plus dist/win-unpacked/Mixmage.exe
```

The installer is per-user (no admin), installs to `%LOCALAPPDATA%\Programs\Mixmage`, and adds Start
menu and desktop shortcuts. ffmpeg and `src/beats.js` are unpacked beside the asar archive, and
yt-dlp ships in `resources/bin`. The installed app uses the same library and settings as `npm start`.
YouTube fetching still needs Node.js on the PATH (yt-dlp uses it as its JavaScript runtime).
`npm run icon` redraws `build/icon.png`. Smoke-test a build with
`SMOKE_SRC=<synthetic mp4> dist/win-unpacked/Mixmage.exe --smoke`.

## Analysis tools

These measure a mix when you cannot listen to it, so a script or an agent can check its own work.

- `node scripts/analyze-mix.js <file>`: five frequency bands per half-second; flags anything that
  sticks out.
- `node scripts/study-mix.js <file> <t1,t2,...>` or `<file> scan`: studies a DJ set's tempo, bass
  swaps and level steadiness.
- `node scripts/captions.js <video id> [from] [to]`: prints a video's captions with times.
- `node scripts/key.js <file>`: the song's key and strongest bass notes.
- `node scripts/bars.js <library> <source id>`: each bar's root note and level, to read a song's form.
- `node scripts/vocals.js <library> <source id>`: which bars are sung, from where the voice sits in the stereo image.
- `node scripts/beats.js <file> <bpm hint>`: every beat, downbeat and bass root of a song, even one
  played by a live band whose tempo moves (the beat box follows these beats).
- `node scripts/sync-check.js <render> <song> <beats.json> <from> <to>`: whether the beat box's kick
  lands on the band's beats in a render.
- `node scripts/clip-sheet.js <library> <source id> <out.jpg>`: three labeled frames from every clip of a
  source, to spot titles, banners and credits to leave out.
- `node scripts/compare-mix.js <remix> <original> <from> <to>`: each frequency band's share in a remix
  against the original over the same music, to keep added parts subtle.
- `node scripts/original-audio.js <render> <original> <out> [originalTimeAtStart]`: lays a record's own
  sound under a rendered video, lined up to the millisecond.
- `node scripts/check-video.js <video>`: dark, washed-out and frozen stretches, and the flash rate.
- `.venv-whisper/Scripts/python.exe scripts/lyrics-align.py <audio> <lyrics.txt> <out.json> [model]`:
  when each lyric line is sung, from local speech-to-text (faster-whisper; set up with
  `py -3 -m venv .venv-whisper` and `pip install faster-whisper`). Nothing is uploaded.
- `node scripts/beat-phase.js <file> <bpm> <from> <to>`: whether added drums land on the song's beat.

`.claude/skills/mixmage-producer` is a skill that teaches an agent to produce finished pieces with
the app.

## A note on content

Mixmage plays clips of whatever you load into it. You are responsible for having the rights to use
the footage and music you sample, especially in anything you publish.
