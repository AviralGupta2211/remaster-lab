# Architecture

Remaster Lab is a single page with no framework. Heavy work runs in Web Workers; audio runs on the Web Audio API.

```
song file ─► decode (Web Audio) ─┬─► analysis worker (dsp.js) ─► views, tempo, key, sections, fingerprint
                                 ├─► DSP stem split (dsp.js, worker)            ┐
                                 ├─► AI stem split (aisplit.js, ai-worker.js)   ├─► stems ─► remaster engine ─► speakers / WAV
                                 ├─► server split (server/app.py)               │        (regions × stems × settings)
                                 └─► stem files                                 ┘
recipes (JSON) and fingerprints are stored in the browser (IndexedDB) and found again by fingerprint
```

## Analysis

One STFT (N = 2048, hop 512, Hann) over the mono mix:

```
X(m, k) = Σ_n x[n + mH] · w[n] · e^(−i2πkn/N)
```

- **Spectrogram**: log magnitude on a log-frequency axis (30 Hz–16 kHz), 80 dB range.
- **Bands**: energy in sub (20–60 Hz), bass (60–250), low-mid (250–500), mid (500–2k), presence (2k–6k), air (6k–20k).
- **Tempo**: half-wave-rectified spectral flux minus a 1 s moving average, autocorrelated over 60–200 BPM with a log-Gaussian prior centred on 120 BPM; beat phase by comb scoring.
- **Key**: 12-bin chroma (55 Hz–5 kHz) averaged over the song, correlated with the 24 rotated Krumhansl–Schmuckler profiles.
- **Sections**: per 0.5 s block, 12 chroma + 6 band features are z-scored and normalised; a cosine self-similarity matrix is scanned with a Gaussian-tapered checkerboard kernel; novelty peaks at least 8 s apart become boundaries; segments with cosine similarity above 0.8 share a letter.
- **Equation view**: 4096-sample Hann window centred on the playhead (zero-phase), spectral peaks refined by parabolic interpolation, giving `x(t) ≈ Σ A_j sin(2π f_j t + φ_j)`.

## Build-ups, breakdowns and drops

`buildDrop()` in `dsp.js` runs on features collected during the main analysis pass, summarised about 10 times a second:

| Feature | Why |
| --- | --- |
| Sub-bass 20–100 Hz (dB) | producers filter the bass out for a build and slam it back on the drop |
| Loudness (dB) | breakdowns are quieter; drops jump |
| High band 2–16 kHz (dB) | risers and cymbals swell up top |
| Spectral centroid (log Hz) | the sound gets brighter as a filter opens or a riser climbs |
| Spectral flatness 200 Hz–12 kHz | white-noise sweeps make the spectrum flatter (noisier) |
| High-band onset rate | snare rolls and hats speed up |

**Tension** = the positive 4 s slopes of centroid (35%), flatness (25%), high band (20%) and onset rate (20%), each scaled by its spread across the song, multiplied by how straight the last 6 s has been (R² of a line fit, so a single jump does not count as a build) and boosted when the sub-bass is cut. A **build** is 2 s or more with tension above 0.3. A **drop** is a peak in the 1 s sub-bass rise of 9 dB or more with the mix 3 dB louder over the next 2 s than the 4 s before. It is scored 0.3 × jump + 0.3 × tension in the 8 s before + 0.2 × bass cut before + 0.2 × bass fully back, kept if 0.45 or more, called a *drop* from 0.7 (otherwise a *lift*), and snapped to the nearest beat within 0.3 s. The **main drop** is the best score, favouring a long build into it. A **breakdown** is 4 s or more with the sub-bass more than 9 dB under its 90th percentile and the mix more than 4 dB under its own.

The Video view reads these through `dynAt(t)`: tension closes a vignette and sends sparks up the frame, the last four beats of a build into a drop are counted down, the half-beat before the drop goes black, and the drop flashes (softer with reduced motion), shakes and sends a shockwave. The Stage uses the same events for its blackout, blinders, strobe burst and pyro.

## AI view

A teaching view in the analysis panel: the song as a model is given it. It is computed in the page, in slices, the first time the tab is opened and again when the stems change.

1. **Input**: mono at half the sample rate, 1024-sample Hann frames, 512 hop, 64 mel bands (30 Hz to 11 kHz), dB over 70 dB. The window shown is 7.8 s, the chunk HTDemucs processes at a time.
2. **Ownership**: for every band and frame, each stem's mel power over the sum across stems. Shown as a colour blend, or one stem at a time. With the built-in split these are the real masks; with HTDemucs they are effective masks measured from its output.
3. **Tokens**: `DSP.tokenize` runs k-means (48 centres, farthest-point start, up to 12 passes) on frames averaged four at a time, and sorts the centres dark to bright. The plot under the strip shows the current centre against the real frame, which is the detail a token leaves out. Real neural codecs learn their codebooks from large libraries and stack several codes per step; this one only illustrates the idea.

## AI message layer

`aiEncode` / `aiDecode` / `aiBand` in `dsp.js` hide a short text in the near-ultrasonic band — data over sound, inaudible to most adults, destroyed by any lossy codec.

