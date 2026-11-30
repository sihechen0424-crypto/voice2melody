/* =========================================================
 * app.js — 畫面與流程控制
 *   錄音（getUserMedia + MediaRecorder）→ 分析（pitch.js）
 *   → 配樂（accompany.js）→ 試聽 → 存進歌本（storage.js）
 * ========================================================= */
const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];

// ---------- 全域狀態 ----------
let audioCtx = null;          // 播放、解碼用的 AudioContext（要等使用者點擊後才建立）
let recorder = null, recStream = null, chunks = [];
let analyser = null, waveRAF = 0, timerId = 0, recStart = 0;
let demoSource = null;        // 示範模式正在播放的音源
let demoStartAt = 0;          // 示範開始播放的 AudioContext 時間，用來算「已經播了幾秒」
let starting = false;         // 正在準備錄音（要麥克風、播語音提示）中，防止連點兩次
let startToken = 0;           // 每次開始錄音 +1；準備途中切頁就作廢，避免舊的流程繼續跑
let discardRecording = false; // true = 這次錄音停掉後直接丟掉（例如錄到一半切去歌本），不進配樂
const song = {                // 目前這首歌
  original: null,             // 原音 Blob（原封不動保存）
  vocal: null,                // 原音解碼後的 AudioBuffer
  analysis: null, plan: null,
  accomp: {},                 // 三種風格的伴奏，算過就存起來不用重算
  style: 'piano', mood: '😊',
};
let playing = null;           // 正在播放的 { sources, gains, btn }

const getCtx = () => (audioCtx ||= new (window.AudioContext || window.webkitAudioContext)());

// ---------- 小工具 ----------
function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._id); t._id = setTimeout(() => t.classList.add('hidden'), ms);
}
function busy(on, text = '正在幫你配樂…') { $('#busyText').textContent = text; $('#busy').classList.toggle('hidden', !on); }
/**
 * 語音提示（zh-TW），回傳 Promise：講完才 resolve。
 * 為什麼要等講完：錄音如果跟語音同時開始，喇叭的「開始錄音囉」會被錄進原聲，
 * 跟「保留原聲」的主打衝突。所以流程是「講完 → 才開始錄」。
 * 保險：瀏覽器不支援、播放失敗，或超過 maxMs 還沒講完，都直接 resolve，不會卡住錄音。
 */
function speak(text, maxMs = 3000) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(tid); resolve(); } };
    // 超時保險：時間到就把還沒講完（或起步慢）的語音取消掉，才不會在錄音開始後才冒出來
    const tid = setTimeout(() => { try { window.speechSynthesis?.cancel(); } catch (e) {} finish(); }, maxMs);
    try {
      if (!('speechSynthesis' in window)) return finish();
      const u = new SpeechSynthesisUtterance(text); u.lang = 'zh-TW'; u.rate = 1;
      u.onend = finish; u.onerror = finish;              // 講完或失敗都往下走
      speechSynthesis.cancel(); speechSynthesis.speak(u);
    } catch (e) { finish(); }
  });
}
const fmtTime = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const today = () => { const d = new Date(); return `${d.getMonth() + 1}/${d.getDate()}`; };

// ---------- 頁面切換 ----------
function show(view) {
  // 切頁前先把進行中的錄音／示範停掉，而且「丟掉不配樂」，
  // 不然背景還在錄，最多錄滿 60 秒後又會自己跳回配樂頁
  if (starting) { startToken++; starting = false; setRecordBtnDisabled(false); window.speechSynthesis?.cancel(); }
  if (recorder) stopRecording(true);
  if (demoSource) stopDemo(false);
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('#tabRecord').classList.toggle('active', view !== 'book');
  $('#tabBook').classList.toggle('active', view === 'book');
  $('#btnBack').classList.toggle('hidden', view !== 'studio');
  stopPlayback();
  if (view === 'book') renderBook();
}
$('#tabRecord').onclick = () => {
  // 已經在錄音／示範／準備中，點「唱歌錄音」（就是目前這頁）直接忽略，避免誤觸把錄音丟掉
  if (starting || recorder || demoSource) return;
  show(song.plan ? 'studio' : 'record');
};
$('#tabBook').onclick = () => show('book');
$('#btnBack').onclick = () => show('record');

