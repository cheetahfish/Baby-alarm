'use strict';
const VERSION = 5; // keep the same as ?v= in index.html
const $ = id => document.getElementById(id);
const C = window.CONFIG;
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = u => btoa(String.fromCharCode(...new Uint8Array(u))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const rand = n => b64(crypto.getRandomValues(new Uint8Array(n)));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: pairing lasts until the page closes */ } },
};
const show = id => { for (const m of document.querySelectorAll('main')) m.hidden = m.id !== id; };
const note = (el, text) => { if (el.textContent !== text) el.textContent = text; el.hidden = !text; };

// ---------- pairing key: names the room and encrypts everything the server sees ----------
async function openKey(secret) {
  const raw = unb64(secret);
  if (raw.length !== 32) throw new Error('bad key');
  const hash = async label => b64(await crypto.subtle.digest('SHA-256', enc.encode(label + secret))).replace(/[-_]/g, 'x');
  return {
    room: 'bm' + (await hash('room')).slice(0, 30),
    token: (await hash('token')).slice(0, 20),
    aes: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
  };
}
async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv: b64(iv), d: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key.aes, enc.encode(JSON.stringify(obj)))) };
}
async function unseal(key, p) {
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(p.iv) }, key.aes, unb64(p.d))));
}

// ---------- signalling: how the phones find each other ----------
// Every message goes through all the public servers at once, so one slow or broken server doesn't matter.
class Signal {
  constructor(key, id, token, onMessage, onOpen) {
    this.key = key; this.seen = new Set(); this.started = Date.now(); this.taken = false;
    let inbox = Promise.resolve();
    // One at a time, so an address never overtakes the offer it belongs to.
    const receive = (from, sealed) => {
      inbox = inbox.then(async () => {
        const m = await unseal(key, sealed);
        if (this.closed || this.seen.has(m.n)) return; // the same message also arrived through another server
        this.seen.add(m.n);
        if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
        await onMessage(from, m);
      }).catch(err => console.warn('ignored message', err.name));
    };
    this.links = C.signals.map(s => new (s.type === 'mqtt' ? MqttLink : PeerJsLink)(s.url, id, token, receive, onOpen, () => { this.taken = true; }));
    this.online = () => this.links.forEach(l => l.retryNow());
    addEventListener('online', this.online);
  }
  get up() { return this.links.filter(l => l.ready).length; }
  get code() { return this.links.map(l => +l.ready).join(''); }
  get count() { return `${this.up} of ${this.links.length} connected`; }
  problem() { // empty for the first seconds, while the servers are still answering
    if (this.up || Date.now() - this.started < C.warnAfterMs) return '';
    return navigator.onLine ? "Can't reach the services that connect the phones. Trying again…" : 'No internet connection on this phone.';
  }
  async send(dst, obj) {
    const sealed = await seal(this.key, { ...obj, n: rand(9) });
    this.links.forEach(l => l.ready && l.send(dst, sealed));
  }
  close() { this.closed = true; removeEventListener('online', this.online); this.links.forEach(l => l.close()); }
}

// A WebSocket that reconnects by itself. Subclasses speak the server's language.
class Link {
  constructor(url, id, token, receive, onOpen, onTaken) {
    Object.assign(this, { url, id, token, receive, onOpen, onTaken, tries: 0, ready: false, closed: false });
    this.open();
    this.beat = setInterval(() => { if (this.ws.readyState === 1) this.ping(); }, 5000);
  }
  open() {
    if (this.closed) return;
    const ws = this.ws = this.connect();
    this.slow = setTimeout(() => { if (ws.readyState === 0) ws.close(); }, 15000);
    ws.onclose = () => {
      if (this.closed || ws !== this.ws) return;
      this.ready = false; clearTimeout(this.slow);
      this.timer = setTimeout(() => this.open(), Math.min(10000, 1000 * 2 ** this.tries++));
    };
  }
  opened() { this.ready = true; this.tries = 0; this.onOpen(); }
  retryNow() { if (this.ws.readyState > 1) { clearTimeout(this.timer); this.open(); } }
  close() { this.closed = true; this.ready = false; clearInterval(this.beat); clearTimeout(this.timer); clearTimeout(this.slow); this.ws.close(); }
}