1. **Carriers.** Four 4-FSK channels, tones at `17800 + 400·c + 50·m` Hz (c = 0..3, m = 0..3): 17.8–19.15 kHz with 50 Hz in-channel spacing and 250 Hz guard bands, plus an unmodulated 17 650 Hz pilot (SNR reference and visualization baseline only). Five sines sound at once at a total layer RMS of −36 dBFS; phase accumulators are continuous across symbol boundaries (CPFSK), so there are no clicks and no splatter below 17.5 kHz. Below 39 200 Hz sample rate the band does not exist and all three functions return null.
2. **Framing.** One byte per 40 ms symbol (25 baud, 25 bytes/s); channel c carries bits `(byte >> 2c) & 3`. A frame is a fixed 12-byte sync word, a 3-byte header (`0xA5` magic, payload length 1–192, CRC-8/SMBUS over both) and the UTF-8 payload, closed by an IEEE CRC-32 over header + payload. Frames repeat back to back for the whole song; there is no ECC — repetition is the error correction.
3. **Sync.** Coarse: a gain-invariant score (per-channel margin of the expected sync tone over its rivals, normalised by their sum) slid at 10 ms hops; all candidates share one hop-grid of windowed single-bin DFTs, so each offset costs only table lookups. Fine: ±10 ms at 1.25 ms steps, which absorbs arbitrary crop offsets and resampler group delay. An adaptive presence gate sits in front: proceed only if the peak score P ≥ 0.2 and P ≥ median + 0.2 (calibrated: a real layer scores ~0.74 with margin ~1.08; no-message and 16 kHz-lowpassed audio peak at ≤ −0.03 with margin ≤ 0.09).
4. **Demodulation.** Per symbol, Hann-windowed single-bin DFT magnitudes over a 32 ms window starting 4 ms into the symbol (dodging transition ISI), evaluated early/on-time/late (±1.25 ms); the offset with the best summed margins wins, nudges the symbol clock 0.3 ms, and the in-channel argmax gives 2 bits per channel. On a CRC-32 miss, magnitudes are soft-combined across successive repetitions (each locally re-synced) and the frame re-decoded from the accumulated sums.
5. **Verification.** The decoder returns a verified string or nothing: magic + length CRC-8, then CRC-32 over the whole frame, all behind the presence gate. It never returns garbage — a false positive would have to beat the two-condition gate, the magic, the CRC-8 and the CRC-32.

The UI (the *Hidden message* tab in `app.js`) embeds into both channels of the loaded song, re-synthesizes the layer onto the final mix in the offline render (after the whole effects chain, so EQ/compressor/limiter never touch it), decodes the current song or an uploaded file in the analysis worker, and draws the 16 tone rows, pilot and guard-band noise probes (18 075 / 18 475 / 18 875 Hz) as a player-piano ribbon. The layer survives 16-bit quantization, gain changes, non-symbol-aligned excerpts and resampling, but MP3/AAC/Opus/Bluetooth usually cut the band off (codecs and bitrates vary): decode then returns a clean null rather than a wrong guess, by design.

## Fingerprinting

Mono, resampled to 11 025 Hz, STFT 1024/256. A bin is a peak if it is the maximum within ±6 frames and ±12 bins; the 25 loudest per second are kept. Each anchor pairs with up to 6 later peaks within 63 frames and 120 bins: `hash = f1 << 15 | f2 << 6 | Δt`. Lookup builds a histogram of `t_song − t_clip` per song; a match needs at least 12 aligned votes and twice the runner-up.

## Stem separation

**DSP (instant, approximate).** STFT 2048/512 of L + iR in one complex FFT. Harmonic and percussive estimates by 17-point medians across time and frequency; soft masks `H²/(H² + P²)`. Bass = harmonic × low band (< 110–220 Hz crossover); vocals = harmonic × 120 Hz–10 kHz band × centre-ness⁴ (`|L + R| / (|L| + |R|)`); drums = percussive; other = residual. The masks sum to one.

**AI (HTDemucs).** The ONNX graph contains only the network. In JavaScript:

1. Standardise the mix by the mean and std of its mono sum.
2. Cut 7.8 s chunks (343 980 samples) at a stride of 75%; the last chunk is padded with context, as in `demucs.apply_model`.
3. Per chunk: reflect-pad, STFT (4096 / 1024, periodic Hann, `normalized=True`), keep 2048 bins × 336 frames, and pass real and imaginary parts as channels (the model uses complex-as-channels).
4. Run the network; iSTFT its spectrogram output and add its time-domain output.
5. Triangular-weighted overlap-add, then undo the standardisation.

The JavaScript STFT/iSTFT match `HTDemucs._spec` / `_ispec` to ~136 dB SNR. Weights ship as float16 and are expanded to float32 in the worker. The end-to-end output matches PyTorch Demucs at 36–70 dB SNR per stem.

## Remaster engine

