import { HandLandmarker, FilesetResolver } from './assets/mediapipe/vision_bundle.mjs';

const $ = id => document.getElementById(id);
const video = $('video'), canvas = $('canvas'), ctx = canvas.getContext('2d');
const TIPS = [4, 8, 12, 16, 20];
// joints that are connected to draw the hand skeleton
const BONES = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],
  [9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
const NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];

// shorter string = higher note, like a real instrument
function noteFor(a, b) {
  const t = Math.min(1, Math.hypot(b.x - a.x, b.y - a.y) / Math.max(W, H));
  const midi = Math.round(88 - t * 36);
  return {
    name: NAMES[midi % 12] + (Math.floor(midi / 12) - 1),
    freq: 440 * 2 ** ((midi - 69) / 12),
    color: t < 0.25 ? '#8ff3ff' : '#c79bff'
  };
}

let landmarker, audio, output, W, H, lastTime = -1;
let strings = [], sparks = [];

// glitter
function burst(x, y, color, n) {
  for (let i = 0; i < n && sparks.length < 50; i++) {
    const a = Math.random() * 7, v = 1 + Math.random() * 3;
    sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, color: i % 3 ? color : '#fff' });
  }
}
function drawSparks() {
  ctx.globalCompositeOperation = 'lighter';
  for (const p of sparks) {
    p.x += p.vx; p.y += p.vy; p.vy += 0.05; p.life -= 0.03;
    const r = Math.max(0, p.life) * (3 + Math.random() * 4); // twinkle
    ctx.fillStyle = p.color;
    ctx.fillRect(p.x - r, p.y - 0.75, r * 2, 1.5);
    ctx.fillRect(p.x - 0.75, p.y - r, 1.5, r * 2);
  }
  ctx.globalCompositeOperation = 'source-over';
  sparks = sparks.filter(p => p.life > 0);
}

// distance from point p to the line a-b
function nearLine(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
}

// tap a string on the screen to remove it
canvas.addEventListener('pointerdown', e => {
  const p = { x: e.clientX, y: e.clientY };
  const i = strings.findIndex(s => nearLine(p, s.a, s.b) < 30);
  if (i >= 0) strings.splice(i, 1);
  burst(p.x, p.y, '#ffd38f', 24);
});
const hands = new Map(); // one entry per visible hand
const cache = new Map(); // note sounds

function resize() {
  const d = 1;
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
  const source = audio.createBufferSource(), gain = audio.createGain();
  source.buffer = noteBuffer(s.freq);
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
  if (dist(a, b) < 90) return;
  strings.push({ a: { ...a }, b: { ...b }, ...noteFor(a, b), hit: 0, power: 0, ready: performance.now() + 400 });
  noteBuffer(strings.at(-1).freq);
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
      const q = old.points[j], f = Math.min(1, 0.5 + dist(p, q) / 30);
      return { x: q.x + (p.x - q.x) * f, y: q.y + (p.y - q.y) * f };
    });
    const hand = { points, pinch: false, start: null, trail: old?.trail };
    // draw slightly ahead of the movement to hide camera delay
    hand.shown = points.map((p, j) => old
      ? { x: p.x + (p.x - old.points[j].x) * 0.5, y: p.y + (p.y - old.points[j].y) * 0.5 }
      : p);
    const ratio = dist(points[4], points[8]) / dist(points[0], points[9]);
    // pinch must be held for a few frames before drawing starts
    hand.count = ratio < 0.22 ? (old?.count || 0) + 1 : 0;
    hand.pinch = old?.pinch ? ratio < 0.4 : hand.count >= 5;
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
            burst(q.x, q.y, s.color, 6);
          }
        }
      }
    }
    hands.set(key, hand);
  });
  for (const key of hands.keys()) if (!seen.has(key)) hands.delete(key);
}

function glowDot(p, color, r) {
  ctx.fillStyle = color;
  for (const [k, alpha] of [[2.4, 0.2], [1.5, 0.45], [1, 1]]) {
    ctx.globalAlpha = alpha; ctx.beginPath(); ctx.arc(p.x, p.y, r * k, 0, 7); ctx.fill();
  }
  ctx.globalAlpha = 1; ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(p.x, p.y, r * 0.5, 0, 7); ctx.fill();
}

