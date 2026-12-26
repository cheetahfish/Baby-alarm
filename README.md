# Baby monitor, sound-only test version

A plain web page, with no build step, that turns two phones into a baby monitor. It is a rough test. Don't rely on it to look after a baby.

It is hosted with GitHub Pages, from the root of this branch. Open it on the phone that stays with the baby, then scan the code it shows with the other device.

- `app.js`: baby phone, parent phone, pairing and alarm
- `config.js`: servers and alarm timings
- `qrcode.js`: qrcode-generator 2.0.4 (MIT)

Known limits: both screens must stay on, iPhone browsers don't share the battery level, and setting up a connection needs internet, even at home. The three servers that connect the phones, and the relay, are free public ones. Messages through them are encrypted with the pairing key. Raise `?v=` in `index.html` after a script change, so phones don't keep an old copy.