// ======================================================
// 畫面一：錄音
// ======================================================
function setRecordingUI(on, hint) {
  $('#view-record').classList.toggle('recording', on);
  $('#btnRecord .label').textContent = on ? '唱好了' : '開始唱歌';
  // 螢幕報讀（視障／肢障使用者常用）讀的是 aria-label，要跟畫面上的字同步
  $('#btnRecord').setAttribute('aria-label', on ? '唱好了，停止錄音' : '開始唱歌');
  $('#btnRecord .icon').textContent = on ? '⏹' : '🎤';
  $('#recHint').innerHTML = hint || (on ? '錄音中…<br>盡情唱吧！' : '準備好就按下面<br>唱歌囉！');
  $('#btnDemo').classList.toggle('hidden', on);
}

/** 畫跳動音浪：從 analyser 拿到即時音量，畫成一排圓角長條 */
function drawWave() {
  const cv = $('#wave'), g = cv.getContext('2d');
  const data = new Uint8Array(analyser.frequencyBinCount);
  const bars = 24, w = cv.width / bars;
  const loop = () => {
    analyser.getByteFrequencyData(data);
    g.clearRect(0, 0, cv.width, cv.height);
    for (let i = 0; i < bars; i++) {
      // 左右對稱：中間放人聲最強的低頻（約 0～1.5kHz），往兩邊越來越高頻
      const v = data[Math.floor(Math.abs(i - bars / 2 + 0.5) * 1.4)] / 255;
      const h = Math.max(12, v * cv.height * 0.95);
      g.fillStyle = i % 2 ? '#D95F4C' : '#B23828';
      g.beginPath(); g.roundRect(i * w + 6, (cv.height - h) / 2, w - 12, h, 10); g.fill();
    }
    waveRAF = requestAnimationFrame(loop);
  };
  loop();
}
function startTimer() {
  recStart = performance.now(); $('#timer').textContent = '00:00';
  timerId = setInterval(() => {
    const s = (performance.now() - recStart) / 1000;
    $('#timer').textContent = fmtTime(s);
    if (s > 60 && recorder) stopRecording(); // 最多錄 60 秒
  }, 200);
}
function stopVisuals() {
  cancelAnimationFrame(waveRAF); clearInterval(timerId);
  const cv = $('#wave'); cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);
}

/** 準備期間（要麥克風、播語音）把大按鈕鎖住，避免連點兩下開出兩個麥克風串流 */
function setRecordBtnDisabled(on) {
  $('#btnRecord').disabled = on; $('#btnDemo').disabled = on;
}

async function startRecording() {
  if (starting || recorder) return;              // 已經在準備或錄音中，忽略重複點擊
  const ctx = getCtx(); ctx.resume();
  if (!navigator.mediaDevices?.getUserMedia) {
    $('#recStatus').textContent = '這個瀏覽器不能錄音（需要 HTTPS），請用示範模式';
    return;
  }
  starting = true; setRecordBtnDisabled(true);
  const token = ++startToken;                    // 記住這次是第幾次，途中切頁就會對不上
  try {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true } });
    } catch (e) {
      // 依錯誤種類給不同提示：被拒絕 vs 根本沒有麥克風
      $('#recStatus').textContent =
        e.name === 'NotAllowedError' ? '沒有麥克風權限，請到瀏覽器設定允許，或改用示範模式' :
        e.name === 'NotFoundError'   ? '找不到麥克風，請接上麥克風，或改用示範模式' :
                                       '麥克風打不開，可以改用示範模式';
      return;
    }
    // 等麥克風權限的時候使用者可能已經切頁了：作廢、關麥克風，也不要播語音
    if (token !== startToken) { stream.getTracks().forEach(t => t.stop()); return; }
    $('#recStatus').textContent = '';
    $('#recHint').innerHTML = '聽完提示<br>就開始唱喔';
    await speak('開始錄音囉');                    // 重大 1：語音講完才開始錄，提示不會進原聲
    if (token !== startToken) { stream.getTracks().forEach(t => t.stop()); return; } // 途中切頁了，作廢

    recStream = stream; chunks = []; discardRecording = false;
    recorder = new MediaRecorder(recStream);
    recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
    recorder.onstop = async () => {
      recStream.getTracks().forEach(t => t.stop()); // 關掉麥克風（指示燈會熄）
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      recorder = null;
      if (discardRecording) { discardRecording = false; return; } // 切頁中斷的錄音，不配樂
      try {
        const buf = await getCtx().decodeAudioData(await blob.arrayBuffer());
        if (buf.duration < 1.5) { $('#recStatus').textContent = '太短了，再唱久一點點喔！'; return; }
        await processSong(blob, buf);
      } catch (e) { console.error(e); $('#recStatus').textContent = '讀取錄音失敗，請再試一次'; }
    };
    recorder.start();
    analyser = ctx.createAnalyser(); analyser.fftSize = 512;
    ctx.createMediaStreamSource(recStream).connect(analyser); // 只接到 analyser 畫圖，不播出來（避免回授）
    setRecordingUI(true); drawWave(); startTimer();
  } finally {
    if (token === startToken) { starting = false; setRecordBtnDisabled(false); }
  }
}
/** 停止錄音。discard = true 表示丟掉這次錄音（不進配樂頁） */
function stopRecording(discard = false) {
  stopVisuals(); setRecordingUI(false);
  if (recorder && recorder.state !== 'inactive') { discardRecording = discard; recorder.stop(); }
}

