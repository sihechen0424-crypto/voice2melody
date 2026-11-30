/* =========================================================
 * storage.js — 我的歌本存檔（IndexedDB）＋ WAV 匯出
 * IndexedDB 是瀏覽器內建的資料庫，可以直接存音檔（Blob），
 * 資料只留在這支手機上，不會上傳。
 * ========================================================= */
const Storage = (() => {
  const DB_NAME = 'voice2melody', STORE = 'songs';

  /** 把 IndexedDB 的錯誤換成看得懂的訊息，原本的錯誤放在 cause 方便除錯 */
  function friendlyError(err, fallback) {
    const name = err && err.name;
    let msg = fallback;
    if (name === 'QuotaExceededError') msg = '手機空間不夠，存不進歌本';
    else if (name === 'InvalidStateError' || name === 'SecurityError') msg = '這個瀏覽器模式不能存檔（例如無痕模式）';
    const e = new Error(msg);
    e.cause = err;
    return e;
  }

  function open() {
    return new Promise((resolve, reject) => {
      // 部分瀏覽器（或隱私設定）根本沒有 IndexedDB，直接丟錯，不要讓程式卡住
      if (!('indexedDB' in window) || !window.indexedDB) {
        reject(new Error('這個瀏覽器不支援存檔功能'));
        return;
      }
      let req;
      try { req = indexedDB.open(DB_NAME, 1); }
      catch (err) { reject(friendlyError(err, '打不開歌本資料庫')); return; }
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(friendlyError(req.error, '打不開歌本資料庫'));
      // 另一個分頁開著舊版資料庫時會被擋住，與其一直等，不如直接提示
      req.onblocked = () => reject(new Error('請先關掉其他開著這個網頁的分頁再試一次'));
    });
  }

  /**
   * 共用：開一個交易（transaction）執行一個動作。
   * 成功 → resolve(結果)；任何一步失敗（寫入錯誤、交易中止、容量不足）→ reject(Error)，
   * 讓 app.js 的 try/catch 接得到，畫面上的「處理中」才會關掉。
   */
  async function run(mode, fn) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        let req;
        try {
          const tx = db.transaction(STORE, mode);
          tx.oncomplete = () => resolve(req && req.result);
          tx.onerror = () => reject(friendlyError(tx.error, '存取歌本時出錯'));
          // 容量不足時常常只觸發 abort、不觸發 error，所以兩個都要接
          tx.onabort = () => reject(friendlyError(tx.error, '存取歌本被中止（可能是空間不夠）'));
          req = fn(tx.objectStore(STORE)); // 例如 add() 的資料不能存時，這裡會同步丟錯
        } catch (err) {
          reject(friendlyError(err, '存取歌本時出錯'));
        }
      });
    } finally {
      db.close(); // 每次用完就關，避免連線越開越多
    }
  }

  /** song = { title, mood, date, style, key, progression, original: Blob(原音), mixed: Blob(配樂版) } */
  const addSong = song => run('readwrite', s => s.add(song));
  const listSongs = async () => (await run('readonly', s => s.getAll())).sort((a, b) => b.date - a.date);
  const deleteSong = id => run('readwrite', s => s.delete(id));

  /** AudioBuffer → WAV 檔（16-bit PCM）。WAV = 44 bytes 檔頭 + 一個個取樣值 */
  function encodeWAV(buffer) {
    const ch = buffer.numberOfChannels, sr = buffer.sampleRate, n = buffer.length;
    const view = new DataView(new ArrayBuffer(44 + n * ch * 2));
    const str = (o, s) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF'); view.setUint32(4, 36 + n * ch * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, ch, true);
    view.setUint32(24, sr, true); view.setUint32(28, sr * ch * 2, true); view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, n * ch * 2, true);
    const chans = [...Array(ch)].map((_, c) => buffer.getChannelData(c));
    let o = 44;
    for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
      const v = Math.max(-1, Math.min(1, chans[c][i]));
      view.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true); o += 2;
    }
    return new Blob([view], { type: 'audio/wav' });
  }

  return { addSong, listSongs, deleteSong, encodeWAV };
})();
