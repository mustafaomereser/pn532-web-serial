# pn532.js

Read and write NFC tags from any Chrome/Edge browser using a PN532 module over USB — no NFC
hardware required on the device itself. Built for tablets, desktops and kiosks that have no
built-in NFC radio.

Zero dependencies, single file, never touches the DOM. Event-driven.

- `pn532.js` — the library
- `index.html` — demo station built on top of it (connect, read, write, lock, raw NfcA console)

## Requirements

- **Chrome or Edge.** Firefox and Safari do not implement the Web Serial API.
- The page must be served over **`https://` or `http://localhost`**. Opening it as `file://`
  will not work — Web Serial requires a secure context.
- PN532 module in **HSU (UART) mode**: both DIP switches OFF, 115200 baud, TXD↔RXD crossed, VCC 5V.
- No other program may hold the serial port (Arduino IDE Serial Monitor, PuTTY, etc.).

## Hardware

Built and tested with:

- **PN532 NFC module** — 13.56 MHz RFID reader/writer, sold as a kit with a card and a key fob
- **CH340G USB to TTL UART converter**

![CH340G to PN532 wiring diagram](docs/wiring.svg)

| CH340G | PN532 |
| --- | --- |
| 5V | VCC |
| GND | GND |
| TXD | SCL / RXD |
| RXD | SDA / TXD |

Set both DIP switches on the PN532 to OFF (HSU mode): push them toward the numbers (`1` `2`), away from
the `ON` / `KE` marking.

### 3D printed cases

Screwless snap-fit cases. Pick one, or combine `dongle` with a reader to keep the two modules apart.

| | | |
| --- | --- | --- |
| ![compact](case/compact/preview.png) | ![plugs](case/plugs/preview.png) | ![flat](case/flat/preview.png) |
| ![dongle](case/dongle/preview.png) | ![reader](case/reader/preview.png) | ![wall](case/wall/preview.png) |
| ![stand](case/stand/preview.png) | | |

| Case | Holds | Size (mm) | Wiring | Files |
| --- | --- | --- | --- | --- |
| `compact` | both, stacked | 54 × 46 × 17 | soldered | [base](case/compact/compact-base.stl) · [lid](case/compact/compact-lid.stl) |
| `plugs` | both, stacked | 68 × 46 × 28 | jumper wires, no soldering | [base](case/plugs/plugs-base.stl) · [lid](case/plugs/plugs-lid.stl) |
| `flat` | both, side by side | 54 × 68 × 11 | soldered, PN532 pins trimmed | [base](case/flat/flat-base.stl) · [lid](case/flat/flat-lid.stl) |
| `dongle` | CH340G only | 54 × 25 × 11 | soldered, cable exit | [base](case/dongle/dongle-base.stl) · [lid](case/dongle/dongle-lid.stl) |
| `reader` | PN532 only | 48 × 46 × 11 | soldered, PN532 pins trimmed, cable exit | [base](case/reader/reader-base.stl) · [lid](case/reader/reader-lid.stl) |
| `wall` | PN532 only, two screw ears | 70 × 46 × 11 | same as `reader` | [base](case/wall/wall-base.stl) · [lid](case/wall/wall-lid.stl) |
| `stand` | the `reader` case, tilted 60° | 36 × 34 × 36 | – | [stand](case/stand/stand.stl) |

Sizes do not include the USB plug. Print the files as they are oriented, 0.2 mm layers, no supports. Avoid metal- or
carbon-filled filament: it blocks NFC.