$('#btnRecord').onclick = () => {
  if (demoSource) return stopDemo(true);         // 示範中按「唱好了」：停下來，用已播的部分配樂
  if (recorder) stopRecording(); else startRecording();
};

/** 示範模式：播放合成的哼唱（畫面跟真的錄音一樣），播完自動進入配樂 */
$('#btnDemo').onclick = async () => {
  if (starting || recorder || demoSource) return;
  const ctx = getCtx(); ctx.resume();            // iOS：要在使用者點擊時 resume 才有聲音
  starting = true; setRecordBtnDisabled(true);
  const token = ++startToken;
  try {
    await speak('開始錄音囉');                    // 跟真的錄音一樣：先講完提示再開始
    if (token !== startToken) return;            // 途中切頁了
    const buf = Demo.makeHumming(ctx);
    analyser = ctx.createAnalyser(); analyser.fftSize = 512;
    demoSource = ctx.createBufferSource(); demoSource.buffer = buf;
    demoSource.connect(analyser).connect(ctx.destination);
    setRecordingUI(true, '示範哼唱播放中…<br>（小星星）');
    drawWave(); startTimer();
    demoSource.onended = () => stopDemo(true);   // 自然播完 = 整段拿去配樂
    demoStartAt = ctx.currentTime;
    demoSource.start();
  } finally {
    if (token === startToken) { starting = false; setRecordBtnDisabled(false); }
  }
};

/**
 * 停止示範。process = true：把「已經播出來的那段」當成錄音拿去配樂（跟真的按唱好了一樣）；
 * process = false：直接丟掉（切頁時用）。
 */
function stopDemo(process) {
  if (!demoSource) return;
  const src = demoSource, buf = src.buffer; demoSource = null;
  const played = Math.min(buf.duration, getCtx().currentTime - demoStartAt);
  src.onended = null; try { src.stop(); } catch (e) {}
  stopVisuals(); setRecordingUI(false);
  if (!process) return;
  if (played < 1.5) { $('#recStatus').textContent = '太短了，再唱久一點點喔！'; return; }
  const part = played >= buf.duration - 0.05 ? buf : sliceBuffer(buf, played);
  processSong(Storage.encodeWAV(part), part);    // processSong 自己有 try/catch，不會卡住
}
/** 複製一份人聲，把最大聲的地方調到 target（最多放大 maxGain 倍），原本的 buf 不會被改到 */
function louderCopy(buf, target = 0.9, maxGain = 6) {
  let peak = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    for (const v of buf.getChannelData(c)) peak = Math.max(peak, Math.abs(v));
  }
  if (peak === 0) return buf;
  const k = Math.min(maxGain, target / peak);
  if (k <= 1) return buf; // 已經夠大聲就不動
  const out = getCtx().createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const src = buf.getChannelData(c), dst = out.getChannelData(c);
    for (let i = 0; i < src.length; i++) dst[i] = src[i] * k;
  }
  return out;
}
/** 取 AudioBuffer 的前 sec 秒，複製成一個新的 AudioBuffer */
function sliceBuffer(buf, sec) {
  const n = Math.floor(sec * buf.sampleRate);
  const out = getCtx().createBuffer(buf.numberOfChannels, n, buf.sampleRate);
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(0, n), c);
  return out;
}