Per stem: `source → width (mid/side gains) → low shelf 120 Hz → peak 1 kHz → high shelf 6 kHz → [clean + tanh saturation] → compressor → fader → master`, plus post-fader sends to three shared convolution reverbs (0.6 s, 1.8 s, 4 s) crossfaded by *decay*. Master: 3-band EQ, limiter, output gain. Every setting is an `AudioParam`, so region changes are 60 ms ramps scheduled ahead of time. The same graph is built on an `OfflineAudioContext` for export.

## Touch pads

Each pad maps its two axes to several settings at once (`PADMAP` in `app.js`). The centre is neutral; each axis end holds a delta per setting, interpolated linearly: `value = default + |x| · delta(direction)`. Pads and sliders edit the same state.

## Analysis views as controls

The analysis panel has an *Insight* / *Control* toggle. In Control mode:

- **Spectrogram → zones.** Dragging a box creates `{kind: "box", start, end, fLo, fHi, gain, target}`. A peaking filter at `f = √(fLo·fHi)`, `Q = f / (fHi − fLo)` (clamped 0.3–12) sits on the target (mix: 12 slots, each stem: 6). Its gain is 0 dB outside the zone and ramps to the zone gain over 20 ms at the zone edges.
- **Equation → notes.** Clicking a term creates `{kind: "note", f, …}` with Q 18, for the selected region or the whole song, on the mix or on the stem the equation is showing.
- **Bands → per-region 6-band EQ** on the mix bus, scheduled at region edges like every other setting.
- **Structure → sections.** Each region takes the label of the detected section under its midpoint; "copy to similar" copies stem settings and band balance to every region with the same label.

Zones and band balances are saved in the recipe JSON (`zones`, `regions[].bands`).

## Space (8D motion)

Each stem's path through the remaster engine splits after its fader into a **dry** path and a **3D** path: `PannerNode (HRTF, mono in) → StereoPanner → wet gain → mix`, with a send from the wet gain to the 1.8 s reverb (*Room*). *Depth* crossfades dry and wet; a stem set to *Still* stays fully dry, so with motion off the output is unchanged.

Trajectories are computed ahead of time at 50 points per second and scheduled with `setValueCurveAtTime` on `positionX/Y/Z` and on the stereo pan, so live playback and offline renders match:

```
speed(t)   = max(0.15, 1 + follow · (2.2 · env(t) − 0.7))
phase(t)  += ω · speed(t) / 50 + follow · 0.5 · onset(t)            (onset > 0.35)
orbit:     az = offset + dir · phase
swing:     az = offset + dir · width · π/2 · sin(phase)
place:     az = offset + follow · 0.5 · sin(phase / 2) · env
focus:     az → lerp(az, front, focus · dominance(t))
elevation  = height + follow · 18° · (env − 0.3);  distance = 1.5 − 0.6 · follow · env
stereo pan = sin(az) · cos(el) · ear-to-ear · 0.85
```

`env` is the stem's RMS envelope smoothed over ~0.3 s and normalised to its 95th percentile; `onset` is the positive difference between a fast and a slow envelope. *Beat lock* sets the period to N bars from the detected tempo.

## Video

The *Video* view hides the studio panels and draws one canvas (1280×720, scaled to fit, or full screen) every animation frame. It adds no new analysis; every visual is driven by data the app already computed:

| Scene | Driven by |
| --- | --- |
| Layers | a window of each stem's samples around the playhead; line width, glow and opacity follow that stem's loudness envelope |
| Orbit | the Space (8D) trajectory of each stem (`spaceAzimuth`), so what you see matches where you hear it; the bass swells the core, drum onsets launch shockwaves |
| Equation | `partials()` at the playhead drawn as epicycles (one rotating circle per sine term), tracing the waveform, with the formula underneath |
| Tunnel | the spectrogram column at the playhead as rings rushing toward the viewer, coloured low to high |
| Stage | a cue list built from the song (below), then the beat grid, the mix loudness and onsets, and each stem's loudness |


### Stage: the light show

The Stage scene has its own design document: [stage-lighting.md](stage-lighting.md). In short, `stageShow()` plans the song (cues, climax, reveal, effect budget, and a shot list from `stagePlanShots()`), `stageShot()` looks up the camera, and `sceneStage()` renders the 3D rig with a light buffer, haze mask and bloom.

*Auto* picks a scene per section (sections with the same label share a scene) and crossfades over 0.9 s. Beat pulses come from the beat grid. Captions are generated from events: a stem comes in or drops out (loudness envelope with hysteresis, on above 0.3, off below 0.12, ignored right after a seek), and a new section starts (noting when its label was heard before).

**Recording**: `canvas.captureStream(30)` and the monitor bus routed into a `MediaStreamAudioDestinationNode` are combined into one `MediaRecorder` stream (VP9 + Opus WebM when supported). It stops at the end of the song and is saved as `<title>-video.webm`.

**Ideas for v2**: lighting cues you can edit and save with a version, DMX/Art-Net output to drive real lights from the cue list, visuals that follow what the song means as well as how it sounds (lyrics, mood, themes), scene presets users can save and share, and per-region scene choices on the timeline.