class PeerJsLink extends Link {
  connect() {
    const ws = new WebSocket(`${this.url}?key=peerjs&id=${this.id}&token=${this.token}&version=1.5.5`);
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'OPEN') this.opened();
      if (m.type === 'ID-TAKEN') this.onTaken();
      if (m.type === 'CANDIDATE') { try { this.receive(m.src, JSON.parse(m.payload.candidate.candidate)); } catch { /* not ours */ } }
    };
    return ws;
  }
  ping() { this.ws.send('{"type":"HEARTBEAT"}'); }
  // The server hangs up on messages that aren't laid out like PeerJS's own, so the sealed text travels in a candidate's text field.
  send(dst, sealed) {
    const candidate = { candidate: JSON.stringify(sealed), sdpMid: '0', sdpMLineIndex: 0 };
    this.ws.send(JSON.stringify({ type: 'CANDIDATE', dst, payload: { candidate, type: 'data', connectionId: 'dc_bm' } }));
  }
}

// The few parts of MQTT 3.1.1 this needs. Each phone listens on a topic named after its id.
class MqttLink extends Link {
  connect() {
    const ws = new WebSocket(this.url, 'mqtt');
    ws.binaryType = 'arraybuffer';
    let buf = new Uint8Array(0);
    ws.onopen = () => this.packet(0x10, [...mqttText('MQTT'), 4, 2, 0, 30, ...mqttText('bm' + rand(15).replace(/[-_]/g, 'x'))]);
    ws.onmessage = e => {
      const more = new Uint8Array(e.data), all = new Uint8Array(buf.length + more.length);
      all.set(buf); all.set(more, buf.length); buf = all;
      for (;;) { // a frame can hold several packets, or part of one
        let len = 0, shift = 0, i = 1, byte = 128;
        while (byte & 128 && i < buf.length) { byte = buf[i++]; len += (byte & 127) * 2 ** shift; shift += 7; }
        if (byte & 128 || buf.length < i + len) return;
        const type = buf[0] >> 4, body = buf.subarray(i, i + len);
        buf = buf.slice(i + len);
        if (type === 2) { if (body[1]) ws.close(); else this.packet(0x82, [0, 1, ...mqttText(C.topic + this.id), 0]); }
        if (type === 9) { if (body[2] === 128) ws.close(); else this.opened(); }
        if (type === 3) {
          try { const m = JSON.parse(dec.decode(body.subarray(2 + body[0] * 256 + body[1]))); this.receive(m.src, m.payload); } catch { /* not ours */ }
        }
      }
    };
    return ws;
  }
  packet(head, body) {
    const len = []; let n = body.length;
    do { len.push(n % 128 + (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n);
    this.ws.send(new Uint8Array([head, ...len, ...body]));
  }
  ping() { this.packet(0xc0, []); }
  send(dst, payload) { this.packet(0x30, [...mqttText(C.topic + dst), ...enc.encode(JSON.stringify({ src: this.id, payload }))]); }
}
const mqttText = s => { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; };

// ---------- things both phones do ----------
// One line that says how far the connection got, readable from a photo. Explained in README.md.
const debugCode = (role, sig, a, b, mine, theirs, pc) => {
  const kinds = set => [['host', 'w'], ['srflx', 'i'], ['relay', 'r']].map(([t, c]) => set.has(t) ? c : '-').join('');
  return `${role}${VERSION} S${sig.code} ${a} ${b} N${kinds(mine)}/${kinds(theirs)} ${pc ? pc.iceConnectionState : 'idle'}`;
};
const iceType = c => new RTCIceCandidate(c).type;
let battery = null;
const readBattery = navigator.getBattery
  ? navigator.getBattery().then(b => { battery = b; }).catch(() => {}) : Promise.resolve();
const myBattery = () => battery ? { pct: Math.round(battery.level * 100), charging: battery.charging } : null;
const battText = b => b ? `${b.pct}%${b.charging ? ', charging' : ''}` : 'Not shared by this browser';

let lock = null, wantLock = false;
async function keepAwake() {
  if (!wantLock || document.visibilityState !== 'visible' || (lock && !lock.released)) return;
  try { lock = await navigator.wakeLock.request('screen'); } catch { lock = null; }
}
setInterval(keepAwake, 5000);
document.addEventListener('visibilitychange', keepAwake);
const awakeProblem = () => !lock || lock.released
  ? "This phone won't stay awake by itself. Turn off low power mode, or set auto-lock to never." : '';

// For buttons that would be bad to hit by accident: nothing happens until they are held for two seconds.
function holdButton(button, action) {
  let timer;
  const down = () => { clearTimeout(timer); button.classList.add('held'); timer = setTimeout(() => { up(); action(); }, C.holdMs); };
  const up = () => { clearTimeout(timer); button.classList.remove('held'); };
  button.addEventListener('pointerdown', down);
  for (const e of ['pointerup', 'pointercancel', 'pointerleave', 'blur', 'keyup']) button.addEventListener(e, up);
  button.addEventListener('keydown', e => { if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) down(); });
  button.addEventListener('contextmenu', e => e.preventDefault());
}

// ---------- baby phone ----------
async function startBaby() {
  let secret = store.get('babyKey');
  if (!secret) { secret = rand(32); store.set('babyKey', secret); }
  // Asked for first, while the tap still counts. Noise suppression is off because it can treat crying as noise.
  const wanted = { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } };
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume();
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia(wanted); } catch (e) {
    ctx.close();
    note($('homeMsg'), e.name === 'NotAllowedError'
      ? 'The microphone is blocked. Allow it for this page in your browser settings, then try again.'
      : "Couldn't start the microphone: " + e.name);
    return;
  }
  note($('homeMsg'), '');
  const key = await openKey(secret);
  show('baby'); wantLock = true; keepAwake(); await readBattery;

  // The version makes the other phone load this same page rather than an older saved copy.
  const link = location.href.split(/[?#]/)[0] + '?v=' + VERSION + '#' + secret;
  const qr = qrcode(0, 'M'); qr.addData(link); qr.make();
  $('qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  $('share').onclick = async () => {
    try {
      if (navigator.share) await navigator.share({ url: link });
      else { await navigator.clipboard.writeText(link); $('share').textContent = 'Link copied'; }
    } catch { /* closed the share sheet */ }
  };

  const an = ctx.createAnalyser(); an.fftSize = 2048;
  const buf = new Float32Array(an.fftSize);
  let source, track, level = 0, lastSound = Date.now(), restarting = false, pairOpen = !store.get('hasPaired');
  const useStream = s => {
    source?.disconnect(); stream = s; track = s.getAudioTracks()[0];
    source = ctx.createMediaStreamSource(s); source.connect(an);
    lastSound = Date.now();
  };
  useStream(stream);

  const parents = new Map(); // parent id -> { pc, dc, sid }
  const live = () => [...parents.values()].filter(p => p.dc.readyState === 'open' && p.pc.connectionState === 'connected');

  async function restartMic() {
    if (restarting) return;
    restarting = true;
    try {
      const s = await navigator.mediaDevices.getUserMedia(wanted);
      stream.getTracks().forEach(t => t.stop());
      useStream(s);
      for (const p of parents.values()) p.pc.getSenders().forEach(x => x.replaceTrack(track));
    } catch { /* still taken by a call or another app; the next check tries again */ }
    restarting = false;
  }

  let hellos = 0, answers = 0, recent = null; // for the debug code
  const drop = id => { const p = parents.get(id); if (p) { p.pc.close(); parents.delete(id); } };
  const sig = new Signal(key, key.room, key.token, async (from, m) => {
    if (m.t === 'hello') {
      hellos++;
      if (parents.get(from)?.sid === m.sid) return;
      drop(from);
      const pc = new RTCPeerConnection({ iceServers: C.iceServers });
      const p = { pc, dc: pc.createDataChannel('status'), sid: m.sid, mine: new Set(), theirs: new Set() };
      parents.set(from, p); recent = p;
      pc.addTrack(track, stream);
      pc.onicecandidate = e => {
        if (!e.candidate?.candidate) return;
        p.mine.add(e.candidate.type); sig.send(from, { t: 'ice', sid: m.sid, c: e.candidate });
      };
      pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' && parents.get(from) === p) drop(from); };
      p.dc.onopen = () => { store.set('hasPaired', '1'); pairOpen = false; parentStopped = false; tick(); };
      p.dc.onmessage = e => { parentStopped = e.data === 'stopped'; };
      p.dc.onclose = () => { if (parents.get(from) === p) drop(from); };
      await pc.setLocalDescription(await pc.createOffer());
      sig.send(from, { t: 'offer', sid: m.sid, sdp: pc.localDescription });
      return;
    }
    const p = parents.get(from);
    if (!p || p.sid !== m.sid) return;
    if (m.t === 'answer') { answers++; await p.pc.setRemoteDescription(m.sdp); }
    if (m.t === 'ice') { p.theirs.add(iceType(m.c)); await p.pc.addIceCandidate(m.c); }
  }, () => {});

  const micState = () => {
    if (track.readyState !== 'live' || track.muted) return 'blocked';
    if (ctx.state !== 'running') return 'paused';
    return Date.now() - lastSound > C.silentMicMs ? 'silent' : 'ok';
  };
  let stopping = false, parentStopped = false;
  const send = extra => {
    if (stopping) return; // a later message would hide that this phone was stopped
    stopping = !!extra?.stopped;
    const msg = JSON.stringify({ batt: myBattery(), mic: micState(), level, hidden: document.hidden, ...extra });
    for (const p of parents.values()) if (p.dc.readyState === 'open') p.dc.send(msg);
  };
  function tick() {
    an.getFloatTimeDomainData(buf);
    let sum = 0; for (const x of buf) sum += x * x;
    const rms = Math.sqrt(sum / buf.length);
    if (rms > 0 && ctx.state === 'running') lastSound = Date.now();
    level = rms > 0 ? Math.max(0, Math.min(100, Math.round((20 * Math.log10(rms) + 70) * 1.6))) : 0;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    const mic = micState(), n = live().length;
    if (mic === 'blocked' || mic === 'silent') restartMic();
    send();
    $('bMeter').style.width = level + '%';
    $('bCount').textContent = n;
    $('bBatt').textContent = battText(myBattery());
    $('pair').hidden = !pairOpen; $('showPair').hidden = pairOpen;
    $('bTitle').textContent = n ? 'Listening to the baby' : pairOpen ? 'Pair the parent phone' : parentStopped ? 'The parent phone was stopped on purpose' : 'Waiting for the parent phone';
    $('bText').textContent = n ? 'Put this phone near the baby, plugged in, with the screen on. It makes no sound itself.' : 'Nobody can hear the baby yet.';
    note($('bNote'), mic !== 'ok' ? 'The microphone has stopped. Stop, then start again if this stays.'
      : sig.taken ? 'This baby phone is already running in another tab.'
      : !n && sig.problem() || awakeProblem());
    $('bServers').textContent = sig.count;
    $('bCode').textContent = debugCode('B', sig, 'H' + hellos, 'A' + answers, recent?.mine ?? new Set(), recent?.theirs ?? new Set(), recent?.pc);
  }
  setInterval(tick, 500); tick();
  document.addEventListener('visibilitychange', () => send());
  addEventListener('pagehide', () => send({ stopped: true }));
  addEventListener('pageshow', () => { stopping = false; });
  $('showPair').onclick = () => { pairOpen = true; tick(); };
  const stop = () => { send({ stopped: 'button' }); setTimeout(() => { location.hash = ''; location.reload(); }, 200); };
  holdButton($('bStop'), stop);
  $('reset').onclick = e => {
    if (e.target.dataset.sure) { store.set('babyKey', ''); store.set('hasPaired', ''); return stop(); }
    e.target.dataset.sure = 1; e.target.textContent = 'Tap again to forget them';
    setTimeout(() => { delete e.target.dataset.sure; e.target.textContent = 'Forget all paired phones'; }, 4000);
  };
}

// ---------- parent phone ----------
// WAV made in the page. Played through <audio>, which iPhones don't mute with the silent switch as they do Web Audio.
function wav(seconds, fn) {
  const rate = 16000, n = Math.round(rate * seconds), v = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, 32000 * fn(i / rate), true);
  return URL.createObjectURL(new Blob([v], { type: 'audio/wav' }));
}
async function startParent(secret) {
  const quiet = wav(1, () => 0);
  // iPhones ignore volume set by a page, so the growing loudness is part of the recording.
  const chime = t => (Math.sin(2 * Math.PI * 660 * t) + 0.6 * Math.sin(2 * Math.PI * 1320 * t) + 0.4 * Math.sin(2 * Math.PI * 1980 * t)) / 2 * Math.exp(-4 * t) * Math.min(1, t * 80);
  const rising = ms => wav(ms / 1000, t => { // rare soft chimes that come closer together and grow to full strength
    const p = t * 1000 / ms, beat = p < 0.5 ? 3 : p < 0.8 ? 1.5 : 0.75;
    return chime(t % beat) * 0.05 * 18 ** p;
  });
  const sounds = { quiet, rising: rising(C.risingMs), testRising: rising(C.testRisingMs), loud: wav(1, t => chime(t % 0.5)) };
  const sound = $('sound'), siren = $('siren');
  // Both players must start inside the tap; after that the page may switch what they play.
  // The siren loops silence until needed, so it is already allowed to play when it matters.
  sound.src = quiet; siren.src = quiet;
  sound.play().catch(() => {}); siren.play().catch(() => {});
  let key;
  try { key = await openKey(secret); } catch { note($('homeMsg'), "That pairing link isn't complete. Scan the code again."); return; }
  store.set('parentKey', secret);
  show('parent'); wantLock = true; keepAwake(); await readBattery;

  const me = 'bp' + rand(15).replace(/[-_]/g, 'x');
  let channel = null, pc = null, sid = '', sidAt = 0, triedAt = 0, last = Date.now(), info = null, everHeard = false;
  let hellos = 0, offers = 0, mine = new Set(), theirs = new Set(), snooze = 0, quietUntil = 0, testing = 0, playing = 'quiet', badSince = 0, alarmSince = 0, blocked = false, path = 'Waiting', bytes = 0, oldBytes = 0, soundAt = Date.now();

  function hello() { // ask the baby phone for a fresh connection
    pc?.close(); pc = null; oldBytes += bytes; bytes = 0;
    sid = rand(6); sidAt = Date.now(); triedAt = 0; hellos++;
    sig.send(key.room, { t: 'hello', sid });
  }
  const sig = new Signal(key, me, rand(12), async (from, m) => {
    if (from !== key.room || m.sid !== sid) return;
    if (m.t === 'offer') {
      const forSid = m.sid;
      offers++; triedAt = Date.now(); mine.clear(); theirs.clear();
      pc?.close();
      const p = pc = new RTCPeerConnection({ iceServers: C.iceServers });
      p.onicecandidate = e => {
        if (!e.candidate?.candidate) return;
        mine.add(e.candidate.type); sig.send(from, { t: 'ice', sid: forSid, c: e.candidate });
      };
      p.ontrack = e => { sound.srcObject = e.streams[0]; muteIfQuiet(); playSound(); };
      p.ondatachannel = e => {
        channel = e.channel;
        e.channel.onmessage = x => { if (p === pc) {
          // Started again after a stop on purpose: someone is standing by it, so set up quietly again.
          if (info?.stopped === 'button') quietUntil = Date.now() + C.quietMs;
          info = JSON.parse(x.data); last = Date.now(); if (!everHeard) { soundAt = last; quietUntil = last + C.quietMs; } everHeard = true; draw(); } };
      };
      await p.setRemoteDescription(m.sdp);
      await p.setLocalDescription(await p.createAnswer());
      sig.send(from, { t: 'answer', sid: forSid, sdp: p.localDescription });
    }
    if (m.t === 'ice' && pc) { theirs.add(iceType(m.c)); await pc.addIceCandidate(m.c); }
  }, () => { // one more server is ready; the baby phone may only be reachable through this one
    if (everHeard && Date.now() - last < 2000) return;
    if (sid && Date.now() - sidAt < 8000) sig.send(key.room, { t: 'hello', sid });
    else hello();
  });

  const playSound = () => sound.play().then(() => { blocked = false; }, e => { if (e.name !== 'AbortError') blocked = true; }).then(draw);
  function play(name) {
    const changed = name !== playing;
    if (changed) { playing = name; siren.src = sounds[name]; }
    if (changed || siren.paused) siren.play().catch(e => { if (e.name !== 'AbortError') blocked = true; });
    if (name === 'loud') navigator.vibrate?.([400, 200, 400]);
  }
  // While both phones are in one room: no live sound (it would howl) and no alarm. Ends by itself.
  const isQuiet = () => Date.now() < quietUntil;
  function muteIfQuiet() { sound.srcObject?.getAudioTracks?.().forEach(t => { t.enabled = !isQuiet(); }); }

  // What is wrong right now, worst first. Returns [title, text] or null.
  function problem() {
    const gone = Date.now() - last;
    if (info?.stopped === 'button') return ['Stopped on purpose', 'Someone held Stop on the baby phone. You are not hearing the baby.'];
    if (info?.stopped) return ['The baby phone closed this page', 'You are not hearing the baby.'];
    if (everHeard && gone > C.warnAfterMs) return ['Connection lost', `Nothing from the baby phone since ${new Date(last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Trying to reconnect.`];
    if (!everHeard && gone > C.giveUpMs) return offers ? ['Found the baby phone, but the network blocks the sound', 'Put both phones on the same home Wi-Fi. Guest and café networks often block phones from talking to each other.']
      : ["Can't reach the baby phone", 'Check that it is open on the baby screen and online.'];
    if (!everHeard) return null;
    if (info.hidden) return ['Baby phone left this page', 'Its screen is off or another app is open, so the sound may stop.'];
    if (info.mic !== 'ok') return ["The baby phone's microphone stopped", 'A phone call or another app may have taken it.'];
    if (Date.now() - soundAt > C.warnAfterMs) return ['No sound is arriving', 'The phones are connected, but the sound has stopped.'];
    if (blocked) return ['Sound is off on this phone', 'Tap the button below to hear the baby.'];
    return null;
  }
  function draw() {
    const bad = problem(), gone = Date.now() - last;
    if (!bad) snooze = 0;
    // Until the first contact this is just "still connecting", so no siren.
    const quiet = isQuiet(), left = Math.ceil((quietUntil - Date.now()) / 1000);
    const onPurpose = info?.stopped === 'button';
    if (!bad || quiet) badSince = 0; else if (!badSince) badSince = Date.now();
    const warn = bad && everHeard && !onPurpose && !quiet, snoozed = Date.now() < snooze;
    const wait = Math.ceil((badSince + C.chimeAfterMs - Date.now()) / 1000); // seconds until the first chime
    const alarm = warn && !snoozed && wait <= 0;
    const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    if (!alarm) alarmSince = 0; else if (!alarmSince) alarmSince = Date.now();
    muteIfQuiet();
    play(testing ? (Date.now() - testing < C.testRisingMs ? 'testRising' : 'loud')
      : !alarm ? 'quiet'
      : Date.now() - alarmSince < C.risingMs ? 'rising' : 'loud');
    document.body.classList.toggle('alarm', !!(testing || warn));
    document.body.classList.toggle('flash', !!(testing || warn && !snoozed));
    $('count').hidden = !warn || !!testing || alarm;
    $('count').textContent = !warn || alarm ? '' : snoozed ? `Alarm silenced for ${clock(Math.ceil((snooze - Date.now()) / 1000))}` : `First soft sound in ${wait}`;
    $('hush').hidden = !testing && !(warn && !snoozed);
    $('quiet').classList.toggle('main', quiet);
    $('hush').textContent = testing ? 'Stop the test' : 'Silence alarm for 2 minutes';
    $('quiet').hidden = !everHeard || !!testing || onPurpose;
    $('testAlarm').hidden = !everHeard || quiet; // nothing here can make a noise during setup
    $('quiet').textContent = quiet ? "I've left the room" : 'Going in to the baby? Go quiet';
    $('unblock').hidden = !blocked;
    const [title, text] = testing ? ['This is the alarm', 'It starts softly and grows louder when you can no longer hear the baby.'] : bad
      || (!everHeard ? ['Connecting…', 'Looking for the baby phone.']
        : quiet ? ['Setting up', 'The phones are connected. The bar below moves when the baby phone hears something.']
        : ['Listening', 'You can hear the baby. This microphone is off.']);
    if ($('pTitle').textContent !== title) $('pTitle').textContent = title;
    $('pText').textContent = text + (quiet && !testing && !onPurpose ? ` Sound and alarm turn on by themselves in ${clock(left)}.` : '');
    $('pMeter').style.width = (bad || !info ? 0 : info.level) + '%';
    $('pBaby').textContent = info ? battText(info.batt) : 'Waiting';
    $('pBatt').textContent = battText(myBattery());
    $('pPath').textContent = gone > C.warnAfterMs ? 'None' : path;
    $('pCode').textContent = debugCode('P', sig, 'H' + hellos, 'O' + offers, mine, theirs, pc);
    $('pData').textContent = ((oldBytes + bytes) / 1e6).toFixed(1) + ' MB';
    const low = b => b && !b.charging && b.pct <= 15;
    note($('pNote'), low(info?.batt) ? 'The baby phone is running low. Plug it in.' : low(myBattery()) ? 'This phone is running low. Plug it in.'
      : gone > C.warnAfterMs && sig.problem() || awakeProblem());
    $('pServers').textContent = sig.count;
  }
  async function stats() {
    const p = pc; if (!p || p.connectionState !== 'connected') return;
    const all = await p.getStats(); let pair;
    if (p !== pc) return;
    all.forEach(s => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') { if (s.bytesReceived > bytes) soundAt = Date.now(); bytes = s.bytesReceived; }
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = all.get(s.selectedCandidatePairId);
    });
    if (!pair) all.forEach(s => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
    const a = pair && all.get(pair.localCandidateId)?.candidateType, b = pair && all.get(pair.remoteCandidateId)?.candidateType;
    if (a) path = [a, b].includes('relay') ? 'Through relay' : [a, b].includes('srflx') ? 'Direct, over internet' : 'Direct, same network';
  }
  setInterval(() => {
    stats().catch(() => {});
    // Ask again when nothing has arrived for a while, giving each attempt time to finish.
    if (Date.now() - last > 4000 && Date.now() - sidAt > 8000 && Date.now() - triedAt > 15000) hello();
    draw();
  }, 1000);
  draw();
  $('hush').onclick = () => { if (testing) testing = 0; else snooze = Date.now() + C.snoozeMs; draw(); };
  $('unblock').onclick = () => { siren.play().catch(() => {}); playSound(); };
  $('quiet').onclick = () => { quietUntil = isQuiet() ? 0 : Date.now() + C.quietMs; testing = 0; draw(); };
  holdButton($('testAlarm'), () => {
    const mine = testing = Date.now(); draw();
    setTimeout(() => { if (testing === mine) { testing = 0; draw(); } }, C.testRisingMs + 3000);
  });
  holdButton($('pStop'), () => {
    if (channel?.readyState === 'open') channel.send('stopped');
    setTimeout(() => { pc?.close(); sig.close(); location.reload(); }, 200);
  });
}

