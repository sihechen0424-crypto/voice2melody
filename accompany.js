/* =========================================================
 * accompany.js — 幫旋律配伴奏（配樂演算法第 4～5 步）
 *   步驟 4：每一小節，挑一個「最符合這小節旋律」的順階和弦
 *   步驟 5：用 Web Audio 的 OfflineAudioContext 合成三種伴奏
 *           （鋼琴／吉他／輕快），再和「原音」混成配樂版
 * 原音不會被修改：混音時只是把原音「複製一份」疊上伴奏。
 * ========================================================= */
const Accompany = (() => {
  const SR = 44100;
  const NAMES = Pitch.NOTE_NAMES;

  /** 列出這個調的 6 個常用順階和弦（三和弦） */
  function diatonicChords(key) {
    // [距離主音幾個半音, 大三(major)/小三(minor), 羅馬數字, 偏好加分]
    const table = key.mode === 'major'
      ? [[0, 'maj', 'I', 0.3], [2, 'min', 'ii', 0], [4, 'min', 'iii', -0.1], [5, 'maj', 'IV', 0.2], [7, 'maj', 'V', 0.2], [9, 'min', 'vi', 0.1]]
      : [[0, 'min', 'i', 0.3], [3, 'maj', 'III', 0], [5, 'min', 'iv', 0.2], [7, 'maj', 'V', 0.2], [8, 'maj', 'VI', 0.1], [10, 'maj', 'VII', 0]];
    return table.map(([off, quality, roman, bias]) => {
      const root = (key.tonic + off) % 12;
      const tones = [root, (root + (quality === 'maj' ? 4 : 3)) % 12, (root + 7) % 12];
      return { root, quality, roman, bias, tones, name: NAMES[root] + (quality === 'min' ? 'm' : '') };
    });
  }

  /**
   * 步驟 4：切小節、選和弦。
   * 每小節 4 拍。對每個候選和弦打分數：
   *   旋律音落在和弦組成音上 → 加上「該音唱了幾秒」；I、IV、V 這類常用和弦有一點偏好分數。
   * 第一小節和最後一小節偏好主和弦，聽起來比較「有開始、有結束」。
   */
  function chooseChords(analysis, durationSec) {
    const { notes, key, bpm } = analysis;
    const chords = diatonicChords(key);
    const barDur = (60 / bpm) * 4;
    const start = notes.length ? Math.max(0, notes[0].start - 0.05) : 0;
    const lastEnd = notes.length ? notes[notes.length - 1].end : durationSec;
    const barCount = Math.max(1, Math.ceil((lastEnd - start) / barDur));
    const bars = [];
    for (let b = 0; b < barCount; b++) {
      const t0 = start + b * barDur, t1 = t0 + barDur;
      let best = chords[0], bestScore = -Infinity;
      chords.forEach((c, idx) => {
        let score = c.bias * 0.3;
        notes.forEach(n => {
          const overlap = Math.min(n.end, t1) - Math.max(n.start, t0);
          if (overlap > 0 && c.tones.includes(n.midi % 12)) score += overlap;
          if (overlap > 0 && n.midi % 12 === c.root) score += overlap * 0.3; // 旋律唱到和弦根音，更搭
        });
        if ((b === 0 || b === barCount - 1) && idx === 0) score += 0.4;
        if (b > 0 && c === bars[b - 1].chord) score -= 0.15; // 稍微鼓勵和弦有變化
        if (score > bestScore) { bestScore = score; best = c; }
      });
      bars.push({ start: t0, dur: barDur, chord: best });
    }
    return { bars, barDur, beat: 60 / bpm, start };
  }

  /** 和弦組成音 → 實際 MIDI 音高（放在 C3～B3 附近） */
  const voicing = (chord, base = 48) => {
    const r = base + chord.root;
    return [r, r + (chord.quality === 'maj' ? 4 : 3), r + 7];
  };
  const hz = Pitch.midiToHz;

  // ---------- 三種音色 ----------

  /** 鋼琴：幾個諧波（基頻＋倍頻）疊加，音量快速衝上去再慢慢衰減 */
  function pianoNote(ctx, out, freq, t, dur, vel) {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.005);
    g.gain.exponentialRampToValueAtTime(vel * 0.3, t + 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    g.connect(out);
    [[1, 1], [2, 0.45], [3, 0.2], [4, 0.1]].forEach(([mult, amp]) => {
      const o = ctx.createOscillator(), og = ctx.createGain();
      o.frequency.value = freq * mult; og.gain.value = amp;
      o.connect(og).connect(g); o.start(t); o.stop(t + dur + 0.05);
    });
  }

  /** 吉他：Karplus-Strong 撥弦演算法 —— 一小段雜訊不停「延遲＋平均」，就會變成撥弦聲 */
  const ksCache = {};
  function pluckBuffer(ctx, freq) {
    const k = Math.round(freq);
    if (ksCache[k]) return ksCache[k];
    const len = Math.floor(SR * 1.6), N = Math.round(SR / freq);
    const buf = ctx.createBuffer(1, len, SR), y = buf.getChannelData(0);
    for (let i = 0; i <= N; i++) y[i] = Math.random() * 2 - 1;          // 初始：隨機雜訊 = 撥動琴弦
    for (let i = N + 1; i < len; i++) y[i] = 0.996 * 0.5 * (y[i - N] + y[i - N - 1]); // 延遲＋平均 = 琴弦振動並衰減
    return (ksCache[k] = buf);
  }
  function pluck(ctx, out, freq, t, vel) {
    const s = ctx.createBufferSource(), g = ctx.createGain();
    s.buffer = pluckBuffer(ctx, freq); g.gain.value = vel;
    s.connect(g).connect(out); s.start(t);
  }

  /** 輕快：三角波短音（分解和弦用） */
  function blip(ctx, out, freq, t, dur, vel) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'triangle'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(out); o.start(t); o.stop(t + dur + 0.02);
  }
  /** 簡單鼓組：大鼓＝快速下滑的正弦波；小鼓、腳踏鈸＝濾波後的雜訊 */
  function drums(ctx, out, t, type) {
    if (type === 'kick') {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.setValueAtTime(130, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
      g.gain.setValueAtTime(0.9, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      o.connect(g).connect(out); o.start(t); o.stop(t + 0.3);
      return;
    }
    const len = Math.floor(SR * 0.2), buf = ctx.createBuffer(1, len, SR), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = buf;
    f.type = type === 'hat' ? 'highpass' : 'bandpass';
    f.frequency.value = type === 'hat' ? 7000 : 1800;
    const vol = type === 'hat' ? 0.12 : 0.35, len2 = type === 'hat' ? 0.05 : 0.15;
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + len2);
    s.connect(f).connect(g).connect(out); s.start(t); s.stop(t + 0.2);
  }

  /** 步驟 5a：依風格把每小節的和弦「彈」出來，算出伴奏音檔 */
  async function renderAccompaniment(plan, style, totalSec) {
    const length = Math.ceil(SR * (totalSec + 1.5));
    const ctx = new OfflineAudioContext(1, length, SR);
    const master = ctx.createGain(); master.gain.value = 0.5; master.connect(ctx.destination);
    const { bars, beat } = plan;

    bars.forEach(({ start, chord }) => {
      const [r, third, fifth] = voicing(chord);
      if (style === 'piano') {
        // 鋼琴：第 1 拍彈低音根音＋和弦，第 3 拍再彈一次和弦
        pianoNote(ctx, master, hz(r - 12), start, beat * 4, 0.35);
        [0, 2].forEach(bt => [r + 12, third + 12, fifth].forEach(m =>
          pianoNote(ctx, master, hz(m), start + bt * beat, beat * 2.2, 0.16)));
      } else if (style === 'guitar') {
        // 吉他：每拍往下刷、2.5 拍和 4.5 拍輕輕往上刷，每條弦間隔 12ms 才像「刷」
        const strings = [r - 12, fifth - 12, r, third, fifth, r + 12];
        [[0, 1, 0.5], [1, 1, 0.4], [1.5, -1, 0.25], [2, 1, 0.45], [3, 1, 0.4], [3.5, -1, 0.25]].forEach(([bt, dir, vel]) => {
          const order = dir > 0 ? strings : [...strings].reverse();
          order.forEach((m, i) => pluck(ctx, master, hz(m), start + bt * beat + i * 0.012, vel * 0.5));
        });
      } else {
        // 輕快：八分音符分解和弦＋大鼓（1、3 拍）＋小鼓（2、4 拍）＋腳踏鈸（每半拍）
        const arp = [r, third, fifth, r + 12, fifth, third, fifth, r + 12];
        arp.forEach((m, i) => blip(ctx, master, hz(m + 12), start + i * beat / 2, beat * 0.45, 0.22));
        blip(ctx, master, hz(r - 12), start, beat * 1.8, 0.3);
        blip(ctx, master, hz(r - 12), start + 2 * beat, beat * 1.8, 0.3);
        for (let i = 0; i < 8; i++) drums(ctx, master, start + i * beat / 2, 'hat');
        [0, 2].forEach(bt => drums(ctx, master, start + bt * beat, 'kick'));
        [1, 3].forEach(bt => drums(ctx, master, start + bt * beat, 'snare'));
      }
    });
    const buf = await ctx.startRendering();
    normalize(buf, 0.8);
    return buf;
  }

  /** 步驟 5b：混音 = 原音 × 人聲音量 ＋ 伴奏 × 伴奏音量（原音本身不會被改到） */
  async function mix(vocal, accomp, vocalVol = 1, accVol = 0.6) {
    const length = Math.max(Math.ceil(vocal.duration * SR), accomp.length);
    const ctx = new OfflineAudioContext(1, length, SR);
    [[vocal, vocalVol], [accomp, accVol]].forEach(([b, v]) => {
      const s = ctx.createBufferSource(), g = ctx.createGain();
      s.buffer = b; g.gain.value = v; s.connect(g).connect(ctx.destination); s.start(0);
    });
    const out = await ctx.startRendering();
    normalize(out, 0.95);
    return out;
  }

  /** 音量正規化：最大聲的地方調到 target，避免爆音或太小聲 */
  function normalize(buf, target) {
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      let peak = 0; for (const v of d) peak = Math.max(peak, Math.abs(v));
      if (peak > 0) { const k = target / peak; for (let i = 0; i < d.length; i++) d[i] *= k; }
    }
  }

  /** 給畫面顯示用：「C–Am–F–G」這種和弦進行（相鄰重複的合併） */
  function progressionText(plan, max = 8) {
    const names = [];
    plan.bars.forEach(b => { if (names[names.length - 1] !== b.chord.name) names.push(b.chord.name); });
    return names.slice(0, max).join('–') + (names.length > max ? '…' : '');
  }

  return { chooseChords, renderAccompaniment, mix, progressionText, diatonicChords };
})();