// ======================================================
// 畫面二：分析＋配樂＋試聽
// ======================================================
async function processSong(originalBlob, vocalBuffer) {
  busy(true, '正在聽你唱了什麼…');
  // 重大 2：任何一步出錯都要把「處理中」遮罩關掉（finally），畫面才不會卡死
  try {
    await new Promise(r => setTimeout(r, 50)); // 讓遮罩先畫出來
    song.original = originalBlob; song.vocal = vocalBuffer; song.accomp = {};
    song.analysis = Pitch.analyze(vocalBuffer);                          // 步驟 1～3
    song.plan = Accompany.chooseChords(song.analysis, vocalBuffer.duration); // 步驟 4
    // 手機錄音常常偏小聲：分析完之後，另外做一份「放大過的人聲」給試聽和混音用。
    // 原音檔（song.original）完全不動；放大最多 6 倍，避免把背景雜音也放太大。
    song.vocal = louderCopy(vocalBuffer, 0.75, 6);
    console.log('分析結果', song.analysis.key.name, song.analysis.bpm, 'BPM', song.analysis.notes.length, '個音符');
    if (song.analysis.notes.length < 3) toast('旋律有點聽不清楚，先用預設節拍配樂', 3000);
    $('#keyText').textContent = song.analysis.key.name;
    $('#bpmText').textContent = song.analysis.bpm + ' BPM';
    $('#progText').textContent = Accompany.progressionText(song.plan);
    $('#songTitle').value = `${today()} 的歌`;
    await selectStyle(song.style);
    busy(false);
    show('studio');
  } catch (e) {
    console.error(e);
    song.plan = null;                          // 分析失敗就不要讓「錄音」頁籤跳到半成品的配樂頁
    toast('出了點問題，再試一次', 3000);
  } finally { busy(false); }
}

/** 選風格：沒算過就合成（步驟 5） */
async function selectStyle(style) {
  stopPlayback();
  song.style = style;
  $$('.style-card').forEach(c => c.classList.toggle('selected', c.dataset.style === style));
  if (!song.accomp[style]) {
    busy(true, '正在幫你配樂…');
    try {
      song.accomp[style] = await Accompany.renderAccompaniment(song.plan, style, song.vocal.duration);
    } catch (e) {
      console.error(e); toast('配樂失敗，換一種風格試試', 3000);
    } finally { busy(false); }
  }
}
$$('.style-card').forEach(c => c.onclick = () => selectStyle(c.dataset.style));

/** 播放：清唱只播原音；配樂版同時播原音＋伴奏，各自接一個音量 GainNode（滑桿即時調） */
function play(withAccomp, btn) {
  const wasSame = playing && playing.btn === btn;
  stopPlayback();
  if (wasSame) return; // 再按一次 = 停止
  const ctx = getCtx(); ctx.resume();
  if (withAccomp && !song.accomp[song.style]) { toast('這個風格還沒配好，請再點一次風格'); return; }
  const tracks = [[song.vocal, +$('#volVocal').value]];
  if (withAccomp) tracks.push([song.accomp[song.style], +$('#volAcc').value]);
  const t = ctx.currentTime + 0.05, sources = [], gains = [];
  tracks.forEach(([buf, vol]) => {
    const s = ctx.createBufferSource(), g = ctx.createGain();
    s.buffer = buf; g.gain.value = vol; s.connect(g).connect(ctx.destination); s.start(t);
    sources.push(s); gains.push(g);
  });
  sources[0].onended = () => playing && playing.sources === sources && stopPlayback();
  playing = { sources, gains, btn, label: btn.textContent };
  btn.classList.add('playing'); btn.textContent = '⏹ 停止';
}
function stopPlayback() {
  if (!playing) return;
  playing.sources.forEach(s => { try { s.onended = null; s.stop(); } catch (e) {} });
  if (playing.btn) { playing.btn.classList.remove('playing'); playing.btn.textContent = playing.label; }
  if (playing.audio) { playing.audio.pause(); URL.revokeObjectURL(playing.audio.src); }
  playing = null;
}
$('#btnPlayOrig').onclick = e => play(false, e.currentTarget);
$('#btnPlayMix').onclick = e => play(true, e.currentTarget);
$('#volVocal').oninput = e => playing?.gains?.[0] && (playing.gains[0].gain.value = +e.target.value);
$('#volAcc').oninput = e => playing?.gains?.[1] && (playing.gains[1].gain.value = +e.target.value);
$$('.mood').forEach(m => m.onclick = () => {
  song.mood = m.dataset.mood;
  $$('.mood').forEach(x => x.classList.toggle('selected', x === m));
});

