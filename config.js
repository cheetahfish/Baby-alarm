// Servers this test version leans on. They introduce the phones to each other;
// the introduction is encrypted with the pairing key, and so is the sound.
window.CONFIG = {
  signal: 'wss://0.peerjs.com/peerjs', // free public PeerJS server, replace before launch
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    // Free public relay, used only when the phones cannot reach each other directly.
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ],
  warnAfterMs: 5000,   // no sign of life: show "reconnecting"
  alarmAfterMs: 10000, // no sign of life: sound the alarm
  snoozeMs: 120000,    // a silenced alarm comes back after this if nothing improved
  silentMicMs: 15000,  // a microphone delivering pure zeros for this long counts as broken
};
