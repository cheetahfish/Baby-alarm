# Baby monitor, sound-only test version

A plain web page, with no build step, that turns two phones into a baby monitor. It is a rough test. Don't rely on it to look after a baby.

It is hosted with GitHub Pages, from the root of this branch. Open it on the phone that stays with the baby, then scan the code it shows with the other device.

- `app.js`: baby phone, parent phone, pairing and alarm
- `config.js`: servers and alarm timings
- `qrcode.js`: qrcode-generator 2.0.4 (MIT)

Known limits: both screens must stay on, iPhone browsers don't share the battery level, and setting up a connection needs internet, even at home. The three servers that connect the phones are free public ones. There is no relay, so networks that block direct connections between phones don't work. Messages through them are encrypted with the pairing key. Raise `?v=` in `index.html` and `VERSION` in `app.js` after a script change, so phones don't keep an old copy.

## Alarm

- The baby phone never makes a sound.
- Setup is silent: the parent phone plays no live sound and no alarm until someone taps "I've left the room", or for 5 minutes at most.
- Lost connection: after 5 seconds the screen flashes and counts down, soft chimes start after 15, growing to full strength at 60. One tap silences it for 2 minutes.
- Stopping takes a 2-second hold and never sets off the alarm.

## Debug code

Both screens show a line such as `P4 S110 H1 O1 Nwi-/w-- connected`.

- `P4` or `B4`: parent or baby phone, and the page version. Both phones should show the same version.
- `S110`: which connection servers answered, in the order of `config.js`. 1 is yes.
- `H`: requests to connect, sent (parent) or received (baby).
- `O` (parent): offers received from the baby phone. `A` (baby): answers received from the parent phone.
- `N`: network paths found by this phone / by the other. `w` local network, `i` internet, `r` relay.
- Last word: the state of the direct connection.