// ---------- first screen ----------
const linkKey = () => /^#[\w-]{43}$/.test(location.hash) ? location.hash.slice(1) : null;
$('beBaby').onclick = () => startBaby();
$('beParent').onclick = () => {
  const k = linkKey() || store.get('parentKey');
  if (k) startParent(k);
  else note($('homeMsg'), "First tap Baby phone on the other phone. Then scan the code it shows with this phone's camera.");
};
if (linkKey()) { // arrived by scanning the code
  document.querySelector('#home h1').textContent = 'Ready to listen';
  $('beBaby').hidden = true;
  $('beParent').classList.add('main');
  $('beParent').firstChild.textContent = 'Start listening';
}
$('version').textContent = 'Version ' + VERSION;
// Browsers may keep an old copy for ten minutes, which breaks pairing with a phone that has the new one.
fetch(location.pathname + '?t=' + Date.now(), { cache: 'no-store' }).then(r => r.text()).then(t => {
  const newest = +t.match(/app\.js\?v=(\d+)/)?.[1];
  if (newest > VERSION && !$('home').hidden && !location.search.includes('v=' + newest)) location.replace(location.pathname + '?v=' + newest + location.hash);
}).catch(() => {});
addEventListener('hashchange', () => { if (!$('home').hidden) location.reload(); });
if (!window.RTCPeerConnection || !navigator.mediaDevices) note($('homeMsg'), 'This browser cannot do it. Open the page in Safari on iPhone or Chrome on Android.');
