/* =========================================================
 * demo.js — 示範模式：用程式「合成」一段哼唱（小星星前兩句）
 * 用途：現場沒有麥克風、太吵、或手機沒有 HTTPS 時的備案，
 * 一樣會走完「音高偵測 → 調性節拍 → 配和弦 → 合成 → 混音」全流程。
 * ========================================================= */
const Demo = (() => {
  /** 產生示範哼唱，回傳 AudioBuffer（C 大調、96 BPM） */
  function makeHumming(ctx) {
    const sr = 44100, bpm = 96, beat = 60 / bpm;
    // 小星星：C C G G | A A G - | F F E E | D D C -   [MIDI 音高, 拍數]
    const melody = [[60,1],[60,1],[67,1],[67,1],[69,1],[69,1],[67,2],
                    [65,1],[65,1],[64,1],[64,1],[62,1],[62,1],[60,2]];
    const lead = 0.4; // 開頭留一點空白，比較像真的錄音
    const total = lead + melody.reduce((s, [, b]) => s + b, 0) * beat + 0.6;
    const buf = ctx.createBuffer(1, Math.ceil(total * sr), sr), d = buf.getChannelData(0);
    let t = lead, phase = 0;
    melody.forEach(([midi, beats]) => {
      const dur = beats * beat - 0.07; // 每個音之間留 70ms 換氣，才分得出兩個相同的音
      const f0 = Pitch.midiToHz(midi), i0 = Math.floor(t * sr), len = Math.floor(dur * sr);
      for (let i = 0; i < len; i++) {
        const tt = i / sr;
        const vib = Math.pow(2, (0.25 * Math.sin(2 * Math.PI * 5.2 * tt)) / 12); // 顫音：每秒 5 次、±0.25 半音
        phase += (2 * Math.PI * f0 * vib) / sr;
        // 人聲感：基頻＋幾個漸弱的諧波
        let s = 0;
        for (let h = 1; h <= 6; h++) s += Math.sin(phase * h) / (h * h * 0.8);
        const env = Math.min(1, tt / 0.04) * Math.min(1, (dur - tt) / 0.06); // 淡入淡出
        d[i0 + i] = 0.3 * s * env + (Math.random() - 0.5) * 0.004; // 加一點點氣音雜訊
      }
      t += beats * beat;
    });
    return buf;
  }
  return { makeHumming };
})();