function label(text, x, y, size) {
  ctx.font = `italic ${size}px Georgia, serif`;
  ctx.fillStyle = '#fff';
  ctx.fillText(text, x, y);
}

function line(a, b, color, wave) {
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  const steps = Math.abs(wave) > 0.5 ? 20 : 1; // curve only while vibrating
  for (let i = 1; i <= steps; i++) {
    const t = i / steps, o = Math.sin(Math.PI * t) * wave;
    ctx.lineTo(a.x + dx * t - dy / len * o, a.y + dy * t + dx / len * o);
  }
  for (const [width, alpha, c] of [[10, 0.25, color], [4, 1, color], [1.5, 1, '#fff']]) {
    ctx.lineWidth = width; ctx.globalAlpha = alpha; ctx.strokeStyle = c; ctx.stroke();
  }
  ctx.globalAlpha = 1;
  glowDot(a, color, 5);
  glowDot(b, color, 5);
}

// full hand skeleton with short light strands behind the fingertips
function drawHands() {
  for (const h of hands.values()) {
    const p = h.shown;
    ctx.strokeStyle = h.pinch ? '#ffd38f' : '#ffb3e6';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const [i, j] of BONES) { ctx.moveTo(p[i].x, p[i].y); ctx.lineTo(p[j].x, p[j].y); }
    ctx.stroke();

    h.trail ||= TIPS.map(() => []);
    TIPS.forEach((tip, n) => {
      const trail = h.trail[n];
      trail.push(p[tip]);
      if (trail.length > 5) trail.shift();
      ctx.strokeStyle = '#fff';
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(trail[0].x, trail[0].y);
      for (const q of trail) ctx.lineTo(q.x, q.y);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(p[tip].x, p[tip].y, 5, 0, 7); ctx.fill();
    });
  }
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
    const left = s.a.x < s.b.x ? s.a : s.b;
    label(s.name, left.x + 10, left.y - 12, 14);
  }
  if (strings.length && Math.random() < 0.08) {
    const s = strings[Math.floor(Math.random() * strings.length)], t = Math.random();
    burst(s.a.x + (s.b.x - s.a.x) * t, s.a.y + (s.b.y - s.a.y) * t, s.color, 1);
  }
  drawSparks();
  const pinching = [...hands.values()].filter(h => h.pinch && !h.done);
  // the string being drawn, with its note name
  if (pinching.length) {
    const from = pinching.length === 2 ? pinching[0].at : pinching[0].start;
    const to = pinching.length === 2 ? pinching[1].at : pinching[0].at;
    if (dist(from, to) >= 90) {
      const note = noteFor(from, to);
      line(from, to, note.color, 0);
      label(note.name, (from.x + to.x) / 2 - 14, (from.y + to.y) / 2 - 18, 24);
    }
  }
  drawHands();
  if (strings.length) label(`#${strings.length} string`, 14, 36, 20);
  requestAnimationFrame(frame);
}

$('start').onclick = async () => {
  const button = $('start'), status = $('status');
  button.disabled = true;
  try {
    // audio must be started by a tap
    audio ||= new AudioContext({ latencyHint: 'interactive' });
    audio.resume();
    output = audio.createDynamicsCompressor();
    output.connect(audio.destination);

    status.textContent = 'Allow the camera when your browser asks.';
    video.srcObject = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 360 }, frameRate: { ideal: 30 } }
    });
    await video.play();

    status.textContent = 'Loading hand tracking…';
    const files = await FilesetResolver.forVisionTasks('./assets/mediapipe/wasm');
    landmarker = await HandLandmarker.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: './assets/mediapipe/hand_landmarker.task',
        delegate: 'GPU'
      },
      runningMode: 'VIDEO',
      numHands: 2,
      minHandPresenceConfidence: 0.4,
      minTrackingConfidence: 0.4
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
