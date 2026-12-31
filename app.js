const $ = id => document.getElementById(id);
const audio = $('audio'), text = $('text'), canvas = document.querySelector('canvas');
const examples = [text.value,
  'Buổi sáng ở Hà Nội bắt đầu bằng tiếng chim trên mái ngói. Mùi cà phê thơm lan từ một quán nhỏ bên đường.',
  'Chiều nay, trên những cánh đồng miền Tây, gió thổi qua từng hàng dừa. Một chiếc xuồng nhỏ chầm chậm trôi theo dòng nước.',
  'Ngày xửa ngày xưa, có một chú mèo rất thích ngắm trăng. Đêm nào chú cũng trèo lên mái nhà để đếm những vì sao.'
];
let currentExample = 0, worker, busy, lastText, pending, url, samples, peaks = [];

function encodeWav(buffer) {
  const bytes = new ArrayBuffer(44 + buffer.length * 2);
  const view = new DataView(bytes);
  const str = (i, s) => [...s].forEach((c, j) => view.setUint8(i + j, c.charCodeAt(0)));
  const u32 = (i, n) => view.setUint32(i, n, true);
  const u16 = (i, n) => view.setUint16(i, n, true);
  str(0, 'RIFF'); u32(4, bytes.byteLength - 8); str(8, 'WAVEfmt ');
  u32(16, 16); u16(20, 1); u16(22, 1); u32(24, 16000); u32(28, 32000);
  u16(32, 2); u16(34, 16); str(36, 'data'); u32(40, buffer.length * 2);
  buffer.forEach((v, i) => view.setInt16(44 + 2*i, Math.max(-1, Math.min(v, 1))*32767, true));
  return new Blob([bytes], { type: 'audio/wav' });
}

function measure() {
  const width = canvas.clientWidth;
  canvas.width = width * devicePixelRatio;
  canvas.height = canvas.clientHeight * devicePixelRatio;
  const bars = Math.max(1, Math.floor(width / 5));
  peaks = Array(bars).fill(0);
  if (samples) {
    for (let i = 0; i < samples.length; ++i) {
      const k = Math.floor(i * bars / samples.length);
      peaks[k] = Math.max(peaks[k], Math.abs(samples[i]));
    }
    const max = Math.max(...peaks);
    peaks = peaks.map(v => Math.sqrt(v / max));
  }
  draw();
}
function draw() {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const step = width / peaks.length;
  ctx.clearRect(0, 0, width, height);
  ctx.lineWidth = step * .59;
  ctx.lineCap = 'round';
  peaks.forEach((peak, i) => {
    const x = (i + .5) * step, half = Math.max(.2, peak * (height - step) / 2);
    ctx.strokeStyle = i < $('seek').value / 1000 * peaks.length ? '#fff' : '#b8a4ff';
    ctx.beginPath(); ctx.moveTo(x, height / 2 - half); ctx.lineTo(x, height / 2 + half); ctx.stroke();
  });
}
new ResizeObserver(measure).observe(canvas);
const clock = n => `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
function sync() {
  $('seek').value = 1000 * audio.currentTime / audio.duration || 0;
  $('time').textContent = clock(audio.currentTime);
  $('total').textContent = clock(audio.duration || 0);
  $('seek').setAttribute('aria-valuetext', `${$('time').textContent} / ${$('total').textContent}`);
  const paused = audio.paused;
  $('play').setAttribute('aria-label', paused ? 'Phát' : 'Tạm dừng');
  $('symbol').setAttribute('d', paused ? 'M7 4 20 12 7 20Z' : 'M6 5h4v14H6zM14 5h4v14h-4z');
  draw();
}
for (const event of ['loadedmetadata','play','pause','timeupdate','ended']) audio.addEventListener(event, sync);
$('seek').oninput = e => { if (audio.duration) audio.currentTime = e.target.value * audio.duration / 1000; sync(); };
$('speed').onchange = () => { audio.playbackRate = +$('speed').value; };
$('play').onclick = async () => {
  if (!audio.paused) return audio.pause();
  try { await audio.play(); } catch { $('error').textContent = 'Không thể phát âm thanh. Hãy thử tải WAV.'; }
};
function update() {
  $('count').textContent = `${text.value.length} / 500 ký tự`;
  $('generate').disabled = busy || !text.value.trim();
  $('previous').hidden = !url || lastText === text.value.trim();
  if (!busy) $('action').textContent = 'Tạo giọng nói';
}
text.oninput = () => { $('error').textContent = ''; update(); };
$('clear').onclick = () => { text.value = ''; text.oninput(); text.focus(); };
$('example').onclick = () => { text.value = examples[++currentExample % examples.length]; text.oninput(); };
function status(message, state) {
  $('status').textContent = message;
  $('status').className = state;
}
function fail(message) {
  $('error').textContent = message;
  busy = false;
  worker?.terminate(); worker = null;
  status('Cần thử lại', 'failed');
  if (!url) $('stats').textContent = '';
  update();
}
function receive({ data }) {
  if (data.error) return fail(data.error);
  if (data.ready) return status('Mô hình sẵn sàng', 'ready');
  if (data.progress) { $('action').textContent = `Đang tạo ${data.progress}…`; return; }
  samples = data.samples;
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(encodeWav(samples));
  audio.src = url;
  audio.defaultPlaybackRate = audio.playbackRate = +$('speed').value;
  $('download').href = url;
  $('play').disabled = $('seek').disabled = false;
  $('stats').textContent = `16 kHz · Tạo trong ${(data.elapsed/1000).toFixed(2).replace('.', ',')} giây`;
  busy = false;
  lastText = pending;
  measure(); sync(); update();
}
function generate() {
  if (busy || !text.value.trim()) return;
  audio.pause();
  busy = true;
  pending = text.value.trim();
  $('error').textContent = '';
  $('action').textContent = 'Đang chuẩn bị…';
  update();
  try {
    if (!worker) {
      status('Đang tải mô hình…', '');
      worker = new Worker('./worker.js');
      worker.onmessage = receive;
      worker.onerror = () => fail('Không tải được mô hình. Hãy mở trang qua máy chủ localhost và thử lại.');
    }
    worker.postMessage(pending);
  } catch (e) { fail(e.message); }
}
$('generate').onclick = generate;
text.onkeydown = e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') generate(); };
generate();
