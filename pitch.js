/* =========================================================
 * pitch.js — 聽懂你唱了什麼（配樂演算法第 1～3 步）
 *   步驟 1：音高偵測（YIN 演算法）—— 每一小段時間（音框）算出頻率
 *   步驟 2：轉成旋律 —— 頻率 → MIDI 音符編號，再把相同音高的音框合併成「音符」
 *   步驟 3：判斷調性（Krumhansl 調性輪廓）與節拍（音符起音間隔估 BPM）
 * 全部在瀏覽器本機計算，不需要網路。
 * ========================================================= */
const Pitch = (() => {
  const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

  /** 把取樣率降到約 11kHz：人聲音高 < 1000Hz，降取樣可以讓計算快 4 倍 */
  function downsample(data, sr, targetSr = 11025) {
    const factor = Math.max(1, Math.floor(sr / targetSr));
    const out = new Float32Array(Math.floor(data.length / factor));
    for (let i = 0; i < out.length; i++) {
      let sum = 0; // 取平均 = 簡單的低通濾波，避免雜訊
      for (let j = 0; j < factor; j++) sum += data[i * factor + j];
      out[i] = sum / factor;
    }
    return { data: out, sr: sr / factor };
  }

  /**
   * YIN 音高偵測：對一個音框找「最像自己的平移量 τ」，頻率 = 取樣率 / τ
   * 回傳頻率 (Hz)；找不到明顯音高回傳 0
   */
  function yin(frame, sr, minHz = 70, maxHz = 1000, threshold = 0.15) {
    const minLag = Math.floor(sr / maxHz);
    const maxLag = Math.min(Math.floor(sr / minHz), frame.length >> 1);
    const W = frame.length - maxLag;
    const d = new Float32Array(maxLag + 1);
    // (1) 差異函數：把波形平移 τ 後和原本相減，越像差異越小
    for (let tau = 1; tau <= maxLag; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) { const x = frame[i] - frame[i + tau]; s += x * x; }
      d[tau] = s;
    }
    // (2) 累積平均正規化（CMNDF），避免把 τ=0 附近誤判成最像
    const cmnd = new Float32Array(maxLag + 1);
    cmnd[0] = 1; let running = 0;
    for (let tau = 1; tau <= maxLag; tau++) {
      running += d[tau];
      cmnd[tau] = running > 0 ? d[tau] * tau / running : 1;
    }
    // (3) 找第一個低於門檻的谷底
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmnd[tau] < threshold) {
        while (tau + 1 <= maxLag && cmnd[tau + 1] < cmnd[tau]) tau++;
        // (4) 拋物線內插讓 τ 更精準
        const a = cmnd[tau - 1] ?? cmnd[tau], b = cmnd[tau], c = cmnd[tau + 1] ?? cmnd[tau];
        const denom = a - 2 * b + c;
        const shift = denom !== 0 ? 0.5 * (a - c) / denom : 0;
        return sr / (tau + shift);
      }
    }
    return 0;
  }

  /** 步驟 1：逐框偵測音高，回傳 [{t: 秒, hz, rms}] */
  function detectPitches(samples, sampleRate) {
    const { data, sr } = downsample(samples, sampleRate);
    const frameSize = 1024, hop = 256; // 約 93ms 音框、每 23ms 算一次
    // 用整段最大音量的比例當「有在唱」的門檻
    let peak = 0; for (const v of data) peak = Math.max(peak, Math.abs(v));
    const gate = Math.max(0.01, peak * 0.08);
    const frames = [];
    for (let start = 0; start + frameSize <= data.length; start += hop) {
      const frame = data.subarray(start, start + frameSize);
      let e = 0; for (const v of frame) e += v * v;
      const rms = Math.sqrt(e / frameSize);
      const hz = rms > gate ? yin(frame, sr) : 0; // 太小聲就當作沒唱
      frames.push({ t: (start + frameSize / 2) / sr, hz, rms });
    }
    return { frames, hopSec: hop / sr };
  }

  const hzToMidi = hz => 69 + 12 * Math.log2(hz / 440);
  const midiToHz = m => 440 * Math.pow(2, (m - 69) / 12);
  const midiName = m => NOTE_NAMES[((Math.round(m) % 12) + 12) % 12] + (Math.floor(Math.round(m) / 12) - 1);

  /** 步驟 2：音框 → 音符。相同 MIDI 音高、連續出現的音框合併成一個音符 */
  function framesToNotes(frames, hopSec) {
    // 先轉成 MIDI，並做 5 點中位數濾波，去掉偶發的跳音
    const midi = frames.map(f => (f.hz > 0 ? hzToMidi(f.hz) : 0));
    const smooth = midi.map((_, i) => {
      const w = midi.slice(Math.max(0, i - 2), i + 3).filter(v => v > 0);
      if (midi[i] === 0 || w.length < 2) return 0;
      w.sort((a, b) => a - b);
      return w[w.length >> 1];
    });
    const notes = [];
    let cur = null;
    smooth.forEach((m, i) => {
      const r = m > 0 ? Math.round(m) : 0;
      if (cur && r === cur.midi) { cur.end = frames[i].t; return; }
      if (cur) notes.push(cur);
      cur = r ? { midi: r, start: frames[i].t, end: frames[i].t } : null;
    });
    if (cur) notes.push(cur);
    // 太短（< 80ms）的音符多半是滑音或雜訊，丟掉
    return notes
      .map(n => ({ ...n, dur: n.end - n.start + hopSec }))
      .filter(n => n.dur >= 0.08);
  }

  // Krumhansl-Kessler 調性輪廓：每個音在大調／小調中「聽起來多重要」
  const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function correlation(a, b) {
    const ma = a.reduce((s, v) => s + v, 0) / 12, mb = b.reduce((s, v) => s + v, 0) / 12;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < 12; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }

  /** 步驟 3a：判斷調性。統計 12 個音各唱了多久，跟 24 個調的輪廓比相關係數，最高的就是答案 */
  function detectKey(notes) {
    const hist = new Array(12).fill(0);
    notes.forEach(n => { hist[n.midi % 12] += n.dur; });
    let best = { tonic: 0, mode: 'major', score: -2 };
    for (let tonic = 0; tonic < 12; tonic++) {
      const rot = hist.map((_, i) => hist[(i + tonic) % 12]); // 把候選主音轉到第 0 格
      const sMaj = correlation(rot, MAJOR), sMin = correlation(rot, MINOR);
      if (sMaj > best.score) best = { tonic, mode: 'major', score: sMaj };
      if (sMin > best.score) best = { tonic, mode: 'minor', score: sMin };
    }
    best.name = NOTE_NAMES[best.tonic] + (best.mode === 'major' ? ' 大調' : ' 小調');
    return best;
  }

  /** 步驟 3b：估計節拍。取相鄰音符起音間隔的中位數當「一拍」，換算成 BPM（限制在 60～140） */
  function estimateTempo(notes) {
    const iois = [];
    for (let i = 1; i < notes.length; i++) {
      const d = notes[i].start - notes[i - 1].start;
      if (d > 0.15 && d < 2) iois.push(d);
    }
    if (iois.length < 3) return 90; // 音符太少就用預設 90 BPM
    iois.sort((a, b) => a - b);
    let bpm = 60 / iois[iois.length >> 1];
    while (bpm < 60) bpm *= 2;   // 太慢 → 可能把兩拍當一拍
    while (bpm > 140) bpm /= 2;  // 太快 → 可能把半拍當一拍
    return Math.round(bpm);
  }

  /** 一次跑完 1～3 步 */
  function analyze(audioBuffer) {
    const ch = audioBuffer.getChannelData(0);
    const { frames, hopSec } = detectPitches(ch, audioBuffer.sampleRate);
    const notes = framesToNotes(frames, hopSec);
    const key = detectKey(notes);
    const bpm = estimateTempo(notes);
    return { frames, notes, key, bpm };
  }

  return { analyze, detectPitches, framesToNotes, detectKey, estimateTempo, hzToMidi, midiToHz, midiName, NOTE_NAMES };
})();
