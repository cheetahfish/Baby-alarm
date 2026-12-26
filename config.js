// Servers this test version leans on. They introduce the phones to each other;
// the introduction is encrypted with the pairing key, and so is the sound.
window.CONFIG = {
  // Free public servers, all used at once. Replace before launch.
  signals: [
    { type: 'peerjs', url: 'wss://0.peerjs.com/peerjs' },
    { type: 'mqtt', url: 'wss://broker.emqx.io:8084/mqtt' },
    { type: 'mqtt', url: 'wss://broker.hivemq.com:8884/mqtt' },
  ],
  topic: 'baby-monitor-test/', // start of the MQTT topic names
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    // No relay: PeerJS's free ones are gone. Networks that block direct paths need one of our own.
  ],
  warnAfterMs: 5000,   // no sign of life: show "reconnecting"
  alarmAfterMs: 10000, // no sign of life: sound the alarm
  snoozeMs: 120000,    // a silenced alarm comes back after this if nothing improved
  silentMicMs: 15000,  // a microphone delivering pure zeros for this long counts as broken
};
