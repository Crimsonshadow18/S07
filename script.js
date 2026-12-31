import { HandLandmarker, FilesetResolver } from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/+esm';

const $ = id => document.getElementById(id);
const video = $('video'), canvas = $('canvas'), ctx = canvas.getContext('2d');
const TIPS = [4, 8, 12, 16, 20];
const NOTES = [130.8, 146.8, 164.8, 196, 220, 261.6, 293.7, 329.6, 392, 440, 523.3, 587.3, 659.3, 784, 880];
const COLORS = ['#8ff3e8', '#d7b8ff', '#ffd38f', '#ff9fc4', '#a8c8ff'];

let landmarker, audio, output, W, H, lastTime = -1, made = 0;
let strings = [];
const hands = new Map(); // one entry per visible hand
const cache = new Map(); // note sounds

function resize() {
  const d = window.devicePixelRatio || 1;
  W = innerWidth; H = innerHeight;
  canvas.width = W * d; canvas.height = H * d;
  ctx.setTransform(d, 0, 0, d, 0, 0);
}
addEventListener('resize', resize);
resize();

// Plucked string sound (Karplus-Strong method)
function noteBuffer(freq) {
  if (cache.has(freq)) return cache.get(freq);
  const rate = audio.sampleRate, size = Math.round(rate / freq);
  const buffer = audio.createBuffer(1, rate * 2, rate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) {
    data[i] = i < size
      ? Math.random() * 2 - 1
      : 0.498 * (data[i - size] + data[i - size + 1]);
  }
  cache.set(freq, buffer);
  return buffer;
}

function pluck(s, strength) {
  const length = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);
  const t = Math.min(1, length / Math.max(W, H));
  const freq = NOTES[Math.round((1 - t) * (NOTES.length - 1))];
  const source = audio.createBufferSource(), gain = audio.createGain();
  source.buffer = noteBuffer(freq);
  gain.gain.value = 0.15 + 0.35 * strength;
  source.connect(gain).connect(output);
  source.start();
  s.hit = performance.now();
  s.power = 6 + 18 * strength;
}

// Convert a camera point to a screen point (mirrored, "cover" fit)
function toScreen(p) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const k = Math.max(W / vw, H / vh);
  return { x: (1 - p.x) * vw * k - (vw * k - W) / 2, y: p.y * vh * k - (vh * k - H) / 2 };
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Did the line p->q cross the line a->b?
function crossed(p, q, a, b) {
  const side = (u, v, w) => (v.x - u.x) * (w.y - u.y) - (v.y - u.y) * (w.x - u.x);
  return side(a, b, p) * side(a, b, q) < 0 && side(p, q, a) * side(p, q, b) < 0;
}

function addString(a, b) {
  if (dist(a, b) < 60) return;
  strings.push({ a: { ...a }, b: { ...b }, color: COLORS[made++ % COLORS.length], hit: 0, power: 0, ready: performance.now() + 400 });
  if (strings.length > 14) strings.shift();
}

function updateHands(result) {
  const seen = new Set();
  result.landmarks.forEach((marks, i) => {
    let key = result.handedness[i][0].categoryName;
    if (seen.has(key)) key += '2';
    seen.add(key);

    const raw = marks.map(toScreen);
    const old = hands.get(key);
    // smoothing: follow fast moves closely, steady the slow ones
    const points = raw.map((p, j) => {
      if (!old) return p;
      const q = old.points[j], f = Math.min(0.9, 0.35 + dist(p, q) / 60);
      return { x: q.x + (p.x - q.x) * f, y: q.y + (p.y - q.y) * f };
    });
    const hand = { points, pinch: false, start: null };
    const ratio = dist(points[4], points[8]) / dist(points[0], points[9]);
    hand.pinch = old?.pinch ? ratio < 0.45 : ratio < 0.25;
    const at = { x: (points[4].x + points[8].x) / 2, y: (points[4].y + points[8].y) / 2 };
    hand.at = at;

    if (hand.pinch) {
      hand.start = old?.pinch ? old.start : at;
      hand.done = old?.done;
    } else if (old?.pinch && !old.done) {
      // released: join two pinching hands, or finish a one-hand drag
      const other = [...hands.entries()].find(([k, h]) => k !== key && h.pinch && !h.done);
      if (other) { addString(old.at, other[1].at); other[1].done = true; }
      else addString(old.start, old.at);
    }

    if (old && !hand.pinch) {
      for (const t of TIPS) {
        const p = old.points[t], q = points[t];
        for (const s of strings) {
          if (performance.now() > s.ready && crossed(p, q, s.a, s.b)) {
            s.ready = performance.now() + 180;
            pluck(s, Math.min(1, dist(p, q) / 80));
          }
        }
      }
    }
    hands.set(key, hand);
  });
  for (const key of hands.keys()) if (!seen.has(key)) hands.delete(key);
}

function line(a, b, color, wave) {
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  for (let i = 1; i <= 30; i++) {
    const t = i / 30, o = Math.sin(Math.PI * t) * wave;
    ctx.lineTo(a.x + dx * t - dy / len * o, a.y + dy * t + dx / len * o);
  }
  // wide faint strokes make a glow that stays fast on phones
  for (const [width, alpha, c] of [[14, 0.15, color], [6, 0.4, color], [2, 1, '#fff']]) {
    ctx.lineWidth = width; ctx.globalAlpha = alpha; ctx.strokeStyle = c; ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = color;
  for (const p of [a, b]) { ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, 7); ctx.fill(); }
}

function frame(now) {
  if (video.readyState >= 2 && video.currentTime !== lastTime) {
    lastTime = video.currentTime;
    updateHands(landmarker.detectForVideo(video, now));
  }
  ctx.clearRect(0, 0, W, H);
  ctx.lineCap = 'round';
  for (const s of strings) {
    const age = (performance.now() - s.hit) / 1000;
    line(s.a, s.b, s.color, s.power * Math.exp(-3 * age) * Math.sin(age * 60));
  }
  const pinching = [...hands.values()].filter(h => h.pinch && !h.done);
  if (pinching.length === 2) line(pinching[0].at, pinching[1].at, '#fff', 0);
  else if (pinching.length === 1) line(pinching[0].start, pinching[0].at, '#fff', 0);

  ctx.fillStyle = '#fff';
  for (const h of hands.values()) {
    for (const t of TIPS) { ctx.beginPath(); ctx.arc(h.points[t].x, h.points[t].y, 4, 0, 7); ctx.fill(); }
  }
  requestAnimationFrame(frame);
}

$('start').onclick = async () => {
  const button = $('start'), status = $('status');
  button.disabled = true;
  try {
    // audio must be started by a tap
    audio ||= new AudioContext();
    audio.resume();
    output = audio.createDynamicsCompressor();
    output.connect(audio.destination);

    status.textContent = 'Allow the camera when your browser asks.';
    video.srcObject = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }
    });
    await video.play();

    status.textContent = 'Loading hand tracking…';
    const files = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm');
    landmarker = await HandLandmarker.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
        delegate: 'GPU'
      },
      runningMode: 'VIDEO',
      numHands: 2
    });
    $('intro').hidden = true;
    $('tools').hidden = false;
    requestAnimationFrame(frame);
  } catch (error) {
    console.error(error);
    status.textContent = 'Could not start. Open the page with an https link, allow the camera, check your internet, then try again.';
    button.disabled = false;
  }
};

$('undo').onclick = () => strings.pop();
$('clear').onclick = () => { strings = []; };