**Measure your modules before printing.** The designs have not been test-printed yet, and CH340G boards vary between
sellers. The defaults assume a 42.7 × 40.4 mm PN532 board and a 40 × 16 mm CH340G PCB (without the USB plug and pins).
If yours differ, change `ch_len`, `ch_w`, `pn_x` or `pn_y` at the top of
[`pn532-case.scad`](case/pn532-case.scad), choose a `variant` and a `part`, and export again with
[OpenSCAD](https://openscad.org).

**Check the read range before soldering `compact`.** The CH340G sits a few millimetres behind the antenna and its metal
may shorten the range. Hold the two modules stacked about 4 mm apart, without letting them touch, and read a tag. If the
range is poor, use `flat` or the split cases.

Assembly:

1. Set the DIP switches and connect the wires first. For `flat`, `reader` and `wall`, trim the PN532 pins to 5 mm or
   less below the board. For `compact`, cover the top of the CH340G with insulating tape.
2. For the split cases, pass a 4-wire cable (up to 4 mm thick) through both holes before soldering, and put a zip tie
   around it on the inside so it cannot be pulled out.
3. Put the USB plug in its opening, then press the CH340G down until it clicks into the cradle.
4. Lay the PN532 on the corner ledges, components facing down. In `compact` and `plugs`, the 4-pin header goes on the
   side away from the CH340G; in `reader` and `wall`, on the side with the cable hole.
5. Press the lid on with the contactless mark over the PN532. Tap tags on that mark.

## Quick start

```html
<script src="pn532.js"></script>
<script>
  const nfc = new PN532();

  nfc.on('card', card => {
    console.log(card.uidHex);  // "04 A2 3B 1C ..."
    console.log(card.text);    // NDEF text on the tag (when autoRead is on)
  });

  // The browser requires a user gesture the first time a device is picked
  document.querySelector('#connect').onclick = () => nfc.requestDevice();

  // On later visits the device is remembered and connects without prompting
  nfc.connect().then(ok => { if (ok) nfc.startScan(); });
</script>
```

One-shot read, without running a scan loop:

```js
const result = await nfc.scanOnce({ timeout: 10000 });
if (result) console.log(result.card.uidHex, result.text);
```

Writing:

```js
await nfc.writeText('Hello NFC', { lang: 'en' });
await nfc.writeUri('https://example.com');
await nfc.format();   // prepare a blank NTAG/Ultralight for NDEF
```

## API

### Constructor

```js
new PN532({
  baudRate: 115200,   // module default
  autoRead: true,     // read NDEF automatically when a tag enters the field
  scanInterval: 60,   // ms between polls while no tag is present
  idleInterval: 250,  // ms between polls while the same tag stays in the field
  fastRead: false,    // try FAST_READ (0x3A) — fewer commands, unsupported on some tags
  debug: false        // emit raw frames through the 'log' event
})
```

`PN532.isSupported()` returns a boolean. `PN532.unsupportedReason` returns a human-readable
explanation of why it is unavailable (insecure context, wrong browser), or `null` if it works.

### Connection

| Method | Description |
| --- | --- |
| `connect()` | Probe already-permitted ports, connect to the first PN532 found |
| `requestDevice()` | Show the browser device picker, then connect (call from a user gesture) |
| `disconnect()` | Stop scanning and release the port |
| `destroy()` | Disconnect and remove all listeners |

### Scanning

| Method | Description |
| --- | --- |
| `startScan()` / `stopScan()` | Continuous polling; emits `card` and `cardlost` |
| `waitForCard({timeout})` | Resolve with the next tag seen, or `null` on timeout |
| `scanOnce({timeout})` | Wait for a tag and read it in one call |

### Read / write

| Method | Description |
| --- | --- |
| `read()` | → `{ ndef, records, text, raw, missing }` |
| `readText()` | Shorthand returning just the string |
| `writeText(text, {lang, lock})` | Write an NDEF text record |
| `writeUri(uri)` | Write an NDEF URI record (prefix-compressed) |
| `writeMime(type, content)` | Write an NDEF MIME record |
| `writePlain(text)` | Write raw bytes without NDEF wrapping |
| `format()` | Write CC + empty NDEF TLV to an NTAG/Ultralight |

Every write is verified by reading the data back from the tag.

On Mifare Classic, pass the starting block: `read({ block: 4 })`, `writeText(t, { block: 4 })`.

### Locking

Two independent mechanisms — don't confuse them.

**Lock bits (NTAG/Ultralight) — one-way, cannot be undone.** Written bits are OR'ed into the
tag; there is no path back.

```js
await nfc.lock();                  // mode 'ndef': mark CC read-only
await nfc.lock({ mode: 'full' });  // static + dynamic lock bytes — tag becomes physically read-only
```

`'ndef'` only sets the read-only flag in the Capability Container: conforming readers refuse to
write, but the memory itself stays open (`writeText(t, { force: true })` still gets through).
`'full'` writes the static lock bytes (pages 3–15) and the dynamic lock bytes for the detected
product, after which nothing on the tag can be changed again. The dynamic lock mask is derived
from the tag's capacity, so no undefined (RFUI) bit is ever set.

**Password protection (NTAG21x / Ultralight EV1) — reversible.**

```js
await nfc.setPassword('FF FF FF FF', { from: 4, protectRead: false, pack: '00 00' });
await nfc.authenticate('FF FF FF FF');   // → { pack, packHex }
await nfc.removePassword('FF FF FF FF');
```

The password is 4 bytes, given as hex (`"FF FF FF FF"` / `"FFFFFFFF"`) or 4 characters. `from`
is the first protected page (`4` = the whole user area), `protectRead` extends protection from
write-only to read+write, `authLimit` (1–7) caps failed attempts. `CFGLCK` is never set, so the
configuration stays changeable. Lose the password and the tag is as good as permanently locked.

**Mifare Classic — reversible.** `lock({ block })` / `unlock({ block })` rewrite the sector
trailer of that block's sector: data blocks become read-only while the access bits stay writable
with key A (`FF…FF`), which is what makes it undoable.

**Write and lock in one pass.** Every write method takes `lock`, applied only after the readback
verification succeeds — the tag never has to be presented twice:

```js
await nfc.writeText('Order #42', { lock: true });     // 'ndef'
await nfc.writeUri('https://…', { lock: 'full' });    // permanent
```

`lockStatus()` reports what is currently set — CC flag, static and dynamic lock bytes,
`passwordProtected`, `auth0`, `protectRead`, `cfgLocked` (or the access bits on Classic).

### Low level

`transceive("30 04", { mode: 'dx' | 'thru' })` — raw NfcA command, CRC added by the PN532.
`readMemory(card, start, minBytes)` · `writeMemory(card, start, data)` · `getVersion()` · `resetField()`

Static helpers: `PN532.hex`, `PN532.parseHex`, `PN532.parseNdef`, `PN532.decodePlain`,
`PN532.encodeText`, `PN532.encodeUri`, `PN532.encodeMime`.

### Events

`card` · `cardlost` · `connect` · `connecting` · `disconnect` · `needsdevice` · `notfound` ·
`unsupported` · `write` · `format` · `lock` · `unlock` · `error` · `log`

A `card` listener may return a promise — the library awaits it before resuming the scan loop,
so calling `await nfc.read()` inside the handler is safe and will not drop the tag selection.

`log` emits `{ level, message }` where level is `info` / `warn` / `error` / `debug`. The library
never writes to the console or the page; displaying messages is entirely up to the caller.

### The card object

```js
{
  uid, uidHex, atqa, atqaHex, sak,
  tech,        // "NfcA · Ultralight/NTAG (ISO14443-3A)"
  family,      // 'ul' | 'classic' | 'iso4' | 'unknown'
  product,     // "NTAG215"
  capacity,    // user memory in bytes
  ndefReady, readOnly,
  text, records, ndef, raw   // present when autoRead is enabled
}
```

## Supported tags

NTAG213/215/216, Ultralight and Ultralight EV1, Mifare Classic 1K/4K/Mini (default `FF…FF` key).
ISO14443-4 tags (DESFire and similar) are detected and reported, but block read/write is not
supported for them.

## Notes

Log messages and source comments are written in Turkish. The public API, event names and this
document are in English.

## Contributing

Issues and pull requests are welcome. Contributions are accepted under the same MIT license.

## License

[MIT](LICENSE) © 2026 mustafaomereser
