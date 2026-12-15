// ブラウザ内OCR（Tesseract.js）。画像は外部に送らず、読み取り後はすぐに捨てる。

const base = new URL('../', import.meta.url);
const asset = (p) => new URL(p, base).href;

let workerPromise = null;
let onProgress = () => {};

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('読み取り機能を読み込めませんでした。電波のよい場所でもう一度お試しください。'));
    document.head.appendChild(s);
  });
}

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      await loadScript(asset('vendor/tesseract/tesseract.min.js'));
      const worker = await window.Tesseract.createWorker('jpn', 1, {
        workerPath: asset('vendor/tesseract/worker.min.js'),
        corePath: asset('vendor/tesseract-core/'),
        langPath: asset('vendor/lang/'),
        gzip: true,
        logger: (m) => onProgress(m),
      });
      // レシートは1列の縦長の文書なので「大きさの違う1列の文字」として読む
      await worker.setParameters({ tessedit_pageseg_mode: '4', preserve_interword_spaces: '1' });
      return worker;
    })().catch((e) => {
      workerPromise = null;
      throw e;
    });
  }
  return workerPromise;
}

// 写真を読みやすくする：長辺を 1800px 程度に縮小し、白黒にしてコントラストを上げる
async function prepare(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const maxSide = 1800;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * scale);
    const h = Math.round(img.naturalHeight * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h);
    const px = data.data;
    // 明るさのヒストグラムから下位2%・上位2%を求めて引き伸ばす
    const hist = new Uint32Array(256);
    for (let i = 0; i < px.length; i += 4) {
      const y = (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000;
      px[i] = y;
      hist[y | 0]++;
    }
    const total = w * h;
    let lo = 0, hi = 255, acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > total * 0.02) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > total * 0.02) { hi = v; break; } }
    const range = Math.max(1, hi - lo);
    for (let i = 0; i < px.length; i += 4) {
      const v = Math.max(0, Math.min(255, ((px[i] - lo) * 255) / range));
      px[i] = px[i + 1] = px[i + 2] = v;
    }
    ctx.putImageData(data, 0, 0);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function recognizeReceipt(file, progress) {
  onProgress = (m) => {
    if (m.status === 'recognizing text') progress(0.3 + m.progress * 0.7, '文字を読み取っています');
    else if (/load|initializ/.test(m.status || '')) progress(Math.min(0.3, (m.progress || 0) * 0.3), '読み取りの準備をしています（初回は少し時間がかかります）');
  };
  progress(0, '画像を整えています');
  const canvas = await prepare(file);
  const worker = await getWorker();
  progress(0.3, '文字を読み取っています');
  const { data } = await worker.recognize(canvas);
  // キャンバスの中身も消しておく
  canvas.width = canvas.height = 0;
  return data.text || '';
}
