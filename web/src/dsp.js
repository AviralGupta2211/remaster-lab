// ===== DSP core: shared by the page and its Web Worker =====
var DSP = (function () {
  var fftCache = {};
  function getFFT(N) {
    if (fftCache[N]) return fftCache[N];
    var lev = Math.round(Math.log2(N)), rev = new Uint32Array(N), i;
    for (i = 0; i < N; i++) { var r = 0, x = i; for (var b = 0; b < lev; b++) { r = (r << 1) | (x & 1); x >>= 1; } rev[i] = r; }
    var cs = new Float64Array(N / 2), sn = new Float64Array(N / 2);
    for (i = 0; i < N / 2; i++) { cs[i] = Math.cos(2 * Math.PI * i / N); sn[i] = Math.sin(2 * Math.PI * i / N); }
    function transform(re, im, inv) {
      var i, j, t;
      for (i = 0; i < N; i++) { j = rev[i]; if (j > i) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (var size = 2; size <= N; size <<= 1) {
        var half = size >> 1, step = N / size;
        for (i = 0; i < N; i += size) {
          for (j = 0; j < half; j++) {
            var k = j * step, a = i + j, b2 = a + half;
            var wr = cs[k], wi = inv ? sn[k] : -sn[k];
            var xr = re[b2] * wr - im[b2] * wi, xi = re[b2] * wi + im[b2] * wr;
            re[b2] = re[a] - xr; im[b2] = im[a] - xi; re[a] += xr; im[a] += xi;
          }
        }
      }
      if (inv) for (i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
    }
    return (fftCache[N] = { N: N, transform: transform });
  }
  function hann(N) { var w = new Float64Array(N); for (var i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); return w; }

  var BANDS = [
    { name: 'Sub', lo: 20, hi: 60 }, { name: 'Bass', lo: 60, hi: 250 }, { name: 'Low-mid', lo: 250, hi: 500 },
    { name: 'Mid', lo: 500, hi: 2000 }, { name: 'Presence', lo: 2000, hi: 6000 }, { name: 'Air', lo: 6000, hi: 20000 }
  ];
  var KEYS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  var MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  var MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function corr(a, b) {
    var n = a.length, ma = 0, mb = 0, i; for (i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n;
    var s = 0, sa = 0, sb = 0; for (i = 0; i < n; i++) { var x = a[i] - ma, y = b[i] - mb; s += x * y; sa += x * x; sb += y * y; }
    return s / Math.sqrt(sa * sb + 1e-12);
  }

  // ---------- full-song analysis ----------
  function analyze(mono, sr, progress) {
    var N = 2048, H = 512, nb = N / 2 + 1, fft = getFFT(N), w = hann(N);
    var frames = Math.max(1, Math.floor((mono.length - N) / H) + 1);
    var fps = sr / H;
    var cols = Math.min(frames, 2400), ROWS = 256;
    var fmin = 30, fmax = Math.min(16000, sr / 2);
    var rowLo = new Float64Array(ROWS + 1);
    for (var r = 0; r <= ROWS; r++) rowLo[r] = fmin * Math.pow(fmax / fmin, r / ROWS) / sr * N;
    var spec = new Float32Array(cols * ROWS);
    var bandFr = new Float32Array(frames * 6);
    var bandBin = BANDS.map(function (b) { return [Math.max(1, Math.round(b.lo / sr * N)), Math.min(nb - 1, Math.round(b.hi / sr * N))]; });
    var flux = new Float32Array(frames);
    var pcOf = new Int8Array(nb).fill(-1);
    for (var k = 1; k < nb; k++) { var f = k * sr / N; if (f >= 55 && f <= 5000) { var midi = 69 + 12 * Math.log2(f / 440); pcOf[k] = ((Math.round(midi) % 12) + 12) % 12; } }
    var BL = 43, blocks = Math.max(1, Math.ceil(frames / BL));
    var feat = new Float64Array(blocks * 18);
    var gChroma = new Float64Array(12);
    var re = new Float64Array(N), im = new Float64Array(N), mag = new Float32Array(nb), prevLog = new Float32Array(nb);
    // control-rate (about 10 per second) features for build-up / drop detection
    var cHop = Math.max(1, Math.round(fps / 10)), cN = Math.ceil(frames / cHop);
    var dyn = { L: new Float64Array(cN), S: new Float64Array(cN), Hi: new Float64Array(cN), flat: new Float64Array(cN), cent: new Float64Array(cN), on: new Float64Array(cN), n: new Float64Array(cN) };
    var kSub = [Math.max(1, Math.round(20 / sr * N)), Math.round(100 / sr * N)], kHi = [Math.round(2000 / sr * N), Math.min(nb - 1, Math.round(16000 / sr * N))], kFl = [Math.round(200 / sr * N), Math.min(nb - 1, Math.round(12000 / sr * N))];
    var prevHi = new Float32Array(nb);
    var t, i;
    for (t = 0; t < frames; t++) {
      var off = t * H;
      for (i = 0; i < N; i++) { re[i] = mono[off + i] * w[i]; im[i] = 0; }
      fft.transform(re, im, false);
      var fl = 0;
      for (k = 0; k < nb; k++) {
        var m = Math.sqrt(re[k] * re[k] + im[k] * im[k]); mag[k] = m;
        var lg = Math.log(1 + 100 * m); var d = lg - prevLog[k]; if (d > 0) fl += d; prevLog[k] = lg;
      }
      flux[t] = fl;
      var ci0 = Math.floor(t / cHop), pL = 0, pS = 0, pH = 0, lgs = 0, pF = 0, pc = 0, hf = 0;
      for (k = 1; k < nb; k++) { var pw = mag[k] * mag[k] + 1e-12; pL += pw; pc += pw * k; }
      for (k = kSub[0]; k <= kSub[1]; k++) pS += mag[k] * mag[k];
      for (k = kHi[0]; k <= kHi[1]; k++) { var pw2 = mag[k] * mag[k] + 1e-12; pH += pw2; var lh = Math.log(pw2); if (lh > prevHi[k]) hf += lh - prevHi[k]; prevHi[k] = lh; }
      for (k = kFl[0]; k <= kFl[1]; k++) { var pw3 = mag[k] * mag[k] + 1e-12; lgs += Math.log(pw3); pF += pw3; }
      var nF = kFl[1] - kFl[0] + 1;
      dyn.L[ci0] += pL; dyn.S[ci0] += pS; dyn.Hi[ci0] += pH; dyn.flat[ci0] += Math.exp(lgs / nF) / (pF / nF); dyn.cent[ci0] += Math.log2(pc / pL * sr / N + 1); dyn.on[ci0] += t ? hf / (kHi[1] - kHi[0] + 1) : 0; dyn.n[ci0]++;
      var col = Math.floor(t * cols / frames), base = col * ROWS;
      for (r = 0; r < ROWS; r++) {
        var a = rowLo[r], b = rowLo[r + 1], v;
        if (b - a < 1) { var ai = Math.floor(a), fr = a - ai; v = mag[ai] * (1 - fr) + mag[Math.min(nb - 1, ai + 1)] * fr; }
        else { v = 0; for (var q = Math.floor(a); q < Math.ceil(b) && q < nb; q++) if (mag[q] > v) v = mag[q]; }
        if (v > spec[base + r]) spec[base + r] = v;
      }
      var blk = Math.floor(t / BL), fb = blk * 18;
      for (var bi = 0; bi < 6; bi++) {
        var e = 0; for (k = bandBin[bi][0]; k <= bandBin[bi][1]; k++) e += mag[k] * mag[k];
        bandFr[t * 6 + bi] = e; feat[fb + 12 + bi] += e;
      }
      for (k = 1; k < nb; k++) { var p = pcOf[k]; if (p >= 0) { feat[fb + p] += mag[k]; gChroma[p] += mag[k]; } }
      if (progress && t % 500 === 0) progress(t / frames);
    }
    // spectrogram to bytes (80 dB range)
    var mx = 1e-9; for (i = 0; i < spec.length; i++) if (spec[i] > mx) mx = spec[i];
    var specB = new Uint8Array(spec.length);
    for (i = 0; i < spec.length; i++) { var db = 20 * Math.log10(spec[i] / mx + 1e-12); specB[i] = Math.max(0, Math.min(255, Math.round((db + 80) / 80 * 255))); }
    // bands per column (dB)
    var bands = new Float32Array(cols * 6), cnt = new Float32Array(cols);
    for (t = 0; t < frames; t++) { var c2 = Math.floor(t * cols / frames); cnt[c2]++; for (bi = 0; bi < 6; bi++) bands[c2 * 6 + bi] += bandFr[t * 6 + bi]; }
    for (var c = 0; c < cols; c++) for (bi = 0; bi < 6; bi++) bands[c * 6 + bi] = 10 * Math.log10(bands[c * 6 + bi] / (cnt[c] || 1) + 1e-10);
    // tempo
    var on = new Float32Array(frames), win = Math.round(fps);
    var cs = new Float64Array(frames + 1); for (t = 0; t < frames; t++) cs[t + 1] = cs[t] + flux[t];
    for (t = 0; t < frames; t++) { var lo = Math.max(0, t - win), hi = Math.min(frames, t + win); var mean = (cs[hi] - cs[lo]) / (hi - lo); on[t] = Math.max(0, flux[t] - mean); }
    var minLag = Math.floor(60 / 200 * fps), maxLag = Math.ceil(60 / 60 * fps), best = -1, bestLag = minLag, ac = new Float64Array(maxLag + 2);
    for (var L = minLag - 1; L <= maxLag + 1; L++) { var s = 0; for (t = L; t < frames; t++) s += on[t] * on[t - L]; ac[L] = s; }
    for (L = minLag; L <= maxLag; L++) {
      var bpm = 60 * fps / L, pr = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
      var sc = ac[L] * pr; if (sc > best) { best = sc; bestLag = L; }
    }
    var y0 = ac[bestLag - 1], y1 = ac[bestLag], y2 = ac[bestLag + 1], den = y0 - 2 * y1 + y2;
    var lagF = bestLag + (den !== 0 ? 0.5 * (y0 - y2) / den : 0);
    var tempo = 60 * fps / lagF;
    var bestPh = 0, bestPs = -1;
    for (var ph = 0; ph < lagF; ph++) { var ps = 0; for (var x = ph; x < frames; x += lagF) ps += on[Math.round(x)] || 0; if (ps > bestPs) { bestPs = ps; bestPh = ph; } }
    var beats = []; for (x = bestPh; x < frames; x += lagF) beats.push(x / fps);
    // key
    var bestK = { score: -2 };
    for (var root = 0; root < 12; root++) {
      var rot = []; for (i = 0; i < 12; i++) rot.push(gChroma[(i + root) % 12]);
      var cM = corr(rot, MAJ), cm = corr(rot, MIN);
      if (cM > bestK.score) bestK = { score: cM, name: KEYS[root] + ' major' };
      if (cm > bestK.score) bestK = { score: cm, name: KEYS[root] + ' minor' };
    }
    // sections: feature normalisation
    for (blk = 0; blk < blocks; blk++) {
      fb = blk * 18; var sum = 0; for (i = 0; i < 12; i++) sum += feat[fb + i]; for (i = 0; i < 12; i++) feat[fb + i] /= (sum || 1);
      for (i = 12; i < 18; i++) feat[fb + i] = Math.log10(feat[fb + i] + 1e-9);
    }
    for (i = 0; i < 18; i++) {
      var mu = 0, sd = 0; for (blk = 0; blk < blocks; blk++) mu += feat[blk * 18 + i]; mu /= blocks;
      for (blk = 0; blk < blocks; blk++) { var dd = feat[blk * 18 + i] - mu; sd += dd * dd; } sd = Math.sqrt(sd / blocks) || 1;
      for (blk = 0; blk < blocks; blk++) feat[blk * 18 + i] = (feat[blk * 18 + i] - mu) / sd;
    }
    for (blk = 0; blk < blocks; blk++) { var nn = 0; for (i = 0; i < 18; i++) nn += feat[blk * 18 + i] * feat[blk * 18 + i]; nn = Math.sqrt(nn) || 1; for (i = 0; i < 18; i++) feat[blk * 18 + i] /= nn; }
    function sim(a, b) { var s = 0; for (var i = 0; i < 18; i++) s += feat[a * 18 + i] * feat[b * 18 + i]; return s; }
    var Kh = Math.min(16, Math.max(2, Math.floor(blocks / 6)));
    var nov = new Float64Array(blocks);
    for (i = 0; i < blocks; i++) {
      var sN = 0;
      for (var aa = -Kh; aa < Kh; aa++) for (var bb = -Kh; bb < Kh; bb++) {
        var ia = i + aa, ib = i + bb; if (ia < 0 || ib < 0 || ia >= blocks || ib >= blocks) continue;
        var sg = ((aa < 0) === (bb < 0)) ? 1 : -1, g = Math.exp(-((aa + 0.5) * (aa + 0.5) + (bb + 0.5) * (bb + 0.5)) / (2 * Kh * Kh * 0.25));
        sN += sg * g * sim(ia, ib);
      }
      nov[i] = sN;
    }
    var nm = 0, nsd = 0; for (i = 0; i < blocks; i++) nm += nov[i]; nm /= blocks; for (i = 0; i < blocks; i++) nsd += (nov[i] - nm) * (nov[i] - nm); nsd = Math.sqrt(nsd / blocks);
    var minSeg = Math.max(4, Math.round(8 * fps / BL)), bounds = [0];
    var cand = [];
    for (i = Kh; i < blocks - Kh; i++) {
      var isMax = true; for (var j = Math.max(0, i - minSeg); j <= Math.min(blocks - 1, i + minSeg); j++) if (nov[j] > nov[i]) { isMax = false; break; }
      if (isMax && nov[i] > nm + 0.3 * nsd) cand.push(i);
    }
    cand.forEach(function (ci) { if (ci - bounds[bounds.length - 1] >= minSeg) bounds.push(ci); });
    if (blocks - bounds[bounds.length - 1] < minSeg && bounds.length > 1) bounds.pop();
    var segs = [];
    for (i = 0; i < bounds.length; i++) {
      var s0 = bounds[i], s1 = i + 1 < bounds.length ? bounds[i + 1] : blocks, mv = new Float64Array(18);
      for (blk = s0; blk < s1; blk++) for (j = 0; j < 18; j++) mv[j] += feat[blk * 18 + j];
      var mn = 0; for (j = 0; j < 18; j++) mn += mv[j] * mv[j]; mn = Math.sqrt(mn) || 1; for (j = 0; j < 18; j++) mv[j] /= mn;
      segs.push({ start: s0 * BL / fps, end: Math.min(s1 * BL, frames) / fps, vec: mv });
    }
    segs[segs.length - 1].end = mono.length / sr;
    var reps = [];
    segs.forEach(function (sg) {
      var bestL = -1, bestS = 0.8;
      reps.forEach(function (rp, ri) { var s = 0; for (var j = 0; j < 18; j++) s += rp[j] * sg.vec[j]; if (s > bestS) { bestS = s; bestL = ri; } });
      if (bestL < 0) { reps.push(sg.vec); bestL = reps.length - 1; }
      sg.label = String.fromCharCode(65 + Math.min(bestL, 25)); delete sg.vec;
    });
    var D = Math.min(blocks, 240), ssm = new Uint8Array(D * D);
    for (i = 0; i < D; i++) for (j = 0; j < D; j++) { var bi2 = Math.floor(i * blocks / D), bj2 = Math.floor(j * blocks / D); ssm[i * D + j] = Math.round((sim(bi2, bj2) + 1) / 2 * 255); }
    var onC = new Float32Array(cols); for (t = 0; t < frames; t++) { c2 = Math.floor(t * cols / frames); if (on[t] > onC[c2]) onC[c2] = on[t]; }
    var chroma = Array.prototype.slice.call(gChroma); var cmx = Math.max.apply(null, chroma) || 1; chroma = chroma.map(function (v) { return v / cmx; });
    var dynamics = buildDrop(dyn, fps / cHop, beats, mono.length / sr);
    if (progress) progress(1);
    return { dynamics: dynamics, cols: cols, rows: ROWS, fmin: fmin, fmax: fmax, spec: specB, bands: bands, bpm: tempo, beats: beats, key: bestK.name, keyScore: bestK.score,
      chroma: chroma, sections: segs, ssm: ssm, ssmSize: D, onset: onC };
  }

  // ---------- build-ups, drops and breakdowns ----------
  // A build-up is a stretch where the sound gets brighter (spectral centroid), noisier (flatness: risers, white-noise
  // sweeps), busier at the top (high-band onsets: snare rolls, hats) and louder up high, usually with the sub-bass
  // filtered out. A drop is the moment the sub-bass and the overall level jump back together, best right after a
  // build or a breakdown. A breakdown is four seconds or more with the sub-bass gone and the level down.
  function buildDrop(D, R, beats, dur) {
    var n = D.n.length, i, j;
    function arr(f) { var a = new Float64Array(n); for (var i = 0; i < n; i++) a[i] = f(i); return a; }
    var Ld = arr(function (i) { return 10 * Math.log10(D.L[i] / (D.n[i] || 1) + 1e-12); });
    var Sd = arr(function (i) { return 10 * Math.log10(D.S[i] / (D.n[i] || 1) + 1e-12); });
    var Hd = arr(function (i) { return 10 * Math.log10(D.Hi[i] / (D.n[i] || 1) + 1e-12); });
    var Fd = arr(function (i) { return D.flat[i] / (D.n[i] || 1); });
    var Cd = arr(function (i) { return D.cent[i] / (D.n[i] || 1); });
    var Od = arr(function (i) { return D.on[i] / (D.n[i] || 1); });
    function sm(a, w) { var o = new Float64Array(n), h = Math.floor(w / 2); for (var i = 0; i < n; i++) { var s = 0, c = 0; for (var j = Math.max(0, i - h); j <= Math.min(n - 1, i + w - 1 - h); j++) { s += a[j]; c++; } o[i] = s / c; } return o; }
    function pct(a, p) { var b = Array.prototype.slice.call(a).sort(function (x, y) { return x - y; }); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; }
    function slope(a, w) { var o = new Float64Array(n), den = 0, k; for (k = 0; k < w; k++) den += Math.pow(k - (w - 1) / 2, 2); for (var i = w; i < n; i++) { var s = 0; for (k = 0; k < w; k++) s += a[i - w + k] * (k - (w - 1) / 2); o[i] = s / den; } return o; }
    function linr2(a, w) { // how straight-line the trailing window is (1 = a steady ramp, 0 = a jump or noise)
      var o = new Float64Array(n), xm = (w - 1) / 2, sxx = 0, k; for (k = 0; k < w; k++) sxx += (k - xm) * (k - xm);
      for (var i = w; i < n; i++) { var m = 0; for (k = 0; k < w; k++) m += a[i - w + k]; m /= w; var sxy = 0, syy = 0; for (k = 0; k < w; k++) { var dy = a[i - w + k] - m; sxy += (k - xm) * dy; syy += dy * dy; } o[i] = syy > 0 ? sxy * sxy / (sxx * syy) : 0; }
      return o;
    }
    function zpos(a) { var m = 0, v = 0, i; for (i = 0; i < n; i++) m += a[i]; m /= n; for (i = 0; i < n; i++) v += (a[i] - m) * (a[i] - m); var sd = Math.sqrt(v / n) || 1; return arr(function (i) { return Math.max(0, a[i] / sd); }); }
    var r1 = Math.max(1, Math.round(R)), W = Math.max(4, Math.round(4 * R));
    var Lref = pct(Ld, 0.9), Sref = pct(Sd, 0.9), Ls = sm(Ld, r1), Ss = sm(Sd, r1);
    var bassCut = arr(function (i) { return Math.max(0, Math.min(1, (Sref - Ss[i]) / 15)); });
    var quiet = arr(function (i) { return Math.max(0, Math.min(1, (Lref - Ls[i]) / 10)); });
    var sC = zpos(slope(sm(Cd, 5), W)), sF = zpos(slope(sm(Fd, 5), W)), sH = zpos(slope(sm(Hd, 5), W)), sO = zpos(slope(sm(Od, 5), W));
    var W2 = Math.round(6 * R), qC = linr2(sm(Cd, 5), W2), qH = linr2(sm(Hd, 5), W2), qF = linr2(sm(Fd, 5), W2);
    var rise = arr(function (i) { var q = Math.max(qC[i], qH[i], qF[i]); return (0.35 * sC[i] + 0.25 * sF[i] + 0.2 * sH[i] + 0.2 * sO[i]) * (0.35 + 0.65 * q); }), rs = sm(rise, 2 * r1);
    var tension = new Float32Array(n); for (i = 0; i < n; i++) tension[i] = Math.max(0, Math.min(1, rs[i] * (0.5 + 0.5 * bassCut[i]) / 0.9));
    // drops
    var dS = arr(function (i) { return i >= r1 ? Sd[i] - Sd[i - r1] : 0; }), dSs = sm(dS, 3), drops = [], minGap = Math.round(4 * R);
    function mean(a, i0, i1) { i0 = Math.max(0, i0); i1 = Math.min(n, i1); var s = 0; for (var i = i0; i < i1; i++) s += a[i]; return i1 > i0 ? s / (i1 - i0) : 0; }
    for (i = 1; i < n - 1; i++) {
      if (dSs[i] < 9 || dSs[i] < dSs[i - 1] || dSs[i] < dSs[i + 1] || i / R < 2) continue;
      var bA = i - Math.round(4 * R), bB = i - Math.round(0.5 * R), aB = i + Math.round(2 * R);
      var jumpL = mean(Ld, i, aB) - mean(Ld, bA, bB); if (jumpL < 3) continue;
      var prior = 0; for (j = Math.max(0, i - Math.round(8 * R)); j < i; j++) prior = Math.max(prior, tension[j]);
      var wasCut = mean(bassCut, bA, bB), fullAfter = Math.max(0, Math.min(1, 1 - (Sref - mean(Sd, i, aB)) / 12));
      var score = 0.3 * Math.min(1, jumpL / 8) + 0.3 * Math.min(1, prior) + 0.2 * wasCut + 0.2 * fullAfter;
      if (score < 0.45) continue;
      var tt = i / R; // land it on the nearest beat within 0.3 s (the sub arrives with the downbeat)
      var bestB = tt, bd = 0.3; for (j = 0; j < beats.length; j++) { var d = Math.abs(beats[j] - tt); if (d < bd) { bd = d; bestB = beats[j]; } }
      if (drops.length && i - drops[drops.length - 1].i < minGap) { if (score > drops[drops.length - 1].score) drops.pop(); else continue; }
      drops.push({ i: i, t: bestB, score: Math.round(score * 100) / 100, gainDb: Math.round(jumpL * 10) / 10, prior: Math.round(prior * 100) / 100, full: fullAfter > 0.6 });
    }
    drops.forEach(function (d) { d.kind = d.score >= 0.7 ? 'drop' : 'lift'; });
    // breakdowns and builds as time spans
    function spans(test, minLen, bridge) { var out = [], i = 0; while (i < n) { if (!test(i)) { i++; continue; } var j = i; while (j < n && (test(j) || (bridge && (function () { for (var q = j; q < Math.min(n, j + bridge); q++) if (test(q)) return true; return false; })()))) j++; if ((j - i) / R >= minLen) out.push([i, j]); i = j; } return out; }
    var builds = spans(function (i) { return tension[i] > 0.3; }, 2, Math.round(1.5 * R)).map(function (s) { var pk = 0; for (var q = s[0]; q < s[1]; q++) pk = Math.max(pk, tension[q]); return { start: s[0] / R, end: Math.min(dur, s[1] / R), peak: Math.round(pk * 100) / 100 }; });
    var breakdowns = spans(function (i) { return bassCut[i] > 0.6 && quiet[i] > 0.4; }, 4, Math.round(R)).map(function (s) { return { start: s[0] / R, end: Math.min(dur, s[1] / R) }; });
    // a build that ends within 1.5 s of a drop leads into it
    builds.forEach(function (b) { drops.forEach(function (d) { if (d.t >= b.end - 1 && d.t - b.end < 1.5) { b.into = d.t; if (d.kind === 'drop') b.end = Math.max(b.end, d.t - 0.05); } }); });
    // the main drop: the strongest one, favouring a long build-up before it
    var best = -1, mainD = null;
    drops.forEach(function (d) { var lead = 0; builds.forEach(function (b) { if (b.into === d.t) lead = Math.max(lead, b.end - b.start); }); var v = d.score + (d.kind === 'drop' ? 0.1 : 0) + 0.15 * Math.min(1, lead / 8); if (v > best) { best = v; mainD = d; } delete d.i; });
    drops.forEach(function (d) { d.main = d === mainD; });
    var bass = new Float32Array(n); for (i = 0; i < n; i++) bass[i] = 1 - bassCut[i];
    return { rate: R, tension: tension, bass: bass, builds: builds, drops: drops, breakdowns: breakdowns };
  }

  // ---------- stem separation (spectral masks) ----------
  function median(buf, n) { // insertion sort of first n
    for (var i = 1; i < n; i++) { var v = buf[i], j = i - 1; while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; } buf[j + 1] = v; }
    return buf[n >> 1];
  }
  function separate(L, R, sr, progress) {
    var N = 2048, H = 512, nb = N / 2 + 1, M = 8, F = 8, RING = 2 * M + 1, fft = getFFT(N), w = hann(N);
    var len = L.length, frames = Math.ceil((len + N) / H) + 1;
    var Zr = [], Zi = [], S = [], C = [];
    for (var s = 0; s < RING; s++) { Zr.push(new Float64Array(N)); Zi.push(new Float64Array(N)); S.push(new Float32Array(nb)); C.push(new Float32Array(nb)); }
    var out = { vocals: [new Float32Array(len), new Float32Array(len)], drums: [new Float32Array(len), new Float32Array(len)], bass: [new Float32Array(len), new Float32Array(len)] };
    var names = ['vocals', 'drums', 'bass'];
    var wB = new Float32Array(nb), wV = new Float32Array(nb), k;
    for (k = 0; k < nb; k++) {
      var f = k * sr / N;
      wB[k] = f < 110 ? 1 : f > 220 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * (f - 110) / 110);
      var lo = f < 120 ? 0 : f > 220 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * (f - 120) / 100);
      var hi = f < 7000 ? 1 : f > 10000 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * (f - 7000) / 3000);
      wV[k] = lo * hi;
    }
    var buf = new Float64Array(2 * Math.max(M, F) + 1), mask = [new Float32Array(nb), new Float32Array(nb), new Float32Array(nb)];
    var Hm = new Float32Array(nb), Pm = new Float32Array(nb), yr = new Float64Array(N), yi = new Float64Array(N);
    var norm = 1 / 1.5; // sum of hann^2 at hop N/4
    for (var t = 0; t < frames + M; t++) {
      if (t < frames) {
        var slot = t % RING, zr = Zr[slot], zi = Zi[slot], st = t * H - N / 2, i;
        for (i = 0; i < N; i++) { var p = st + i; if (p >= 0 && p < len) { zr[i] = L[p] * w[i]; zi[i] = R[p] * w[i]; } else { zr[i] = 0; zi[i] = 0; } }
        fft.transform(zr, zi, false);
        var Sx = S[slot], Cx = C[slot];
        for (k = 0; k < nb; k++) {
          var nk = (N - k) % N;
          var lr = 0.5 * (zr[k] + zr[nk]), li = 0.5 * (zi[k] - zi[nk]);
          var rr = 0.5 * (zi[k] + zi[nk]), ri = -0.5 * (zr[k] - zr[nk]);
          var ml = Math.sqrt(lr * lr + li * li), mr = Math.sqrt(rr * rr + ri * ri);
          Sx[k] = 0.5 * (ml + mr);
          var sr2 = lr + rr, si2 = li + ri;
          Cx[k] = Math.sqrt(sr2 * sr2 + si2 * si2) / (ml + mr + 1e-12);
        }
      }
      var c = t - M; if (c < 0) continue;
      if (c >= frames) break;
      var cs = c % RING, Sc = S[cs], Cc = C[cs];
      var t0 = Math.max(0, c - M), t1 = Math.min(frames - 1, c + M), n = t1 - t0 + 1;
      for (k = 0; k < nb; k++) {
        for (var q = 0; q < n; q++) buf[q] = S[(t0 + q) % RING][k];
        Hm[k] = median(buf, n);
      }
      for (k = 0; k < nb; k++) {
        var k0 = Math.max(0, k - F), k1 = Math.min(nb - 1, k + F), m2 = k1 - k0 + 1;
        for (q = 0; q < m2; q++) buf[q] = Sc[k0 + q];
        Pm[k] = median(buf, m2);
      }
      for (k = 0; k < nb; k++) {
        var h2 = Hm[k] * Hm[k], p2 = Pm[k] * Pm[k], mh = (h2 + 1e-18) / (h2 + p2 + 2e-18), mp = 1 - mh;
        var cen = Math.pow(Math.min(1, Cc[k]), 4);
        mask[2][k] = mh * wB[k];                 // bass
        mask[0][k] = mh * (1 - wB[k]) * wV[k] * cen; // vocals
        mask[1][k] = mp;                          // drums
      }
      var zr2 = Zr[cs], zi2 = Zi[cs], st2 = c * H - N / 2;
      for (var si = 0; si < 3; si++) {
        var mk = mask[si];
        for (k = 0; k < N; k++) { var kk = k <= N / 2 ? k : N - k; yr[k] = zr2[k] * mk[kk]; yi[k] = zi2[k] * mk[kk]; }
        fft.transform(yr, yi, true);
        var oL = out[names[si]][0], oR = out[names[si]][1];
        for (i = 0; i < N; i++) { var pp = st2 + i; if (pp >= 0 && pp < len) { oL[pp] += yr[i] * w[i] * norm; oR[pp] += yi[i] * w[i] * norm; } }
      }
      if (progress && c % 400 === 0) progress(c / frames);
    }
    var oL2 = new Float32Array(len), oR2 = new Float32Array(len);
    for (var j = 0; j < len; j++) {
      oL2[j] = L[j] - out.vocals[0][j] - out.drums[0][j] - out.bass[0][j];
      oR2[j] = R[j] - out.vocals[1][j] - out.drums[1][j] - out.bass[1][j];
    }
    out.other = [oL2, oR2];
    if (progress) progress(1);
    return out;
  }

  // ---------- fingerprinting (constellation hashes) ----------
  var FP_SR = 11025, FP_N = 1024, FP_H = 256;
  function resample(x, sr) {
    var ratio = sr / FP_SR, outLen = Math.floor(x.length / ratio), y = new Float32Array(outLen);
    var taps = 31, h = new Float64Array(2 * taps + 1), fc = 0.45 / ratio, sum = 0, j;
    for (j = -taps; j <= taps; j++) { var v = j === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * j) / (Math.PI * j); v *= 0.54 + 0.46 * Math.cos(Math.PI * j / taps); h[j + taps] = v; sum += v; }
    for (j = 0; j < h.length; j++) h[j] /= sum;
    if (ratio < 1.01 && ratio > 0.99) { y.set(x.subarray(0, outLen)); return y; }
    for (var n = 0; n < outLen; n++) {
      var c = Math.round(n * ratio), acc = 0;
      for (j = -taps; j <= taps; j++) { var p = c + j; if (p >= 0 && p < x.length) acc += h[j + taps] * x[p]; }
      y[n] = acc;
    }
    return y;
  }
  function fingerprint(mono, sr) {
    var x = resample(mono, sr), N = FP_N, H = FP_H, nb = N / 2, fft = getFFT(N), w = hann(N);
    var frames = Math.max(0, Math.floor((x.length - N) / H) + 1);
    var S = new Float32Array(frames * nb), re = new Float64Array(N), im = new Float64Array(N), t, k, i;
    for (t = 0; t < frames; t++) {
      for (i = 0; i < N; i++) { re[i] = x[t * H + i] * w[i]; im[i] = 0; }
      fft.transform(re, im, false);
      for (k = 0; k < nb; k++) S[t * nb + k] = Math.log(1e-7 + Math.sqrt(re[k] * re[k] + im[k] * im[k]));
    }
    var TW = 6, FW = 12, tmax = new Float32Array(frames * nb);
    for (t = 0; t < frames; t++) for (k = 0; k < nb; k++) {
      var m = -1e9; for (var u = Math.max(0, t - TW); u <= Math.min(frames - 1, t + TW); u++) { var v = S[u * nb + k]; if (v > m) m = v; }
      tmax[t * nb + k] = m;
    }
    var fps = FP_SR / H, chunk = Math.round(fps), perChunk = 25, peaks = [];
    for (var c0 = 0; c0 < frames; c0 += chunk) {
      var cand = [];
      for (t = c0; t < Math.min(frames, c0 + chunk); t++) {
        for (k = 3; k < nb - 1; k++) {
          var val = S[t * nb + k]; if (val < -9) continue;
          var isMax = true;
          for (var kk = Math.max(0, k - FW); kk <= Math.min(nb - 1, k + FW); kk++) if (tmax[t * nb + kk] > val) { isMax = false; break; }
          if (isMax) cand.push([t, k, val]);
        }
      }
      cand.sort(function (a, b) { return b[2] - a[2]; });
      for (i = 0; i < Math.min(perChunk, cand.length); i++) peaks.push(cand[i]);
    }
    peaks.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var hashes = [], times = [];
    for (i = 0; i < peaks.length; i++) {
      var got = 0;
      for (var j = i + 1; j < peaks.length && got < 6; j++) {
        var dt = peaks[j][0] - peaks[i][0]; if (dt < 1) continue; if (dt > 63) break;
        if (Math.abs(peaks[j][1] - peaks[i][1]) > 120) continue;
        hashes.push(((peaks[i][1] & 511) << 15) | ((peaks[j][1] & 511) << 6) | dt); times.push(peaks[i][0]); got++;
      }
    }
    var pt = new Uint32Array(peaks.length), pf = new Uint16Array(peaks.length);
    for (i = 0; i < peaks.length; i++) { pt[i] = peaks[i][0]; pf[i] = peaks[i][1]; }
    return { hashes: new Uint32Array(hashes), times: new Uint32Array(times), peakT: pt, peakF: pf, fps: fps, binHz: FP_SR / N, frames: frames };
  }

  // ---------- equation view: top partials at a moment ----------
  function partials(seg, sr, count) {
    var N = seg.length, fft = getFFT(N), w = hann(N), re = new Float64Array(N), im = new Float64Array(N), i, ws = 0;
    for (i = 0; i < N; i++) { var j = (i + N / 2) % N; re[j] = seg[i] * w[i]; ws += w[i]; } // centred: phase refers to the window centre
    fft.transform(re, im, false);
    var nb = N / 2, mag = new Float64Array(nb);
    for (i = 0; i < nb; i++) mag[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
    var pk = [];
    for (i = 2; i < nb - 2; i++) if (mag[i] > mag[i - 1] && mag[i] >= mag[i + 1] && mag[i] > 1e-6) pk.push(i);
    pk.sort(function (a, b) { return mag[b] - mag[a]; });
    var res = [];
    for (i = 0; i < pk.length && res.length < count; i++) {
      var k = pk[i]; if (res.some(function (r) { return Math.abs(r.bin - k) < 3; })) continue;
      var a = Math.log(mag[k - 1] + 1e-12), b = Math.log(mag[k] + 1e-12), c = Math.log(mag[k + 1] + 1e-12), d = 0.5 * (a - c) / (a - 2 * b + c);
      if (!isFinite(d)) d = 0;
      var amp = 2 * Math.exp(b - 0.25 * (a - c) * d) / ws;
      var phc = Math.atan2(im[k], re[k]); // centred Hann is zero-phase: no slope correction needed
      res.push({ bin: k, freq: (k + d) * sr / N, amp: amp, phase: phc + Math.PI / 2 }); // sin form
    }
    res.sort(function (x, y) { return x.freq - y.freq; });
    return res;
  }

  // ---------- what an AI model is given: mel bands and tokens ----------
  // Triangular filters spaced evenly on the mel scale (fine in the lows and mids, coarse up top, like the ear).
  // Returns, per band, the FFT bins it reads and their weights.
  function melBank(sr, N, nMel, fmin, fmax) {
    function mel(f) { return 2595 * Math.log10(1 + f / 700); } function hz(m) { return 700 * (Math.pow(10, m / 2595) - 1); }
    var m0 = mel(fmin), m1 = mel(Math.min(fmax, sr / 2)), edges = [], bank = [];
    for (var i = 0; i < nMel + 2; i++) edges.push(hz(m0 + (m1 - m0) * i / (nMel + 1)) / sr * N);
    for (var b = 0; b < nMel; b++) {
      var lo = edges[b], c = edges[b + 1], hi = edges[b + 2], bins = [], wts = [];
      for (var k = Math.max(1, Math.floor(lo)); k <= Math.min(N / 2, Math.ceil(hi)); k++) { var w = k <= c ? (k - lo) / (c - lo || 1) : (hi - k) / (hi - c || 1); if (w > 0) { bins.push(k); wts.push(w); } }
      if (!bins.length) { bins.push(Math.max(1, Math.min(N / 2, Math.round(c)))); wts.push(1); }
      bank.push({ bins: bins, wts: wts, hz: c * sr / N });
    }
    return bank;
  }
  // A toy version of a neural audio codec's codebook: k-means over the song's own frames. Each frame becomes the
  // number of its nearest "sound word". Codes are sorted dark to bright so neighbouring numbers sound alike.
  function tokenize(X, n, dims, K) {
    K = Math.min(K, n); var C = new Float32Array(K * dims), tok = new Uint8Array(n), i, j, k, d;
    function dist(a, c) { var s = 0, ao = a * dims, co = c * dims; for (var d = 0; d < dims; d++) { var v = X[ao + d] - C[co + d]; s += v * v; } return s; }
    // farthest-point start (deterministic): first the average frame's nearest, then whichever frame is worst served
    var best = new Float32Array(n).fill(Infinity), pick = 0;
    for (k = 0; k < K; k++) {
      for (d = 0; d < dims; d++) C[k * dims + d] = X[pick * dims + d];
      var far = -1, fi = 0; for (i = 0; i < n; i++) { var dd = dist(i, k); if (dd < best[i]) best[i] = dd; if (best[i] > far) { far = best[i]; fi = i; } }
      pick = fi;
    }
    for (var it = 0; it < 12; it++) {
      var sum = new Float32Array(K * dims), cnt = new Uint32Array(K), moved = 0;
      for (i = 0; i < n; i++) { var bk = 0, bd = Infinity; for (k = 0; k < K; k++) { dd = dist(i, k); if (dd < bd) { bd = dd; bk = k; } } if (tok[i] !== bk) moved++; tok[i] = bk; cnt[bk]++; for (d = 0; d < dims; d++) sum[bk * dims + d] += X[i * dims + d]; }
      for (k = 0; k < K; k++) if (cnt[k]) for (d = 0; d < dims; d++) C[k * dims + d] = sum[k * dims + d] / cnt[k];
      if (it && !moved) break;
    }
    var order = []; for (k = 0; k < K; k++) { var num = 0, den = 1e-9; for (d = 0; d < dims; d++) { num += d * C[k * dims + d]; den += C[k * dims + d]; } order.push([num / den, k]); }
    order.sort(function (a, b) { return a[0] - b[0]; });
    var remap = new Uint8Array(K), C2 = new Float32Array(K * dims); order.forEach(function (o, r) { remap[o[1]] = r; C2.set(C.subarray(o[1] * dims, (o[1] + 1) * dims), r * dims); });
    for (i = 0; i < n; i++) tok[i] = remap[tok[i]];
    return { tokens: tok, codebook: C2, K: K };
  }

  // ---------- AI message layer: quad-channel 4-FSK at 17.8-19.15 kHz, CPFSK encode, repetition + soft combining ----------
  var AI_SYNC = [0xA9, 0x4C, 0x7E, 0x12, 0xD3, 0x66, 0x0F, 0xB8, 0x91, 0x5A, 0x3C, 0xE7];
  var AI_T = 0.040, AI_WIN = 0.032, AI_TRIM = 0.004, AI_MAXL = 192, AI_PILOT = 17650;
  var AI_AMP = Math.pow(10, -36 / 20) * Math.sqrt(2 / 5); // 5 tones at once: layer RMS -36 dBFS
  var AI_GATE_ABS = 0.2, AI_GATE_REL = 0.2; // presence gate; no-message/lowpassed beds peak at P<=-0.03, margin<=0.09; a real layer gives P~0.74, margin~1.08
  function aiF(c, m) { return 17800 + 400 * c + 50 * m; }
  function utf8enc(s) {
    var out = [], i, c, c2;
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      if (c >= 0xD800 && c < 0xDC00 && i + 1 < s.length) { c2 = s.charCodeAt(i + 1); if (c2 >= 0xDC00 && c2 < 0xE000) { c = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00); i++; } }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }
  function utf8dec(b) {
    var s = '', i = 0, c;
    while (i < b.length) {
      c = b[i++];
      if (c >= 0xF0) { c = (((c & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63)) - 0x10000; s += String.fromCharCode(0xD800 + (c >> 10), 0xDC00 + (c & 1023)); }
      else if (c >= 0xE0) s += String.fromCharCode(((c & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63));
      else if (c >= 0xC0) s += String.fromCharCode(((c & 31) << 6) | (b[i++] & 63));
      else s += String.fromCharCode(c);
    }
    return s;
  }
  function crc8(bytes) { // CRC-8/SMBUS: poly 0x07, init 0, no reflection
    var c = 0, i, b;
    for (i = 0; i < bytes.length; i++) { c ^= bytes[i]; for (b = 0; b < 8; b++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xFF : (c << 1) & 0xFF; }
    return c;
  }
  function crc32(bytes) { // IEEE reflected
    var c = 0xFFFFFFFF, i, b;
    for (i = 0; i < bytes.length; i++) { c ^= bytes[i]; for (b = 0; b < 8; b++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function aiFrame(pay) {
    var f = AI_SYNC.slice(), L = pay.length, i;
    f.push(0xA5, L, crc8([0xA5, L]));
    for (i = 0; i < L; i++) f.push(pay[i]);
    var c = crc32(f.slice(12));
    f.push((c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255, c & 255);
    return f;
  }
  function aiBand(sr) {
    if (sr < 39200) return null;
    var tones = new Float64Array(16), i;
    for (i = 0; i < 16; i++) tones[i] = aiF(i >> 2, i & 3);
    return { pilot: AI_PILOT, tones: tones, probes: new Float64Array([18075, 18475, 18875]), symbolSec: AI_T, winSec: AI_WIN };
  }
  function aiEncode(text, nSamples, sr) {
    if (sr < 39200) return null;
    var pay = utf8enc(String(text == null ? '' : text));
    if (!pay.length || pay.length > AI_MAXL) return null;
    var frame = aiFrame(pay), fS = frame.length, sym = Math.round(AI_T * sr);
    var out = new Float32Array(nSamples), tw = 2 * Math.PI / sr, pw = tw * AI_PILOT;
    var ph = [0, 0, 0, 0, 0], w = [0, 0, 0, 0], s = -1, n, c, si, v;
    for (n = 0; n < nSamples; n++) {
      si = ((n / sym) | 0) % fS;
      if (si !== s) { s = si; var by = frame[si]; for (c = 0; c < 4; c++) w[c] = tw * aiF(c, (by >> (2 * c)) & 3); }
      v = Math.sin(ph[4]); ph[4] += pw; // only the increment changes at boundaries: continuous phase
      for (c = 0; c < 4; c++) { v += Math.sin(ph[c]); ph[c] += w[c]; }
      out[n] = AI_AMP * v;
    }
    var fade = Math.round(0.005 * sr), g;
    for (n = 0; n < fade && n < nSamples; n++) { g = 0.5 - 0.5 * Math.cos(Math.PI * n / fade); out[n] *= g; out[nSamples - 1 - n] *= g; }
    return out;
  }
  function aiDecode(samples, sr) {
    if (!samples || sr < 39200) return null;
    var sym = Math.round(AI_T * sr), N = Math.round(AI_WIN * sr), d4 = Math.round(AI_TRIM * sr), len = samples.length;
    if (len - 19 * sym <= 0) return null;
    var w = hann(N), wr = new Float64Array(16), wi = new Float64Array(16), k, s, c, q, i;
    for (k = 0; k < 16; k++) { var fw = 2 * Math.PI * aiF(k >> 2, k & 3) / sr; wr[k] = Math.cos(fw); wi[k] = Math.sin(fw); }
    var re = new Float64Array(16), im = new Float64Array(16), cr = new Float64Array(16), ci = new Float64Array(16), m16 = new Float64Array(16);
    function mags(start) { // the 16 Hann-windowed single-bin DFT magnitudes over x[start..start+N)
      var i2, v, t2;
      for (k = 0; k < 16; k++) { re[k] = 0; im[k] = 0; cr[k] = 1; ci[k] = 0; }
      for (i2 = 0; i2 < N; i2++) {
        v = w[i2] * samples[start + i2];
        for (k = 0; k < 16; k++) { re[k] += v * cr[k]; im[k] += v * ci[k]; t2 = cr[k] * wr[k] - ci[k] * wi[k]; ci[k] = cr[k] * wi[k] + ci[k] * wr[k]; cr[k] = t2; }
      }
      for (k = 0; k < 16; k++) m16[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      return m16;
    }
    function scoreAt(t) { // gain-invariant sync score over the 12 sync symbols
      if (t < 0 || t + 11 * sym + d4 + N > len) return -1;
      var sum = 0, m, by, e, b, mx, tot;
      for (s = 0; s < 12; s++) {
        m = mags(t + s * sym + d4); by = AI_SYNC[s];
        for (c = 0; c < 4; c++) {
          e = (by >> (2 * c)) & 3; b = c * 4; tot = m[b] + m[b + 1] + m[b + 2] + m[b + 3]; mx = -1;
          for (q = 0; q < 4; q++) if (q !== e && m[b + q] > mx) mx = m[b + q];
          sum += (m[b + e] - mx) / (tot + 1e-12);
        }
      }
      return sum / 48;
    }
    // coarse sync on a grid of shared windows (hop = T/4): every candidate's sync windows land on grid points
    var hop = Math.round(sym / 4), maxF = (19 + AI_MAXL) * sym;
    var kMax = Math.floor(Math.min(len - 19 * sym, 2 * maxF + sr) / hop);
    var sOff = []; for (s = 0; s < 12; s++) sOff.push(Math.round(s * sym / hop));
    var jMax = kMax + sOff[11];
    var g1v = new Float64Array((jMax + 1) * 4), g2v = new Float64Array((jMax + 1) * 4), g1i = new Int8Array((jMax + 1) * 4), gm = new Float32Array((jMax + 1) * 16), gtot = new Float64Array((jMax + 1) * 4);
    for (var j = 0; j <= jMax; j++) {
      var st = j * hop + d4; if (st + N > len) { jMax = j - 1; break; }
      var m = mags(st);
      for (c = 0; c < 4; c++) {
        var b2 = c * 4, m1 = -1, m2 = -1, mi = 0, tt = 0;
        for (q = 0; q < 4; q++) { var v2 = m[b2 + q]; gm[j * 16 + b2 + q] = v2; tt += v2; if (v2 > m1) { m2 = m1; m1 = v2; mi = q; } else if (v2 > m2) m2 = v2; }
        g1v[j * 4 + c] = m1; g2v[j * 4 + c] = m2; g1i[j * 4 + c] = mi; gtot[j * 4 + c] = tt;
      }
    }
    var scores = new Float64Array(kMax + 1), kk;
    for (kk = 0; kk <= kMax; kk++) {
      var sum2 = 0;
      for (s = 0; s < 12; s++) {
        var jj = kk + sOff[s], by2 = AI_SYNC[s];
        if (jj > jMax) { sum2 = -48; break; }
        for (c = 0; c < 4; c++) {
          var e2 = (by2 >> (2 * c)) & 3, gi = jj * 4 + c, me = gm[jj * 16 + c * 4 + e2];
          sum2 += (me - (e2 === g1i[gi] ? g2v[gi] : g1v[gi])) / (gtot[gi] + 1e-12);
        }
      }
      scores[kk] = sum2 / 48;
    }
    var P = -1, med, sorted = [];
    for (kk = 0; kk <= kMax; kk++) { if (scores[kk] > P) P = scores[kk]; sorted.push(scores[kk]); }
    sorted.sort(function (a, b) { return a - b; });
    med = sorted[sorted.length >> 1];
    if (P < AI_GATE_ABS || P < med + AI_GATE_REL) return null;
    var order = []; for (kk = 0; kk <= kMax; kk++) order.push(kk);
    order.sort(function (a, b) { return scores[b] - scores[a]; });
    var peaks = [];
    for (i = 0; i < order.length && peaks.length < 3; i++) {
      var ok = true;
      for (q = 0; q < peaks.length; q++) if (Math.abs(order[i] - peaks[q]) * hop < 19 * sym) { ok = false; break; }
      if (ok) peaks.push(order[i]);
    }
    var dlt = Math.round(0.00125 * sr), nud = Math.round(0.0003 * sr);
    function fineSync(tc, span) {
      var bt = tc, bs = -2, t;
      for (t = tc - span; t <= tc + span; t += dlt) { var sc = scoreAt(t); if (sc > bs) { bs = sc; bt = t; } }
      return bt;
    }
    function demodByte(t) {
      var m = mags(t + d4), by = 0;
      for (c = 0; c < 4; c++) { var b3 = c * 4, bi = 0, bv = -1; for (q = 0; q < 4; q++) if (m[b3 + q] > bv) { bv = m[b3 + q]; bi = q; } by |= bi << (2 * c); }
      return by;
    }
    function demodFrame(t, fS, acc) { // early-late gated symbol clock; accumulates magnitudes, returns mean margin
      var pos = t, keep = new Float64Array(16), sumM = 0, nM = 0, oi, off;
      for (s = 0; s < fS; s++) {
        var bOff = 0, bMar = -1e9, got = false;
        for (oi = -1; oi <= 1; oi++) {
          off = oi * dlt; var st2 = Math.round(pos) + off + d4;
          if (st2 < 0 || st2 + N > len) continue;
          var m = mags(st2), mar = 0;
          for (c = 0; c < 4; c++) {
            var b4 = c * 4, m1 = -1, m2 = -1;
            for (q = 0; q < 4; q++) { var v3 = m[b4 + q]; if (v3 > m1) { m2 = m1; m1 = v3; } else if (v3 > m2) m2 = v3; }
            mar += (m1 - m2) / (m1 + m2 + 1e-12);
          }
          if (mar > bMar) { bMar = mar; bOff = off; keep.set(m); got = true; }
        }
        if (got) { for (q = 0; q < 16; q++) acc[s * 16 + q] += keep[q]; sumM += bMar / 4; nM++; }
        if (bOff) pos += bOff > 0 ? nud : -nud;
        pos += sym;
      }
      return nM ? sumM / nM : 0;
    }
    function accBytes(acc, fS) {
      var out = [], by;
      for (s = 0; s < fS; s++) {
        by = 0;
        for (c = 0; c < 4; c++) { var b5 = s * 16 + c * 4, bi = 0, bv = -1; for (q = 0; q < 4; q++) if (acc[b5 + q] > bv) { bv = acc[b5 + q]; bi = q; } by |= bi << (2 * c); }
        out.push(by);
      }
      return out;
    }
    for (i = 0; i < peaks.length; i++) {
      var t0 = fineSync(peaks[i] * hop, hop); // coarse is within T/4: fine at 1.25 ms steps
      var b0 = demodByte(t0 + 12 * sym), L = demodByte(t0 + 13 * sym), b2h = demodByte(t0 + 14 * sym);
      if (b0 !== 0xA5 || L < 1 || L > AI_MAXL || b2h !== crc8([0xA5, L])) continue;
      var fS = 19 + L, fSamp = fS * sym, acc = new Float64Array(fS * 16), r, scoreM = 0;
      for (r = 0; t0 + (r + 1) * fSamp <= len; r++) {
        var tr = r ? fineSync(t0 + r * fSamp, 2 * sym) : t0;
        scoreM = demodFrame(tr, fS, acc);
        var bytes = accBytes(acc, fS);
        if (bytes[12] === 0xA5 && bytes[13] === L && bytes[14] === crc8([0xA5, L])) {
          var cx = crc32(bytes.slice(12, 15 + L));
          if (bytes[15 + L] === ((cx >>> 24) & 255) && bytes[16 + L] === ((cx >>> 16) & 255) && bytes[17 + L] === ((cx >>> 8) & 255) && bytes[18 + L] === (cx & 255))
            return { text: utf8dec(bytes.slice(15, 15 + L)), offset: t0 / sr, score: scoreM, reps: r + 1 };
        }
      }
      // header locked but no repetition fit or passed CRC-32: a later peak may hold a full frame
    }
    return null;
  }

  return { melBank: melBank, tokenize: tokenize, getFFT: getFFT, hann: hann, analyze: analyze, separate: separate, fingerprint: fingerprint, partials: partials, BANDS: BANDS, FP_SR: FP_SR, aiEncode: aiEncode, aiDecode: aiDecode, aiBand: aiBand };
})();

if (typeof self !== 'undefined' && typeof window === 'undefined' && typeof module === 'undefined') {
  self.onmessage = function (e) {
    var d = e.data, id = d.id;
    function prog(p) { self.postMessage({ id: id, progress: p }); }
    try {
      if (d.type === 'analyze') {
        var a = DSP.analyze(d.mono, d.sr, prog);
        var fp = DSP.fingerprint(d.mono, d.sr);
        self.postMessage({ id: id, result: { analysis: a, fp: fp } }, [a.spec.buffer, a.bands.buffer, a.ssm.buffer, a.onset.buffer, fp.hashes.buffer, fp.times.buffer, fp.peakT.buffer, fp.peakF.buffer]);
      } else if (d.type === 'separate') {
        var s = DSP.separate(d.L, d.R, d.sr, prog), tr = [];
        ['vocals', 'drums', 'bass', 'other'].forEach(function (n) { tr.push(s[n][0].buffer, s[n][1].buffer); });
        self.postMessage({ id: id, result: s }, tr);
      } else if (d.type === 'fingerprint') {
        var f = DSP.fingerprint(d.mono, d.sr);
        self.postMessage({ id: id, result: f }, [f.hashes.buffer, f.times.buffer, f.peakT.buffer, f.peakF.buffer]);
      } else if (d.type === 'aiDecode') {
        self.postMessage({ id: id, result: DSP.aiDecode(d.mono, d.sr) });
      }
    } catch (err) { self.postMessage({ id: id, error: String(err && err.message || err) }); }
  };
}
if (typeof module !== 'undefined') module.exports = DSP;