/** 保存：原音 Blob 原封不動 + 用目前音量混出的配樂版 WAV，一起存進 IndexedDB */
$('#btnSave').onclick = async () => {
  stopPlayback();
  busy(true, '保存中…');
  try {
    if (!song.accomp[song.style]) throw new Error('伴奏還沒配好');
    const mixed = await Accompany.mix(song.vocal, song.accomp[song.style], +$('#volVocal').value, +$('#volAcc').value);
    await Storage.addSong({
      title: $('#songTitle').value.trim() || `${today()} 的歌`,
      mood: song.mood, date: Date.now(), style: song.style,
      key: song.analysis.key.name, progression: Accompany.progressionText(song.plan),
      original: song.original, mixed: Storage.encodeWAV(mixed),   // 原音 Blob 原封不動存
    });
    busy(false);
    toast('已存進我的歌本 🎉');
    show('book');
  } catch (e) {
    // 常見原因：無痕模式、手機空間不夠（IndexedDB 寫不進去）
    console.error(e); toast('保存失敗，可能是空間不夠或無痕模式，再試一次', 3500);
  } finally { busy(false); }
};

// ======================================================
// 畫面三：我的歌本
// ======================================================
const STYLE_NAME = { piano: '🎹 鋼琴', guitar: '🎸 吉他', light: '🎵 輕快' };

async function renderBook() {
  let songs = [];
  try { songs = await Storage.listSongs(); }
  catch (e) { console.error(e); toast('讀不到歌本，可能是無痕模式', 3000); }
  $('#emptyBook').classList.toggle('hidden', songs.length > 0);
  const list = $('#songList'); list.innerHTML = '';
  songs.forEach(s => {
    const d = new Date(s.date);
    const card = document.createElement('div');
    card.className = 'song';
    card.innerHTML = `
      <div class="song-head"><div class="song-mood">${s.mood}</div>
        <div><div class="song-title"></div>
        <div class="song-meta">${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}・${STYLE_NAME[s.style]}・${s.key}</div></div></div>
      <div class="song-actions">
        <button class="p-orig">▶ 原音</button><button class="p-mix">▶ 配樂版</button><button class="share">⤴ 分享</button>
      </div>`;
    card.querySelector('.song-title').textContent = s.title; // 用 textContent 避免歌名夾帶 HTML
    card.querySelector('.p-orig').onclick = e => playBlob(s.original, e.currentTarget);
    card.querySelector('.p-mix').onclick = e => playBlob(s.mixed, e.currentTarget);
    card.querySelector('.share').onclick = () => shareSong(s);
    list.appendChild(card);
  });
}

/** 歌本播放：直接用 <audio> 播存起來的檔案 */
function playBlob(blob, btn) {
  const wasSame = playing && playing.btn === btn;
  stopPlayback();
  if (wasSame) return;
  const audio = new Audio(URL.createObjectURL(blob));
  audio.onended = () => playing && playing.audio === audio && stopPlayback();
  playing = { sources: [], audio, btn, label: btn.textContent };
  // iOS 可能拒絕播放（例如靜音模式或沒有使用者手勢），接住錯誤、把按鈕還原
  audio.play().catch(e => { console.error(e); if (playing?.audio === audio) stopPlayback(); toast('播放失敗，再點一次試試'); });
  btn.classList.add('playing'); btn.textContent = '⏹ 停止';
}

/** 分享配樂版 WAV：手機支援就叫出系統分享選單（LINE 等），不支援就直接下載 */
async function shareSong(s) {
  const file = new File([s.mixed], `${s.title}.wav`, { type: 'audio/wav' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: s.title, text: '聽聽我唱的歌！（心聲成曲）' });
      return;
    }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('已下載 WAV 檔');
}

// 給自動測試／截圖用的入口（不影響一般使用）
window.V2M = { song, show, Storage };
