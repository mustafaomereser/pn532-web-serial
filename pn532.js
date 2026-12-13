/*!
 * pn532.js — Web Serial üzerinden PN532 NFC okuyucu kütüphanesi
 *
 * NFC donanımı olmayan cihazlarda (tablet, masaüstü, kiosk) USB-TTL ile bağlı
 * bir PN532 modülünü kullanmak için. DOM'a dokunmaz, olay tabanlıdır.
 *
 * Gereksinim: Chrome/Edge + secure context (https:// veya http://localhost)
 * Modül bağlantısı: HSU (UART), switch OFF-OFF, 115200 baud, TX-RX çapraz.
 *
 * Taşıma: masaüstünde Web Serial. Android'de navigator.serial olmadığı için
 * pn532-usb.js yüklüyse WebUSB'ye düşer (aynı port arayüzü, USB-TTL çipini
 * kendimiz sürüyoruz). transport: 'serial' | 'usb' | 'auto' ile zorlanabilir.
 *
 *   const nfc = new PN532();
 *   nfc.on('card', c => console.log(c.uidHex, c.text));
 *   await nfc.connect();          // izinli port varsa sormadan bağlanır
 *   nfc.startScan();
 *
 * @license MIT
 * Copyright (c) 2026 mustafaomereser
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else if (typeof define === 'function' && define.amd) define([], factory);
    else root.PN532 = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /* ===================================================================
       Yardımcılar
       =================================================================== */

    // Hex çevrimi sıcak yolda (her tarama turunda) çalışır — tablo önceden kurulur
    const HEX_TAB = new Array(256);
    for (let i = 0; i < 256; i++) HEX_TAB[i] = i.toString(16).padStart(2, '0').toUpperCase();

    function hex(a, sep) {
        const s = sep === undefined ? ' ' : sep;
        let out = '';
        for (let i = 0; i < a.length; i++) out += (i ? s : '') + HEX_TAB[a[i]];
        return out;
    }

    function bytesEq(a, b) {
        if (!a || !b || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++)
            if (a[i] !== b[i]) return false;
        return true;
    }

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    function parseHex(s) {
        const t = String(s).replace(/0x/gi, '').match(/[0-9a-f]{2}/gi) || [];
        return t.map(h => parseInt(h, 16));
    }

    const utf8 = b => new TextDecoder('utf-8', { fatal: false }).decode(b);

    function cardGoneError() {
        const e = new Error('kart uzaklaştırıldı');
        e.cardGone = true;
        return e;
    }

    /* ===================================================================
       Büyüyen alım tamponu
       Orijinal kod her pakette diziyi kopyalıyordu (O(n²)). Burada tek
       ArrayBuffer üstünde okuma/yazma imleci gezer, kopya yapılmaz.
       =================================================================== */

    class RxBuffer {
        constructor(size) {
            this.buf = new Uint8Array(size || 1024);
            this.start = 0;
            this.end = 0;
        }
        get length() { return this.end - this.start; }
        at(i) { return this.buf[this.start + i]; }

        push(chunk) {
            if (this.end + chunk.length > this.buf.length) {
                const used = this.length;
                // Önce baştaki tüketilmiş alanı geri kazan, yetmezse büyüt
                if (used + chunk.length <= this.buf.length) {
                    this.buf.copyWithin(0, this.start, this.end);
                } else {
                    let cap = this.buf.length;
                    while (cap < used + chunk.length) cap *= 2;
                    const yeni = new Uint8Array(cap);
                    yeni.set(this.buf.subarray(this.start, this.end));
                    this.buf = yeni;
                }
                this.start = 0;
                this.end = used;
            }
            this.buf.set(chunk, this.end);
            this.end += chunk.length;
        }

        consume(n) {
            this.start += n;
            if (this.start >= this.end) this.start = this.end = 0;
        }

        slice(from, to) { return this.buf.slice(this.start + from, this.start + to); }

        keepLast(n) {
            if (this.length > n) this.start = this.end - n;
        }

        clear() { this.start = this.end = 0; }
    }

    /* ===================================================================
       Sabitler
       =================================================================== */

    const ACK_FRAME = new Uint8Array([0x00, 0x00, 0xFF, 0x00, 0xFF, 0x00]);
    const CLASSIC_KEY = [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];

    // HSU uyandırma dizisi (PN532 kılavuzu 6.2.4): iki 0x55 + boşluk baytları.
    // Baştan sona 0x55 doldurmak yetmiyor — çipin UART'ı ilk kenarda uyanıp
    // sonrasını yutuyor, arkasından gelen sıfır dolgusu ona soluklanma veriyor.
    const WAKEUP = new Uint8Array([
        0x55, 0x55, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
    ]);

    const ERR_CODES = {
        0x01: 'zaman aşımı', 0x02: 'CRC hatası', 0x03: 'eşlik hatası',
        0x04: 'bit sayısı hatası', 0x05: 'çerçeveleme hatası', 0x06: 'bit çakışması',
        0x07: 'tampon yetersiz', 0x09: 'RF tampon taşması', 0x0A: 'kart yanıt vermedi',
        0x0B: 'RF protokol hatası', 0x0D: 'sıcaklık hatası', 0x0E: 'iç tampon taşması',
        0x10: 'geçersiz parametre', 0x13: 'geçersiz veri biçimi',
        0x14: 'kimlik doğrulama başarısız (anahtar yanlış)', 0x23: 'UID uyuşmuyor',
        0x25: 'yanlış komut sırası', 0x27: 'komut bu bağlamda geçersiz (kart seçimi düşmüş)',
        0x29: 'kart uzaklaştırıldı', 0x2F: 'kart kayboldu', 0x31: 'NAD eksik'
    };

    const URI_PREFIX = ['', 'http://www.', 'https://www.', 'http://', 'https://', 'tel:', 'mailto:',
        'ftp://anonymous:anonymous@', 'ftp://ftp.', 'ftps://', 'sftp://', 'smb://', 'nfs://', 'ftp://',
        'dav://', 'news:', 'telnet://', 'imap:', 'rtsp://', 'urn:', 'pop:', 'sip:', 'sips:', 'tftp:',
        'btspp://', 'btl2cap://', 'btgoep://', 'tcpobex://', 'irdaobex://', 'file://', 'urn:epc:id:',
        'urn:epc:tag:', 'urn:epc:pat:', 'urn:epc:raw:', 'urn:epc:', 'urn:nfc:'];

    const TNF_NAMES = ['Boş', 'NFC Forum tipi', 'MIME', 'Mutlak URI', 'Harici tip', 'Bilinmeyen', 'Parça'];

    /* ===================================================================
       Taşıma seçimi
       Web Serial masaüstünde var, Android'de yok. pn532-usb.js yüklüyse
       WebUSB kabuğu aynı port yüzeyini sağlar; ikisi de aynı şekilde kullanılır.
       =================================================================== */

    function usbModule() {
        const g = typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : null);
        const m = g && g.PN532UsbSerial;
        return m && m.isSupported() ? m : null;
    }

    function hasSerial() {
        return typeof navigator !== 'undefined' && 'serial' in navigator;
    }

    function serialBackend() {
        return {
            kind: 'serial',
            label: 'Web Serial',
            getPorts: () => navigator.serial.getPorts(),
            requestPort: () => navigator.serial.requestPort(),
            target: navigator.serial
        };
    }

    function usbBackend(m) {
        return {
            kind: 'usb',
            label: 'WebUSB',
            getPorts: () => m.getPorts(),
            requestPort: opts => m.requestPort(opts),
            target: m.target
        };
    }

    function isAndroid() {
        return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');
    }

    // transport: 'serial' | 'usb' | 'auto'
    function resolveBackend(transport) {
        const m = usbModule();

        if (transport === 'serial') return hasSerial() ? serialBackend() : null;
        if (transport === 'usb') return m ? usbBackend(m) : null;

        // auto: Android'de navigator.serial artık VAR ama port listesi çoğu
        // USB-TTL köprüsünde boş geliyor — orada WebUSB'yi kendimiz sürmek
        // tek çalışan yol. Masaüstünde Web Serial olgun, o tercih edilir.
        if (isAndroid() && m) return usbBackend(m);
        if (hasSerial()) return serialBackend();
        return m ? usbBackend(m) : null;
    }

    const PRODUCT_BY_SIZE = {
        48: 'Ultralight EV1 (MF0UL11)', 128: 'Ultralight EV1 (MF0UL21)',
        144: 'NTAG213', 504: 'NTAG215', 888: 'NTAG216'
    };

    /* ===================================================================
       Kilitleme yerleşimi

       NTAG / Ultralight EV1'de kilit ve parola sayfalarının yeri ürüne göre
       değişir; kullanıcı alanının bitiminden hemen sonra gelirler:
         dyn  → dinamik kilit baytları
         cfg  → CFG0 (MIRROR/AUTH0), cfg+1 → CFG1 (ACCESS)
         pwd  → parola (4 bayt), pack → PACK yanıtı (2 bayt)
       dynStep: bir dinamik kilit bitinin kaç sayfayı kapattığı.
       =================================================================== */

    const UL_LAYOUT = {
        48:  { name: 'Ultralight EV1 (MF0UL11)', last: 0x0F, dyn: null, cfg: 0x10, pwd: 0x12, pack: 0x13, dynStep: 2 },
        128: { name: 'Ultralight EV1 (MF0UL21)', last: 0x23, dyn: 0x24, cfg: 0x25, pwd: 0x27, pack: 0x28, dynStep: 2 },
        144: { name: 'NTAG213', last: 0x27, dyn: 0x28, cfg: 0x29, pwd: 0x2B, pack: 0x2C, dynStep: 2 },
        504: { name: 'NTAG215', last: 0x81, dyn: 0x82, cfg: 0x83, pwd: 0x85, pack: 0x86, dynStep: 16 },
        888: { name: 'NTAG216', last: 0xE1, dyn: 0xE2, cfg: 0xE3, pwd: 0xE5, pack: 0xE6, dynStep: 16 }
    };

    // Dinamik kilit bitlerini kapasiteden türet. Hazır bir "FF FF FF" yazmak
    // cazip ama tanımsız (RFUI) bitlere 1 yazmak kartta belirsiz davranış
    // demek — yalnızca gerçekten var olan sayfa kümeleri işaretlenir.
    function dynLockBytes(layout) {
        const kume = Math.ceil((layout.last + 1 - 16) / layout.dynStep);
        const b = [0, 0, 0, 0];
        for (let i = 0; i < kume && i < 16; i++) b[i >> 3] |= 1 << (i & 7);
        return b; // bayt 2 (blok kilit bitleri) ve bayt 3 (RFUI) sıfır kalır
    }

    // Mifare Classic sektör sonu erişim baytları.
    // RO: veri blokları A/B ile okunur, yazma yok; sonda erişim bitleri hâlâ
    // A anahtarıyla değiştirilebilir — bu yüzden geri alınabilir.
    const CLASSIC_ACL_RO = [0x8F, 0x07, 0x87];
    const CLASSIC_ACL_RW = [0xFF, 0x07, 0x80]; // fabrika (transport) ayarı
    const CLASSIC_GPB = 0x69;

    // Parola 4 bayt: "FF FF FF FF" / "FFFFFFFF" hex ya da 4 karakterlik metin
    function fixedBytes(p, n, ad) {
        if (p == null) throw new Error(`${ad} gerekli`);

        if (typeof p !== 'string' && p.length !== undefined) {
            const a = Array.from(p, x => x & 0xFF);
            if (a.length !== n) throw new Error(`${ad} tam ${n} bayt olmalı`);
            return a;
        }

        const s = String(p);
        const h = parseHex(s);
        if (h.length === n && /^[0-9a-f\s:x]+$/i.test(s)) return h;

        const b = new TextEncoder().encode(s);
        if (b.length !== n)
            throw new Error(`${ad} ${n} bayt olmalı — ${n * 2} hex hane ya da ${n} karakter yaz`);
        return Array.from(b);
    }

    /* ===================================================================
       NDEF çözme
       =================================================================== */

    // TLV zincirini tarayıp NDEF mesajının bittiği baytı bul (okumayı ne kadar
    // uzatacağımızı bilmek için — gereksiz sayfa okumasını önler)
    function ndefNeededBytes(bytes) {
        let i = 0;
        while (i < bytes.length) {
            const tip = bytes[i];
            if (tip === 0x00) { i++; continue; }
            if (tip === 0xFE) return i + 1;
            if (i + 1 >= bytes.length) return bytes.length + 16;

            let uzunluk = bytes[i + 1], bas = 2;
            if (uzunluk === 0xFF) {
                if (i + 3 >= bytes.length) return bytes.length + 16;
                uzunluk = (bytes[i + 2] << 8) | bytes[i + 3];
                bas = 4;
            }
            if (tip === 0x03) return i + bas + uzunluk + 1;
            i += bas + uzunluk;
        }
        return bytes.length;
    }

    function parseNdef(bytes) {
        let i = 0;
        while (i < bytes.length) {
            const tip = bytes[i];
            if (tip === 0x00) { i++; continue; }
            if (tip === 0xFE) return null;
            if (i + 1 >= bytes.length) return null;

            let uzunluk = bytes[i + 1], bas = 2;
            if (uzunluk === 0xFF) {
                if (i + 3 >= bytes.length) return null;
                uzunluk = (bytes[i + 2] << 8) | bytes[i + 3];
                bas = 4;
            }

            if (tip === 0x03) {
                const govde = bytes.slice(i + bas, i + bas + uzunluk);
                const eksik = Math.max(0, uzunluk - govde.length);
                try {
                    const records = parseNdefMessage(govde);
                    return records.length ? { records, missing: eksik } : null;
                } catch (e) { return null; }
            }
            i += bas + uzunluk;
        }
        return null;
    }

    function parseNdefMessage(msg) {
        const records = [];
        let p = 0;

        while (p < msg.length) {
            const flags = msg[p];
            if (flags === undefined) break;

            const tnf = flags & 0x07;
            const idVar = (flags & 0x08) !== 0;
            const kisa = (flags & 0x10) !== 0;
            const son = (flags & 0x40) !== 0; // ME

            p++;
            if (p >= msg.length) break;

            const turUzunluk = msg[p++];

            let payloadUzunluk;
            if (kisa) payloadUzunluk = msg[p++];
            else {
                payloadUzunluk = ((msg[p] << 24) >>> 0) + (msg[p + 1] << 16) + (msg[p + 2] << 8) + msg[p + 3];
                p += 4;
            }

            const idUzunluk = idVar ? msg[p++] : 0;

            const tur = msg.slice(p, p + turUzunluk); p += turUzunluk;
            const id = msg.slice(p, p + idUzunluk); p += idUzunluk;
            const payload = msg.slice(p, p + payloadUzunluk); p += payloadUzunluk;

            records.push(decodeRecord(tnf, tur, id, payload));
            if (son) break;
        }
        return records;
    }

    function decodeRecord(tnf, tur, id, payload) {
        const turStr = String.fromCharCode.apply(null, Array.from(tur));

        if (tnf === 0x01 && turStr === 'T') {
            const durum = payload[0] || 0;
            const dilUz = durum & 0x3F;
            const utf16 = (durum & 0x80) !== 0;
            const dil = String.fromCharCode.apply(null, Array.from(payload.slice(1, 1 + dilUz)));
            const metin = new TextDecoder(utf16 ? 'utf-16be' : 'utf-8', { fatal: false })
                .decode(payload.slice(1 + dilUz));
            return { type: 'text', typeName: 'Metin', detail: `dil: ${dil || '—'}`, lang: dil, value: metin };
        }

        if (tnf === 0x01 && turStr === 'U')
            return {
                type: 'uri', typeName: 'Bağlantı', detail: 'URI',
                value: (URI_PREFIX[payload[0]] || '') + utf8(payload.slice(1))
            };

        if (tnf === 0x02) return { type: 'mime', typeName: 'MIME', detail: turStr, value: utf8(payload) };
        if (tnf === 0x03) return { type: 'absuri', typeName: 'Mutlak URI', detail: turStr, value: utf8(payload) };
        if (tnf === 0x04) return { type: 'external', typeName: 'Harici tip', detail: turStr, value: utf8(payload) };

        return {
            type: 'unknown', typeName: TNF_NAMES[tnf] || 'Bilinmeyen',
            detail: turStr || `TNF ${tnf}`, value: utf8(payload)
        };
    }

    function decodePlain(bytes) {
        let son = bytes.length;
        while (son > 0 && (bytes[son - 1] === 0x00 || bytes[son - 1] === 0xFF || bytes[son - 1] === 0x20)) son--;
        return utf8(bytes.slice(0, son)).replace(/[\x00-\x1F\x7F]/g, '.').trim();
    }

    /* ===================================================================
       NDEF kodlama
       =================================================================== */

    function ndefRecordBytes(tnf, tur, payload, ilk, son) {
        let flags = tnf & 0x07;
        if (ilk) flags |= 0x80; // MB
        if (son) flags |= 0x40; // ME
        if (payload.length < 256) flags |= 0x10; // SR

        const out = [flags, tur.length];
        if (payload.length < 256) out.push(payload.length);
        else out.push((payload.length >>> 24) & 0xFF, (payload.length >>> 16) & 0xFF,
            (payload.length >>> 8) & 0xFF, payload.length & 0xFF);

        out.push(...tur, ...payload);
        return out;
    }

    function tlvWrap(mesaj) {
        const tlv = mesaj.length < 0xFF
            ? [0x03, mesaj.length, ...mesaj, 0xFE]
            : [0x03, 0xFF, (mesaj.length >> 8) & 0xFF, mesaj.length & 0xFF, ...mesaj, 0xFE];

        while (tlv.length % 4 !== 0) tlv.push(0x00); // sayfa hizası
        return new Uint8Array(tlv);
    }

    function encodeText(metin, dil) {
        const enc = new TextEncoder();
        const dilB = enc.encode((dil || 'tr').substring(0, 5));
        const payload = [dilB.length & 0x3F, ...dilB, ...enc.encode(metin)];
        return tlvWrap(ndefRecordBytes(0x01, [0x54], payload, true, true));
    }

    function encodeUri(uri) {
        let kod = 0, kalan = uri;
        URI_PREFIX.forEach((p, i) => {
            if (i && p && uri.toLowerCase().startsWith(p) && p.length > (URI_PREFIX[kod] || '').length) {
                kod = i;
                kalan = uri.substring(p.length);
            }
        });
        const payload = [kod, ...new TextEncoder().encode(kalan)];
        return tlvWrap(ndefRecordBytes(0x01, [0x55], payload, true, true));
    }

    function encodeMime(mimeTuru, icerik) {
        const tur = Array.from(new TextEncoder().encode(mimeTuru));
        const payload = Array.from(new TextEncoder().encode(icerik));
        return tlvWrap(ndefRecordBytes(0x02, tur, payload, true, true));
    }

    function encodePlain(metin) {
        const enc = new TextEncoder().encode(metin);
        const veri = new Uint8Array(Math.max(16, Math.ceil(enc.length / 4) * 4));
        veri.set(enc);
        return veri;
    }

    function techInfo(sak) {
        if (sak === 0x00) return { name: 'NfcA · Ultralight/NTAG (ISO14443-3A)', family: 'ul' };
        if (sak === 0x08 || sak === 0x88 || sak === 0x28) return { name: 'NfcA · Mifare Classic 1K', family: 'classic', sectors: 16 };
        if (sak === 0x18) return { name: 'NfcA · Mifare Classic 4K', family: 'classic', sectors: 40 };
        if (sak === 0x09) return { name: 'NfcA · Mifare Mini', family: 'classic', sectors: 5 };
        if (sak === 0x20) return { name: 'NfcA · ISO14443-4 (DESFire vb.)', family: 'iso4' };
        return { name: `NfcA · bilinmeyen (SAK 0x${HEX_TAB[sak]})`, family: 'unknown' };
    }

    /* ===================================================================
       PN532
       =================================================================== */

    class PN532 {
        constructor(opts) {
            const o = opts || {};
            this.baudRate = o.baudRate || 115200;
            this.fallbackBaud = o.fallbackBaud === null ? null : (o.fallbackBaud || 9600);
            this.debug = !!o.debug;
            this.autoRead = o.autoRead !== false;     // kart görülünce NDEF'i kendiliğinden oku
            this.scanInterval = o.scanInterval || 60; // kart yokken turlar arası bekleme (ms)
            this.idleInterval = o.idleInterval || 250;// aynı kart alanda dururken bekleme (ms)
            this.fastRead = !!o.fastRead;             // FAST_READ (0x3A) dene — hızlı ama bazı kartlarda seçimi düşürür
            this.transport = o.transport || 'auto';   // 'serial' | 'usb' | 'auto'

            this.port = null;
            this.info = null;      // {ic, version, baudRate}
            this.card = null;      // alandaki kart
            this.scanning = false;

            this._reader = null;
            this._writer = null;
            this._rx = new RxBuffer(1024);
            this._pending = null;
            this._queue = Promise.resolve();
            this._connecting = false;
            this._busy = false;
            this._lastUid = null;
            this._ulMethod = null; // 'dx' | 'thru' — kartın kabul ettiği taşıma, bir kez öğrenilir
            this._fastReadOk = null;
            this._listeners = Object.create(null);
            this._onConnectHW = null;
            this._onDisconnectHW = null;
            this._backend = null;
            this._hwTarget = null;
        }

        static isSupported() {
            return !!resolveBackend('auto');
        }

        static get unsupportedReason() {
            if (typeof navigator === 'undefined') return 'Tarayıcı ortamı yok.';
            if (typeof window !== 'undefined' && !window.isSecureContext)
                return 'Sayfa güvenli bağlamda değil. https:// ya da http://localhost üzerinden aç (file:// çalışmaz).';
            if (resolveBackend('auto')) return null;

            if (typeof navigator !== 'undefined' && navigator.usb)
                return 'Web Serial yok; WebUSB var ama pn532-usb.js yüklenmemiş. pn532.js\'ten önce onu da ekle.';
            return 'Bu tarayıcı ne Web Serial ne WebUSB destekliyor. Masaüstünde Chrome/Edge, Android\'de Chrome kullan (iOS desteklemiyor).';
        }

        /** Bu örneğin kullandığı taşıma: 'serial' | 'usb' | null. */
        get transportKind() {
            const b = this._backend || resolveBackend(this.transport);
            return b ? b.kind : null;
        }

        _resolve() {
            if (!this._backend) this._backend = resolveBackend(this.transport);
            return this._backend;
        }

        /** Hangi taşımaların bu tarayıcıda kullanılabildiği. */
        static availableTransports() {
            const v = [];
            if (hasSerial()) v.push('serial');
            if (usbModule()) v.push('usb');
            return v;
        }

        /**
         * Taşımayı elle değiştir ('serial' | 'usb' | 'auto'). Açık bağlantı
         * kapatılır; sonra connect()/requestDevice() yeni taşımayı kullanır.
         */
        async setTransport(kind) {
            if (kind === this.transport && this._backend) return this.transportKind;

            if (this.port) await this.disconnect();
            if (this._onConnectHW && this._hwTarget) {
                this._hwTarget.removeEventListener('connect', this._onConnectHW);
                this._hwTarget.removeEventListener('disconnect', this._onDisconnectHW);
                this._onConnectHW = this._onDisconnectHW = this._hwTarget = null;
            }

            this.transport = kind || 'auto';
            this._backend = null;
            return this.transportKind;
        }

        /* ---- Olaylar ---- */

        on(ad, fn) {
            (this._listeners[ad] || (this._listeners[ad] = [])).push(fn);
            return this;
        }

        off(ad, fn) {
            const l = this._listeners[ad];
            if (l) {
                const i = l.indexOf(fn);
                if (i >= 0) l.splice(i, 1);
            }
            return this;
        }

        emit(ad, veri) {
            const l = this._listeners[ad];
            if (l) for (let i = 0; i < l.length; i++) {
                try { l[i](veri); } catch (e) { console.error('[pn532] dinleyici hatası:', e); }
            }
        }

        // Dinleyici promise döndürürse bitmesini bekler. 'card' olayında şart:
        // dinleyici karttan okurken tarama döngüsü araya girip hedefi düşürmesin.
        async _emitAwait(ad, veri) {
            const l = this._listeners[ad];
            if (!l) return;

            for (let i = 0; i < l.length; i++) {
                try {
                    const r = l[i](veri);
                    if (r && typeof r.then === 'function') await r;
                } catch (e) { console.error('[pn532] dinleyici hatası:', e); }
            }
        }

        log(message, level) {
            this.emit('log', { level: level || 'info', message });
        }

        _dbg(message) {
            if (this.debug) this.emit('log', { level: 'debug', message });
        }

        /* ===============================================================
           Çerçeve katmanı
           PN532 bilgi çerçevesi: 00 00 FF LEN LCS TFI DATA... DCS 00
           =============================================================== */

        _buildFrame(data) {
            const len = data.length;
            let sum = 0;
            for (const b of data) sum += b;

            const f = new Uint8Array(7 + len);
            f.set([0x00, 0x00, 0xFF, len, (0x100 - len) & 0xFF], 0);
            f.set(data, 5);
            f[5 + len] = (0x100 - (sum & 0xFF)) & 0xFF;
            f[6 + len] = 0x00;
            return f;
        }

        _findPreamble() {
            const rx = this._rx;
            for (let i = 0; i + 2 < rx.length; i++)
                if (rx.at(i) === 0x00 && rx.at(i + 1) === 0x00 && rx.at(i + 2) === 0xFF) return i;
            return -1;
        }

        _parseBuffer() {
            const rx = this._rx;

            while (true) {
                const start = this._findPreamble();

                if (start < 0) { rx.keepLast(2); return; }
                if (start > 0) rx.consume(start);
                if (rx.length < 5) return;

                const len = rx.at(3), lcs = rx.at(4);

                if (len === 0x00 && lcs === 0xFF) {            // ACK
                    rx.consume(Math.min(6, rx.length));
                    continue;
                }
                if (len === 0xFF && lcs === 0x00) {            // NACK
                    rx.consume(Math.min(6, rx.length));
                    this._deliver({ error: 'Cihaz NACK gönderdi' });
                    continue;
                }
                if (((len + lcs) & 0xFF) !== 0) {              // sahte preamble
                    rx.consume(3);
                    continue;
                }
                if (rx.length < 5 + len + 1) return;

                const data = rx.slice(5, 5 + len);
                const dcs = rx.at(5 + len);

                let used = 5 + len + 1;
                if (rx.length > used && rx.at(used) === 0x00) used++;
                rx.consume(used);

                let sum = 0;
                for (const b of data) sum += b;

                if (((sum + dcs) & 0xFF) !== 0) { this._deliver({ error: 'Sağlama (DCS) hatası' }); continue; }
                // 0x7F: çip gönderdiğimiz çerçeveyi kabul etmedi. Çoğunlukla
                // komutun o taşımada (InDataExchange) desteklenmemesi demek.
                if (data[0] === 0x7F) {
                    this._deliver({ error: 'PN532 çerçeveyi reddetti (0x7F sözdizimi hatası)', syntax: true });
                    continue;
                }
                if (data[0] !== 0xD5) continue;

                this._dbg('⬅ ' + hex(data));
                this._deliver({ data: data.slice(1) });
            }
        }

        _deliver(res) {
            const p = this._pending;
            if (!p) return;
            this._pending = null;
            clearTimeout(p.timer);

            if (!res.error) return p.resolve(res.data);

            const e = new Error(res.error);
            if (res.syntax) e.syntax = true;
            p.reject(e);
        }

        // Komutlar sıraya girer; üst üste çağrı "önceki komut sürüyor" hatası vermez
        // wake=true ise uyandırma dizisi çerçevenin önüne eklenip TEK yazımda gider:
        // ayrı write() çağrıları arasında bazı modüller tekrar uykuya dönüyor.
        _send(data, timeout, wake) {
            // Tek bir undefined/negatif bayt sessizce 0'a dönüşüp karta yanlış
            // veri yazdırabilir (Uint8Array kırpıyor) — çerçeveye hiç girmesin
            for (let i = 0; i < data.length; i++) {
                const b = data[i];
                if (!Number.isInteger(b) || b < 0 || b > 255)
                    return Promise.reject(new Error(`Geçersiz komut baytı (#${i}: ${b}) — çerçeve gönderilmedi`));
            }

            const gorev = () => new Promise((resolve, reject) => {
                if (!this._writer) return reject(new Error('Port kapalı'));

                const timer = setTimeout(() => {
                    this._pending = null;
                    const e = new Error('Zaman aşımı');
                    e.isTimeout = true;
                    reject(e);
                }, timeout || 1500);

                this._pending = { resolve, reject, timer };
                this._dbg((wake ? '➡ (wake) ' : '➡ ') + hex(data));

                const cerceve = this._buildFrame(new Uint8Array(data));
                let paket = cerceve;
                if (wake) {
                    paket = new Uint8Array(WAKEUP.length + cerceve.length);
                    paket.set(WAKEUP);
                    paket.set(cerceve, WAKEUP.length);
                }

                this._writer.write(paket).catch(err => {
                    clearTimeout(timer);
                    this._pending = null;
                    reject(err);
                });
            });

            const sonuc = this._queue.then(gorev, gorev);
            this._queue = sonuc.catch(() => {});
            return sonuc;
        }

        async _abort() {
            try {
                await this._writer.write(ACK_FRAME);
                await sleep(30);
            } catch (e) { /* port kapanmış olabilir */ }
            this._rx.clear();
        }

        async _readLoop() {
            try {
                while (true) {
                    const { value, done } = await this._reader.read();
                    if (done) break;
                    if (value && value.length) {
                        this._rx.push(value);
                        this._parseBuffer();
                    }
                }
            } catch (e) { /* port kapanınca normal */ }
        }

        /* ===============================================================
           Bağlantı
           =============================================================== */

        async _openPort(p, baud) {
            if (p.readable || p.writable) {
                try { await p.close(); } catch (e) {}
                await sleep(150);
            }

            await p.open({ baudRate: baud || this.baudRate, bufferSize: 4096 });

            // USB-TTL köprüleri (CH340/CP2102/FT232) DTR/RTS düşükken hattı tutabiliyor;
            // Web Serial açılışta sinyallerin durumunu garanti etmiyor. Desteklemeyen
            // sürücüde hata fırlatır, önemli değil.
            try {
                await p.setSignals({ dataTerminalReady: true, requestToSend: true });
            } catch (e) {
                this._dbg('setSignals desteklenmiyor: ' + e.message);
            }

            this.port = p;
            this._writer = p.writable.getWriter();
            this._reader = p.readable.getReader();
            this._rx.clear();
            this._pending = null;
            this._queue = Promise.resolve();
            this._readLoop();

            await sleep(100); // köprünün baud'u kurup hattı oturtması için
        }

        async _closePort() {
            try {
                if (this._reader) {
                    await this._reader.cancel().catch(() => {});
                    this._reader.releaseLock();
                }
            } catch (e) {}
            try { if (this._writer) this._writer.releaseLock(); } catch (e) {}
            try { if (this.port) await this.port.close(); } catch (e) {}

            this._reader = this._writer = this.port = null;
            this._pending = null;
            this._rx.clear();
        }

        // Porta bağlanıp gerçekten PN532 mi diye sürüm sor
        async _probe(p, baud) {
            try {
                await this._openPort(p, baud);
                let fw = null;

                for (let deneme = 1; deneme <= 3 && !fw; deneme++) {
                    // HSU uyandırma: 0x55 0x55 + sıfır dolgusu, sonra soluklanma
                    try { await this._writer.write(WAKEUP); } catch (e) {}
                    await sleep(deneme === 1 ? 50 : 250);
                    this._rx.clear(); // uyandırma sırasında gelen çöpü at

                    try {
                        // Uyandırmayı çerçevenin önüne de ekle — iki write arası
                        // uykuya dönen modüller ancak böyle yakalanıyor
                        fw = await this._send([0xD4, 0x02], 1000, true);
                    } catch (e) {
                        if (e.isTimeout) await this._abort();
                        this._dbg(`probe ${baud} #${deneme}: ${e.message}`);
                    }
                }

                if (!fw || fw[0] !== 0x03) { await this._closePort(); return null; }
                return fw;
            } catch (e) {
                this.log(`Port açılamadı: ${e.message}`, 'warn');
                await this._closePort();
                return null;
            }
        }

        /**
         * İzin verilmiş portlarda PN532 ara ve bağlan.
         * @param {SerialPort} [secilenPort] - verilirse yalnızca o port denenir
         * @returns {Promise<boolean>}
         */
        async connect(secilenPort) {
            const neden = PN532.unsupportedReason;
            if (neden) { this.log(neden, 'error'); this.emit('unsupported', neden); return false; }
            if (this._connecting || this.port) return !!this.port;

            const be = this._resolve();
            if (!be) {
                const m = `İstenen taşıma (${this.transport}) bu tarayıcıda yok.`;
                this.log(m, 'error');
                this.emit('unsupported', m);
                return false;
            }

            // Dinleyiciler ilk bağlantıyı BEKLEMEDEN kurulur: izin verilmiş ama
            // henüz takılı olmayan bir cihaz sonradan takıldığında kendiliğinden
            // bağlanabilsin diye.
            this._bindHardwareEvents();

            this._connecting = true;
            try {
                const adaylar = secilenPort ? [secilenPort] : await be.getPorts();

                if (!adaylar.length) {
                    this.log(be.kind === 'usb'
                        ? 'İzin verilmiş USB cihazı görünmüyor. Cihaz takılı değilse takınca kendiliğinden denenir; ' +
                          'takılıysa "Cihaz Seç" ile izni yeniden ver (Android, cihaz her fişten çekildiğinde izni düşürür).'
                        : 'Henüz izin verilmiş bir cihaz yok. requestDevice() ile bir kez seç.', 'warn');
                    this.emit('needsdevice');
                    return false;
                }

                this._dbg(`${be.label}: ${adaylar.length} aday cihaz`);

                this.emit('connecting');

                // Önce varsayılan baud, yanıt yoksa yedek baud ile bir tur daha
                const denemeler = adaylar.map(a => [a, this.baudRate]);
                if (this.fallbackBaud) adaylar.forEach(a => denemeler.push([a, this.fallbackBaud]));

                for (const [aday, baud] of denemeler) {
                    const fw = await this._probe(aday, baud);
                    if (!fw) continue;

                    if (baud !== this.baudRate) this.log(`Cihaz ${baud} baud ile yanıt verdi.`, 'warn');

                    // SAMConfiguration — normal mod. Geçmezse çip hâlâ yarı uykuda
                    // demektir; kart taraması sessizce hiç çalışmaz, o yüzden uyar.
                    if (!await this._silent([0xD4, 0x14, 0x01, 0x14, 0x00], 1000))
                        this.log('SAMConfiguration yanıtsız — modül tam uyanmamış olabilir.', 'warn');
                    // MaxRetries: kart yokken InListPassiveTarget hemen dönsün
                    await this._silent([0xD4, 0x32, 0x05, 0x00, 0x00, 0x01], 1000);

                    this.info = {
                        ic: fw[1], version: `${fw[2]}.${fw[3]}`, baudRate: baud,
                        transport: be.kind,
                        bridge: aday.driver || null // WebUSB'de sürülen çip: ch340 / cp210x / ftdi / cdc
                    };
                    this.log(`PN532 bulundu — IC 0x${HEX_TAB[fw[1]]}, sürüm ${this.info.version}` +
                        ` (${be.label}${aday.driver ? ' · ' + aday.driver : ''})`, 'info');

                    this._bindHardwareEvents();
                    this.emit('connect', this.info);
                    return true;
                }

                this.log('İzinli portlarda PN532 yanıt vermedi.', 'warn');
                this.log('Portu başka bir program tutuyor olabilir (Arduino IDE Seri Monitör, PuTTY) — kapat.', 'warn');
                this.log('Modülün switchleri HSU için OFF-OFF olmalı; TX-RX çapraz, VCC 5V.', 'warn');
                this.emit('notfound');
                return false;

            } finally {
                this._connecting = false;
            }
        }

        /**
         * Tarayıcıya cihaz seçtirip bağlanır (kullanıcı hareketi içinden çağrılmalı).
         * @param {{any?: boolean}} [opts] - WebUSB'de any:true filtresiz liste gösterir
         */
        async requestDevice(opts) {
            const neden = PN532.unsupportedReason;
            if (neden) { this.log(neden, 'error'); this.emit('unsupported', neden); return false; }

            const be = this._resolve();
            if (!be) return false;

            let p;
            try {
                p = await be.requestPort(opts);
            } catch (e) {
                // NotFoundError hem "vazgeçti" hem "listede hiçbir şey yoktu"
                // demek — ayırt edilemiyor, o yüzden ipucu veriliyor.
                if (e.name === 'NotFoundError') {
                    this.log('Cihaz seçilmedi. Liste boş geldiyse: ' + (be.kind === 'usb'
                        ? 'OTG kablosunun veri taşıdığını ve telefonun USB host modunda olduğunu doğrula, sonra "USB Tanılama"ya bak.'
                        : 'köprü sürücüsü kurulu mu bak.'), 'warn');
                } else if (e.name === 'SecurityError') {
                    this.log('Tarayıcı erişimi engelledi (SecurityError). Sayfa https:// olmalı ve seçim ' +
                        'doğrudan bir tıklama içinden çağrılmalı.', 'error');
                } else {
                    this.log(`Cihaz seçimi başarısız: ${e.name} — ${e.message}`, 'error');
                }
                this.emit('requestfailed', e);
                return false;
            }

            if (this.port) await this.disconnect();
            return this.connect(p);
        }

        /**
         * Modülü elle uyandır. Bağlantı kurulduktan sonra çip uykuya dönerse
         * (uzun boşta kalma, kablo oynaması) çağır — SAMConfiguration'ı da tazeler.
         * @returns {Promise<boolean>} çip yanıt verdi mi
         */
        async wake() {
            if (!this._writer) return false;

            try { await this._writer.write(WAKEUP); } catch (e) { return false; }
            await sleep(50);
            this._rx.clear();

            let fw = null;
            try { fw = await this._send([0xD4, 0x02], 1000, true); }
            catch (e) { await this._abort(); return false; }

            if (!fw || fw[0] !== 0x03) return false;

            await this._silent([0xD4, 0x14, 0x01, 0x14, 0x00], 1000);
            await this._silent([0xD4, 0x32, 0x05, 0x00, 0x00, 0x01], 1000);
            return true;
        }

        async disconnect() {
            this.stopScan();
            await sleep(150);
            await this._closePort();

            this.info = null;
            this._ulMethod = null;
            this._fastReadOk = null;
            this._setCard(null);
            this.emit('disconnect');
        }

        /** USB takma/çıkarma olaylarını dinle — tablet kiosklarında kablo oynarsa kendini toparlar. */
        _bindHardwareEvents() {
            if (this._onConnectHW) return;

            const be = this._resolve();
            if (!be || !be.target || !be.target.addEventListener) return;

            this._onConnectHW = async () => {
                this.log('Cihaz takıldı, bağlanılıyor...', 'info');
                this.stopScan();
                await this._closePort();
                await sleep(400); // sürücünün portu hazırlaması
                const ok = await this.connect();
                if (ok && this._autoScanWanted) this.startScan();
            };

            this._onDisconnectHW = async () => {
                this.log('Cihaz çıkarıldı.', 'warn');
                this.stopScan();
                await this._closePort();
                this.info = null;
                this._setCard(null);
                this.emit('disconnect');
            };

            be.target.addEventListener('connect', this._onConnectHW);
            be.target.addEventListener('disconnect', this._onDisconnectHW);
            this._hwTarget = be.target;
        }

        /** Dinleyicileri bırak — sayfa/bileşen kapanırken çağır. */
        async destroy() {
            if (this._onConnectHW && this._hwTarget) {
                this._hwTarget.removeEventListener('connect', this._onConnectHW);
                this._hwTarget.removeEventListener('disconnect', this._onDisconnectHW);
                this._onConnectHW = this._onDisconnectHW = this._hwTarget = null;
            }
            await this.disconnect();
            this._listeners = Object.create(null);
        }

        /* ===============================================================
           NfcA katmanı
           =============================================================== */

        async _silent(cmd, timeout) {
            try { return await this._send(cmd, timeout || 300); }
            catch (e) { if (e.isTimeout) await this._abort(); return null; }
        }

        _check(res, beklenenKod, islem) {
            if (res[0] !== beklenenKod) throw new Error(`${islem}: beklenmeyen yanıt (0x${HEX_TAB[res[0]]})`);
            if (res[1] !== 0x00) throw new Error(`${islem}: ${ERR_CODES[res[1]] || 'hata kodu 0x' + HEX_TAB[res[1]]}`);
            return res.slice(2);
        }

        // InDataExchange (0x40) — protokol destekli veri alışverişi
        async _dataExchange(payload, islem, timeout) {
            const res = await this._send([0xD4, 0x40, 0x01, ...payload], timeout || 1500);
            return this._check(res, 0x41, islem || 'Komut');
        }

        // InCommunicateThru (0x42) — ham NfcA çerçevesi, CRC'yi PN532 ekler
        async _thru(payload, islem, timeout) {
            const res = await this._send([0xD4, 0x42, ...payload], timeout || 1500);
            return this._check(res, 0x43, islem || 'Ham komut');
        }

        // Ultralight/NTAG komutları bazı PN532 sürümlerinde InDataExchange ile geçmez,
        // InCommunicateThru gerekir. Kartın kabul ettiği yolu bir kez bulup akılda tutulur.
        async _ulCmd(card, payload, islem, timeout) {
            const sira = this._ulMethod ? [this._ulMethod] : ['dx', 'thru'];
            let sonHata = null;

            for (let i = 0; i < sira.length; i++) {
                const y = sira[i];
                try {
                    const sonuc = y === 'dx'
                        ? await this._dataExchange(payload, islem, timeout)
                        : await this._thru(payload, islem, timeout);

                    if (!this._ulMethod) {
                        this._ulMethod = y;
                        this._dbg(`Kart ${y === 'dx' ? 'InDataExchange' : 'InCommunicateThru'} ile yanıt veriyor.`);
                    }
                    return sonuc;
                } catch (e) {
                    sonHata = e;
                    if (e.isTimeout) await this._abort();
                    if (i < sira.length - 1) {
                        if (!await this._reselect(card.uid)) throw cardGoneError();
                    }
                }
            }
            throw sonHata;
        }

        _cardCmd(card, payload, islem, timeout) {
            return card.family === 'ul'
                ? this._ulCmd(card, payload, islem, timeout)
                : this._dataExchange(payload, islem, timeout);
        }

        // InListPassiveTarget (0x4A) — 106 kbps type A
        async _findTarget(timeout) {
            const res = await this._send([0xD4, 0x4A, 0x01, 0x00], timeout || 400);
            if (res[0] !== 0x4B || !res[1]) return null;

            const uidLen = res[6];
            if (!uidLen || res.length < 7 + uidLen) return null;

            return { atqa: res.slice(3, 5), sak: res[5], uid: res.slice(7, 7 + uidLen) };
        }

        /** Hedefi bırak + RF alanını kapat/aç — kart seçimi düştüğünde (0x27) tek çıkış yolu. */
        async resetField() {
            await this._silent([0xD4, 0x52, 0x01]);       // InRelease
            await this._silent([0xD4, 0x32, 0x01, 0x00]); // RF kapalı
            await sleep(25);
            await this._silent([0xD4, 0x32, 0x01, 0x01]); // RF açık
            await sleep(25);
        }

        async _reselect(uid) {
            await this.resetField();
            try {
                const k = await this._findTarget(400);
                return !!k && (!uid || bytesEq(k.uid, uid));
            } catch (e) {
                if (e.isTimeout) await this._abort();
                return false;
            }
        }

        /* ===============================================================
           Kart tanıma
           =============================================================== */

        // Capability Container (sayfa 3) — sıradan bir READ, kart durumunu bozmaz
        async _readCC(card) {
            try {
                const d = await this._readRetry(card, [0x30, 0x03], 'CC okuma (sayfa 3)', 3);
                const cc = d.slice(0, 4);
                return {
                    raw: cc,
                    ndefReady: cc[0] === 0xE1,
                    capacity: cc[2] * 8,
                    readOnly: (cc[3] & 0x0F) !== 0x00
                };
            } catch (e) {
                if (e.isTimeout) await this._abort();
                return null;
            }
        }

        async _identify(bulunan) {
            const tek = techInfo(bulunan.sak);
            const card = {
                uid: bulunan.uid,
                uidHex: hex(bulunan.uid),
                atqa: bulunan.atqa,
                atqaHex: hex(bulunan.atqa),
                sak: bulunan.sak,
                tech: tek.name,
                family: tek.family,
                sectors: tek.sectors || null,
                product: null,
                capacity: null,
                ndefReady: null,
                readOnly: false,
                cc: null
            };

            if (tek.family === 'ul') {
                // Yalnızca CC okunur. GET_VERSION riskli (desteklemeyen kartta seçim düşer),
                // otomatik akışta çağrılmaz — getVersion() ile istenirse ayrıca sorulur.
                const cc = await this._readCC(card);
                if (cc) {
                    card.cc = cc;
                    card.capacity = cc.capacity || null;
                    card.ndefReady = cc.ndefReady;
                    card.readOnly = cc.readOnly;
                    card.product = PRODUCT_BY_SIZE[cc.capacity] || 'Ultralight / NTAG';
                } else {
                    card.product = 'Ultralight / NTAG';
                }
            } else if (tek.family === 'classic') {
                card.product = tek.name;
                card.capacity = (tek.sectors === 40 ? 4096 : tek.sectors === 5 ? 320 : 1024);
            }

            return card;
        }

        /** GET_VERSION (0x60) — NTAG21x / Ultralight EV1. Desteklemeyen kartta seçim düşer. */
        async getVersion() {
            try {
                const v = await this._dataExchange([0x60], 'GET_VERSION', 800);
                if (v.length < 8) return null;

                const urunTipi = v[2], boyutKodu = v[6];
                const NTAG = { 0x0F: ['NTAG213', 144], 0x11: ['NTAG215', 504], 0x13: ['NTAG216', 888] };
                const UL = { 0x0B: ['Ultralight EV1 (MF0UL11)', 48], 0x0E: ['Ultralight EV1 (MF0UL21)', 128] };

                const bilgi = (urunTipi === 0x04 ? NTAG : UL)[boyutKodu];
                return {
                    name: bilgi ? bilgi[0] : `NXP ürün 0x${HEX_TAB[urunTipi]} / boyut 0x${HEX_TAB[boyutKodu]}`,
                    capacity: bilgi ? bilgi[1] : null,
                    raw: v
                };
            } catch (e) {
                if (e.isTimeout) await this._abort();
                if (this.card) await this._reselect(this.card.uid);
                return null;
            }
        }

        /* ===============================================================
           Bellek okuma / yazma
           =============================================================== */

        async _classicAuth(uid, blok) {
            await this._dataExchange([0x60, blok, ...CLASSIC_KEY, ...uid], `Kimlik doğrulama (blok ${blok})`, 1500);
        }

        // RF hataları geçicidir; kart alandan çıktıysa beklemeden vazgeçilir
        async _readRetry(card, payload, etiket, blokNo) {
            const DENEME = 2;
            for (let i = 1; i <= DENEME; i++) {
                try {
                    return await this._cardCmd(card, payload, etiket, 600);
                } catch (e) {
                    if (e.cardGone) throw e;
                    if (e.isTimeout) await this._abort();
                    if (i === DENEME) throw e;

                    this._dbg(`${etiket} — ${e.message}, yeniden deneniyor`);
                    if (!await this._reselect(card.uid)) throw cardGoneError();
                    if (card.family === 'classic') await this._classicAuth(card.uid, blokNo);
                }
            }
        }

        async _writeRetry(card, payload, etiket, blokNo) {
            const DENEME = 2;
            for (let i = 1; i <= DENEME; i++) {
                try {
                    await this._cardCmd(card, payload, etiket, 900);
                    return;
                } catch (e) {
                    if (e.cardGone) throw e;
                    if (e.isTimeout) await this._abort();
                    if (i === DENEME) throw e;

                    this._dbg(`${etiket} — ${e.message}, yeniden deneniyor`);
                    if (!await this._reselect(card.uid)) throw cardGoneError();
                    if (card.family === 'classic') await this._classicAuth(card.uid, blokNo);
                }
            }
        }

        // FAST_READ (0x3A) tek komutta çok sayfa okur. InDataExchange bu komutu
        // tanımadığı için yalnızca InCommunicateThru ile denenir; bir kez
        // başarısız olursa bir daha denenmez ve READ'e dönülür.
        async _tryFastRead(card, ilk, son) {
            if (!this.fastRead || this._fastReadOk === false || card.family !== 'ul') return null;
            try {
                const d = await this._thru([0x3A, ilk, son], `FAST_READ (${ilk}-${son})`, 900);
                this._fastReadOk = true;
                return d;
            } catch (e) {
                if (e.isTimeout) await this._abort();
                this._fastReadOk = false;
                this._dbg('FAST_READ desteklenmiyor, READ kullanılacak.');
                await this._reselect(card.uid);
                return null;
            }
        }

        /** Kart belleğini oku. enAzBayt verilmezse NDEF uzunluğuna göre kendini uzatır. */
        async readMemory(card, baslangic, enAzBayt) {
            const parcalar = [];
            let toplam = 0;
            let gereken = enAzBayt || 16;

            const ekle = d => { parcalar.push(d); toplam += d.length; };
            const birlestir = () => {
                const out = new Uint8Array(toplam);
                let o = 0;
                for (const p of parcalar) { out.set(p, o); o += p.length; }
                return out;
            };

            if (card.family === 'classic') {
                await this._classicAuth(card.uid, baslangic);

                let b = baslangic, aktifSektor = Math.floor(baslangic / 4);
                const sonBlok = (card.sectors || 16) * 4;

                while (toplam < gereken && b < sonBlok) {
                    if (b % 4 === 3) { b++; continue; } // sektör sonu bloğu (anahtarlar)

                    const sektor = Math.floor(b / 4);
                    if (sektor !== aktifSektor) {
                        await this._classicAuth(card.uid, b);
                        aktifSektor = sektor;
                    }

                    ekle(await this._readRetry(card, [0x30, b], `Okuma (blok ${b})`, b));
                    b++;
                    if (!enAzBayt) gereken = Math.min(ndefNeededBytes(birlestir()), 752);
                }
            } else {
                const kapasite = card.capacity || 144;
                const sonSayfa = 4 + Math.floor(kapasite / 4) - 1;
                let sayfa = baslangic;

                // FAST_READ açıksa ilk turda geniş bir blok çekip komut sayısını düşür
                const hizli = await this._tryFastRead(card, sayfa, Math.min(sayfa + 15, sonSayfa));
                if (hizli) {
                    ekle(hizli);
                    sayfa += 16;
                    if (!enAzBayt) gereken = Math.min(ndefNeededBytes(birlestir()), 888);
                }

                // READ (0x30) zaten 4 sayfa (16 bayt) döndürür
                while (toplam < gereken && sayfa <= sonSayfa) {
                    ekle(await this._readRetry(card, [0x30, sayfa], `Okuma (sayfa ${sayfa})`, sayfa));
                    sayfa += 4;
                    if (!enAzBayt) gereken = Math.min(ndefNeededBytes(birlestir()), 888);
                }
            }

            return birlestir();
        }

        async writeMemory(card, baslangic, veri) {
            if (card.family === 'classic') {
                if (baslangic === 0) throw new Error('Blok 0 üretici bloğudur, yazılamaz');
                if (baslangic % 4 === 3) throw new Error(`Blok ${baslangic} sektör sonu bloğu — yazmak kartı kilitleyebilir`);

                let ofs = 0, b = baslangic, aktifSektor = -1;

                while (ofs < veri.length) {
                    if (b % 4 === 3) { b++; continue; }

                    const sektor = Math.floor(b / 4);
                    if (sektor !== aktifSektor) {
                        await this._classicAuth(card.uid, b);
                        aktifSektor = sektor;
                    }

                    const parca = new Uint8Array(16);
                    parca.set(veri.slice(ofs, ofs + 16));

                    await this._writeRetry(card, [0xA0, b, ...parca], `Yazma (blok ${b})`, b);
                    ofs += 16;
                    b++;
                    await sleep(12);
                }
            } else {
                let sayfa = baslangic;
                for (let ofs = 0; ofs < veri.length; ofs += 4, sayfa++) {
                    const parca = new Uint8Array(4);
                    parca.set(veri.slice(ofs, ofs + 4));

                    await this._writeRetry(card, [0xA2, sayfa, ...parca], `Yazma (sayfa ${sayfa})`, sayfa);
                    await sleep(12); // NTAG yazma sonrası soluklanma ister
                }
            }
        }

        /* ===============================================================
           Yüksek seviye işlemler
           =============================================================== */

        _startBlock(card, opts) {
            return card.family === 'classic' ? ((opts && opts.block) || 4) : 4;
        }

        /**
         * Karttan NDEF oku.
         * @returns {Promise<{records:Array, text:string, raw:Uint8Array, ndef:boolean, missing:number}>}
         */
        async read(opts) {
            const card = (opts && opts.card) || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family === 'iso4') throw new Error('ISO14443-4 kartlarda blok okuma desteklenmiyor');

            const baslangic = this._startBlock(card, opts);
            const raw = await this.readMemory(card, baslangic);
            const ndef = parseNdef(raw);

            if (ndef) {
                return {
                    ndef: true,
                    records: ndef.records,
                    missing: ndef.missing,
                    text: ndef.records.map(r => r.value).join('\n'),
                    raw
                };
            }

            return { ndef: false, records: [], missing: 0, text: decodePlain(raw), raw };
        }

        /** Kısa yol: karttaki metni döndür. */
        async readText(opts) {
            return (await this.read(opts)).text;
        }

        async _write(veri, ndefMi, ad, opts) {
            const card = (opts && opts.card) || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family === 'iso4') throw new Error('ISO14443-4 kartlarda blok yazma desteklenmiyor');

            const baslangic = this._startBlock(card, opts);

            if (card.capacity && veri.length > card.capacity)
                throw new Error(`İçerik ${veri.length} bayt, kartın alanı ${card.capacity} bayt — metni kısalt`);
            // CC salt okunur işaretiyle kilitlenmiş kartın belleği fiziksel
            // olarak açık olabilir; force:true ile yine de denenebilir.
            if (card.readOnly && !(opts && opts.force))
                throw new Error('Kart salt okunur olarak kilitlenmiş (zorlamak için force:true)');
            if (ndefMi && card.family === 'ul' && card.cc && !card.cc.ndefReady)
                this.log('Kartta CC yok (NDEF formatlı değil). Önce format() gerekebilir.', 'warn');

            this.log(`${ad} yazılıyor — ${veri.length} bayt`, 'info');
            await sleep(40); // RF'in oturması için

            let hata = null;
            try {
                await this.writeMemory(card, baslangic, veri);
            } catch (e) {
                hata = e;
                if (e.isTimeout) await this._abort();
            }

            const tamam = await this._verify(card, baslangic, veri, ndefMi);

            if (tamam) {
                if (hata) this.log(`Yazma sırasında "${hata.message}" uyarısı geldi ama veri doğru yazılmış.`, 'info');
                this._lastUid = null; // sonraki turda kart yeniden tanınsın
                this.emit('write', { card, bytes: veri.length });

                // lock: true | 'ndef' | 'full' — doğrulama geçtikten SONRA kilitle.
                // Aynı temasta bitmesi üretim akışında önemli: kartı ikinci kez
                // okutmaya gerek kalmıyor.
                if (opts && opts.lock) {
                    const mode = opts.lock === 'full' ? 'full' : 'ndef';
                    await this.lock({ card, block: opts.block, sector: opts.sector, mode });
                }
                return true;
            }

            throw hata || new Error('Karttaki veri beklenenle uyuşmuyor — kartı sabit tut, tekrar dene');
        }

        async _verify(card, baslangic, beklenen, ndefMi) {
            try {
                if (!await this._reselect(card.uid)) return false;

                const okunan = await this.readMemory(card, baslangic, beklenen.length);
                if (okunan.length < beklenen.length) return false;

                if (ndefMi) {
                    const a = parseNdef(okunan), b = parseNdef(beklenen);
                    if (!a || !b) return false;
                    return a.records[0] && b.records[0] && a.records[0].value === b.records[0].value;
                }

                for (let i = 0; i < beklenen.length; i++)
                    if (okunan[i] !== beklenen[i]) return false;
                return true;
            } catch (e) {
                if (e.isTimeout) await this._abort();
                return false;
            }
        }

        /*
         * Yazma kısayolları. Ortak seçenekler:
         *   card, block (Classic), lang (metin), force (CC kilidini yok say),
         *   lock: true|'ndef'|'full' — yazıp doğruladıktan sonra kartı kilitle
         */

        writeText(metin, opts) {
            return this._write(encodeText(metin, opts && opts.lang), true, 'Metin', opts);
        }

        writeUri(uri, opts) {
            return this._write(encodeUri(uri), true, 'Bağlantı', opts);
        }

        writeMime(mimeTuru, icerik, opts) {
            return this._write(encodeMime(mimeTuru, icerik), true, 'MIME', opts);
        }

        /** NDEF sarmalamadan ham metin yazar. */
        writePlain(metin, opts) {
            return this._write(encodePlain(metin), false, 'Ham metin', opts);
        }

        /** NTAG/Ultralight'ı NDEF'e hazırla: CC (sayfa 3) + boş NDEF TLV (sayfa 4). */
        async format(opts) {
            const card = (opts && opts.card) || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family !== 'ul') throw new Error('Formatlama yalnızca Ultralight/NTAG kartlarda destekleniyor');

            const kullanici = card.capacity || 144;
            const cc = new Uint8Array([0xE1, 0x10, Math.floor(kullanici / 8), 0x00]);

            this.log(`CC yazılıyor: ${hex(cc)} (${kullanici} bayt kullanıcı alanı)`, 'info');

            try {
                // CC baytları OR'lanır — eşitlik değil bit kontrolü yapılır
                await this._writePage(card, 0x03, Array.from(cc), 'CC yazma (sayfa 3)', 'bits');
                await sleep(20);
                await this._writePage(card, 0x04, [0x03, 0x00, 0xFE, 0x00], 'Boş NDEF TLV (sayfa 4)', 'exact');

                this._lastUid = null;
                this.emit('format', { card });
                return true;
            } catch (e) {
                if (e.isTimeout) await this._abort();
                throw e;
            }
        }

        /* ===============================================================
           Kilitleme

           İki ayrı mekanizma var, karıştırılmamalı:

           1) Kilit baytları (NTAG/Ultralight) — tek yönlü. Karta yazılan
              bitler OR'lanır, geri alınamaz. Kart fiziksel olarak salt
              okunur olur.
           2) Parola koruması (NTAG21x / UL EV1) — geri alınabilir. Kart
              yazmayı (istenirse okumayı da) PWD_AUTH'suz reddeder.

           Mifare Classic'te sektör sonu erişim bitleriyle çalışılır; erişim
           bitleri A anahtarıyla yazılabilir bırakıldığı için geri alınabilir.
           =============================================================== */

        // Yapılandırma sayfalarının yerini bul. Kapasite CC'den gelmediyse
        // GET_VERSION'a sorulur (tek sefer, sonuç karta yazılır).
        async _ulLayout(card) {
            if (UL_LAYOUT[card.capacity]) return UL_LAYOUT[card.capacity];

            const v = await this.getVersion();
            if (v && v.capacity) {
                card.capacity = v.capacity;
                if (!card.product || card.product === 'Ultralight / NTAG') card.product = v.name;
            }
            return UL_LAYOUT[card.capacity] || null;
        }

        /**
         * Kartın kilit / koruma durumunu oku.
         * @returns {Promise<Object>} aile bazlı durum nesnesi
         */
        async lockStatus(opts) {
            const o = opts || {};
            const card = o.card || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family === 'iso4') throw new Error('ISO14443-4 kartlarda kilit durumu okunamıyor');

            if (card.family === 'classic') {
                const sektor = o.sector !== undefined ? o.sector : Math.floor(this._startBlock(card, o) / 4);
                const trailer = sektor * 4 + 3;

                await this._classicAuth(card.uid, trailer);
                const d = await this._readRetry(card, [0x30, trailer], `Sektör sonu okuma (blok ${trailer})`, trailer);
                const acl = Array.from(d.slice(6, 9));

                return {
                    family: 'classic', sector: sektor, trailer,
                    access: acl, accessHex: hex(acl),
                    readOnly: bytesEq(acl, CLASSIC_ACL_RO),
                    reversible: true
                };
            }

            if (card.family !== 'ul')
                throw new Error('Kilit durumu yalnızca NTAG/Ultralight ve Mifare Classic kartlarda okunabilir');

            // READ (0x30) 4 sayfa döndürür: sayfa 2 (kilit baytları) + sayfa 3 (CC)
            const s = await this._readRetry(card, [0x30, 0x02], 'Kilit baytları (sayfa 2)', 2);
            const cc = s.slice(4, 8);

            const layout = await this._ulLayout(card);
            const durum = {
                family: 'ul',
                product: layout ? layout.name : (card.product || null),
                staticLock: Array.from(s.slice(2, 4)),
                cc: Array.from(cc),
                ccReadOnly: (cc[3] & 0x0F) !== 0x00,
                dynamicLock: null,
                passwordProtected: false,
                auth0: null, protectRead: false, cfgLocked: false, authLimit: 0,
                reversible: false
            };

            if (!layout) return durum;

            try {
                if (layout.dyn !== null) {
                    // Tek okuma dinamik kilit + CFG0 + CFG1 + PWD sayfalarını kapsar
                    const d = await this._readRetry(card, [0x30, layout.dyn],
                        'Dinamik kilit okuma', layout.dyn);
                    durum.dynamicLock = Array.from(d.slice(0, 3));
                    this._cfgDurum(durum, d.slice(4, 8), d.slice(8, 12), layout);
                } else {
                    const d = await this._readRetry(card, [0x30, layout.cfg], 'Yapılandırma okuma', layout.cfg);
                    this._cfgDurum(durum, d.slice(0, 4), d.slice(4, 8), layout);
                }
            } catch (e) {
                // Okuma koruması açıksa yapılandırma parolasız görünmez
                this._dbg('Yapılandırma okunamadı: ' + e.message);
                durum.protectRead = true;
                durum.passwordProtected = true;
            }

            return durum;
        }

        _cfgDurum(durum, cfg0, cfg1, layout) {
            durum.auth0 = cfg0[3];
            durum.passwordProtected = cfg0[3] <= layout.last;
            durum.protectRead = (cfg1[0] & 0x80) !== 0;
            durum.cfgLocked = (cfg1[0] & 0x40) !== 0;
            durum.authLimit = cfg1[0] & 0x07;
        }

        /**
         * Kartı yazmaya kapat.
         *
         * NTAG/Ultralight — GERİ ALINAMAZ:
         *   mode 'ndef' (varsayılan): yalnızca CC salt okunur işaretlenir.
         *     Kurallara uyan okuyucular yazmaz ama bellek fiziksel olarak açıktır.
         *   mode 'full': statik + dinamik kilit baytları yazılır, kart donanımsal
         *     olarak salt okunur olur.
         *
         * Mifare Classic — geri alınabilir: sektörün veri blokları salt okunur
         * yapılır, unlock() ile geri açılır.
         *
         * @param {{mode?: 'ndef'|'full', card?, block?, sector?}} [opts]
         */
        async lock(opts) {
            const o = opts || {};
            const card = o.card || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family === 'iso4') throw new Error('ISO14443-4 kartlarda kilitleme desteklenmiyor');
            if (card.family === 'classic') return this._classicAcl(card, o, true);
            if (card.family !== 'ul') throw new Error('Bu kart ailesinde kilitleme desteklenmiyor');

            const mode = o.mode === 'full' ? 'full' : 'ndef';
            const layout = await this._ulLayout(card);

            this.log(mode === 'full'
                ? 'Kart tümüyle kilitleniyor — bu işlem GERİ ALINAMAZ.'
                : 'NDEF salt okunur işaretleniyor (CC) — bu işlem GERİ ALINAMAZ.', 'warn');

            try {
                // CC baytları tek yönlü: yazılan bitler OR'lanır, sıfırlar
                // mevcut CC'yi bozmaz. Bu yüzden yalnız 0x0F gönderiliyor.
                await this._writePage(card, 0x03, [0x00, 0x00, 0x00, 0x0F], 'CC salt okunur (sayfa 3)', 'bits');
                await sleep(20);

                if (mode === 'full') {
                    if (layout && layout.dyn !== null) {
                        const dl = dynLockBytes(layout);
                        this.log(`Dinamik kilit baytları: ${hex(dl.slice(0, 3))} (sayfa 0x${HEX_TAB[layout.dyn]})`, 'info');
                        await this._writePage(card, layout.dyn, dl, 'Dinamik kilit yazma', 'bits');
                        await sleep(20);
                    } else if (!layout) {
                        this.log('Kart ürünü tanınamadı; yalnızca statik kilit (sayfa 3-15) yazılıyor. ' +
                            '16 ve sonrası açık kalabilir.', 'warn');
                    }

                    // Statik kilit en sona: sayfa 3-15 kapanır, CC'ye erişim biter
                    await this._writePage(card, 0x02, [0x00, 0x00, 0xFF, 0xFF],
                        'Statik kilit yazma (sayfa 2)', 'bits');
                }
            } catch (e) {
                if (e.isTimeout) await this._abort();
                throw e;
            }

            card.readOnly = true;
            if (card.cc) card.cc.readOnly = true;
            this._lastUid = null; // sonraki turda kart yeniden tanınsın

            this.emit('lock', { card, mode });
            this.log(mode === 'full'
                ? 'Kart kilitlendi — bir daha yazılamaz.'
                : 'NDEF salt okunur yapıldı.', 'info');
            return true;
        }

        /**
         * Kilidi aç. Yalnızca geri alınabilir korumalarda anlamlı:
         * Mifare Classic sektörü, ya da NTAG parola koruması (parola ver).
         * @param {{card?, block?, sector?, password?}} [opts]
         */
        async unlock(opts) {
            const o = opts || {};
            const card = o.card || this.card;
            if (!card) throw new Error('Alanda kart yok');

            if (card.family === 'classic') return this._classicAcl(card, o, false);

            if (card.family === 'ul') {
                if (o.password !== undefined) return this.removePassword(o.password, o);
                throw new Error('NTAG/Ultralight kilit baytları tek yönlüdür, geri alınamaz. ' +
                    'Parola koruması kurduysan removePassword() kullan.');
            }

            throw new Error('Bu kart ailesinde kilit açma desteklenmiyor');
        }

        async _classicAcl(card, o, kilitle) {
            const sektor = o.sector !== undefined ? o.sector : Math.floor(this._startBlock(card, o) / 4);
            const trailer = sektor * 4 + 3;
            const acl = kilitle ? CLASSIC_ACL_RO : CLASSIC_ACL_RW;

            await this._classicAuth(card.uid, trailer);

            // Anahtarlar fabrika değerinde (FF…FF) bırakılıyor: erişim bitleri
            // A anahtarıyla yazılabilir kaldığı sürece işlem geri alınabilir.
            const govde = [...CLASSIC_KEY, ...acl, CLASSIC_GPB, ...CLASSIC_KEY];
            await this._writeRetry(card, [0xA0, trailer, ...govde],
                `Sektör sonu yazma (blok ${trailer})`, trailer);

            this._lastUid = null;
            this.emit(kilitle ? 'lock' : 'unlock', { card, mode: 'classic', sector: sektor });
            this.log(`Sektör ${sektor} ${kilitle ? 'yazmaya kapatıldı' : 'yeniden yazılabilir'}.`, 'info');
            return true;
        }

        /**
         * PWD_AUTH (0x1B) — parola korumalı kartta oturum aç.
         * Oturum kart alandan çıkana ya da RF sıfırlanana kadar sürer.
         * @param {string|number[]} parola - 4 bayt
         * @returns {Promise<{pack:number[], packHex:string}>}
         */
        async authenticate(parola, opts) {
            const card = (opts && opts.card) || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family !== 'ul') throw new Error('PWD_AUTH yalnızca NTAG21x / Ultralight EV1 kartlarda var');

            const p = fixedBytes(parola, 4, 'Parola');

            // PWD_AUTH, FAST_READ gibi ham bir NfcA komutu: birçok PN532
            // sürümünün InDataExchange'i 0x1B'yi tanımıyor ve çerçeveyi
            // "sözdizimi hatası" ile reddediyor. Kart READ için dx kullansa
            // bile burada önce InCommunicateThru denenir — _ulMethod önbelleği
            // bu komut için bağlayıcı değil.
            const yollar = this._ulMethod === 'thru' ? ['thru'] : ['thru', 'dx'];
            let sonHata = null, kartHatasi = null;

            for (let i = 0; i < yollar.length; i++) {
                try {
                    const yanit = yollar[i] === 'thru'
                        ? await this._thru([0x1B, ...p], 'PWD_AUTH', 900)
                        : await this._dataExchange([0x1B, ...p], 'PWD_AUTH', 900);

                    const pack = Array.from(yanit.slice(0, 2));
                    this._dbg(`PWD_AUTH (${yollar[i]}) tamam, PACK: ${hex(pack)}`);
                    return { pack, packHex: hex(pack) };
                } catch (e) {
                    sonHata = e;
                    // Çipin komutu reddetmesi (0x7F) ile kartın reddetmesi ayrı
                    // şeyler: ikincisi olduysa teşhis odur, taşıma sorunu değil
                    if (!e.syntax) kartHatasi = e;
                    if (e.isTimeout) await this._abort();
                    this._dbg(`PWD_AUTH ${yollar[i]} ile geçmedi: ${e.message}`);
                    if (i < yollar.length - 1 && !await this._reselect(card.uid)) throw cardGoneError();
                }
            }

            if (kartHatasi) {
                if (/yanıt vermedi|kimlik doğrulama|CRC|zaman aşımı/i.test(kartHatasi.message))
                    throw new Error('Parola yanlış ya da kartta parola koruması yok (PWD_AUTH reddedildi)');
                throw kartHatasi;
            }

            throw new Error('PN532 bu firmware\'de PWD_AUTH (0x1B) komutunu geçirmiyor — ' +
                'her iki taşıma da reddedildi. Modülün sürümü eski olabilir.');
        }

        /* ---- Tek sayfa yazma + doğrulama ----

           NTAG, WRITE komutuna 4 bitlik ACK ile yanıt verir. Bazı PN532
           sürümleri bu kısa yanıtı çözemeyip "CRC hatası" bildiriyor —
           hâlbuki yazma karta geçmiş oluyor. Üst seviye _write() bunu veriyi
           geri okuyarak zaten aşıyordu; kilit ve parola yazımları da aynı
           korumayı kullanmalı, yoksa başarılı işlem hata gibi görünür.        */

        _yanitBicimHatasi(e) {
            return !e.cardGone && !e.isTimeout && /CRC|eşlik|bit sayısı|çerçeveleme/i.test(e.message);
        }

        // Kilit ve CC baytları karta OR'lanır; eşitlik değil "istenen bitler
        // yerinde mi" diye bakılır. CFG sayfalarında ise tam eşitlik aranır.
        async _pageCheck(card, sayfa, bayt, bitModu) {
            try {
                const d = await this._cardCmd(card, [0x30, sayfa], `Doğrulama okuma (sayfa ${sayfa})`, 600);
                if (!d || d.length < 4) return false;

                for (let i = 0; i < bayt.length && i < 4; i++) {
                    if (bitModu) { if ((d[i] & bayt[i]) !== bayt[i]) return false; }
                    else if (d[i] !== bayt[i]) return false;
                }
                return true;
            } catch (e) {
                if (e.isTimeout) await this._abort();
                return false;
            }
        }

        /**
         * Tek sayfa yaz.
         * @param {'exact'|'bits'|'assume'} dogrula
         *   exact  — hata gelirse geri okuyup birebir eşitlik ara (CFG sayfaları)
         *   bits   — geri okuyup istenen bitler yerinde mi bak (kilit/CC, OR'lanır)
         *   assume — geri okunamayan sayfalar (PWD/PACK): biçim hatasını yut,
         *            doğrulama işlemin sonunda toplu yapılır
         */
        async _writePage(card, sayfa, bayt, etiket, dogrula) {
            try {
                await this._writeRetry(card, [0xA2, sayfa, ...bayt], etiket, sayfa);
                return;
            } catch (e) {
                if (e.cardGone || !this._yanitBicimHatasi(e)) throw e;

                if (dogrula === 'assume') {
                    this.log(`${e.message} — bu sayfa geri okunamıyor, sonuç işlemin sonunda doğrulanacak.`, 'warn');
                    return;
                }

                if (!await this._pageCheck(card, sayfa, bayt, dogrula === 'bits')) throw e;
                this.log(`${e.message} — ama sayfa geri okundu, doğru yazılmış.`, 'info');
            }
        }

        // Yapılandırma sayfalarını oku ve eksik yanıtı erken yakala.
        // Kısa yanıt sessizce sıfırlarla doldurulursa CFG baytları ezilir.
        async _readCfg(card, layout) {
            const d = await this._readRetry(card, [0x30, layout.cfg], 'Yapılandırma okuma', layout.cfg);
            if (!d || d.length < 8)
                throw new Error(`Yapılandırma sayfaları okunamadı (${d ? d.length : 0} bayt geldi, 8 gerekli) — ` +
                    'kart okuma korumalı olabilir ya da temas kesilmiştir');

            return { cfg0: Array.from(d.slice(0, 4)), cfg1: Array.from(d.slice(4, 8)) };
        }

        /**
         * Parola koruması kur (NTAG21x / Ultralight EV1). Geri alınabilir.
         * @param {string|number[]} parola - 4 bayt
         * @param {{pack?, from?: number, protectRead?: boolean, authLimit?: number,
         *          current?: string|number[], card?}} [opts]
         *   from        : korumanın başladığı sayfa (varsayılan 4 — tüm kullanıcı alanı)
         *   protectRead : true ise okuma da parola ister (varsayılan yalnız yazma)
         *   authLimit   : 1-7 arası hatalı deneme sınırı, 0 = sınırsız
         *   current     : kart zaten korumalıysa mevcut parola
         */
        async setPassword(parola, opts) {
            const o = opts || {};
            const card = o.card || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family !== 'ul') throw new Error('Parola koruması yalnızca NTAG21x / Ultralight EV1 kartlarda var');

            const layout = await this._ulLayout(card);
            if (!layout) throw new Error('Kart ürünü tanınamadı; yapılandırma sayfalarının yeri bilinmiyor');

            const p = fixedBytes(parola, 4, 'Parola');
            const pack = o.pack === undefined ? [0x00, 0x00] : fixedBytes(o.pack, 2, 'PACK');
            const auth0 = Math.max(0, Math.min(o.from === undefined ? 4 : o.from, 0xFF));

            if (o.current !== undefined) await this.authenticate(o.current, { card });

            // Mevcut CFG korunuyor — MIRROR ayarları ve RFUI baytları ezilmesin
            const { cfg0, cfg1 } = await this._readCfg(card, layout);

            if (cfg1[0] & 0x40)
                throw new Error('Yapılandırma CFGLCK ile kalıcı kilitlenmiş; parola değiştirilemez');

            let access = cfg1[0] & ~0x87; // PROT (bit7) ve AUTHLIM (bit0-2) sıfırlanır
            if (o.protectRead) access |= 0x80;
            access |= (o.authLimit || 0) & 0x07;

            try {
                // PWD ve PACK karttan geri okunamaz (hep sıfır döner) — bunlar
                // en sonda PWD_AUTH ile birlikte doğrulanır
                await this._writePage(card, layout.pwd, p, 'PWD yazma', 'assume');
                await sleep(20);
                await this._writePage(card, layout.pack, [pack[0], pack[1], 0x00, 0x00], 'PACK yazma', 'assume');
                await sleep(20);
                await this._writePage(card, layout.cfg + 1, [access, cfg1[1], cfg1[2], cfg1[3]],
                    'ACCESS yazma', 'exact');
                await sleep(20);
                // AUTH0 en sona — bu yazımla koruma yürürlüğe girer
                await this._writePage(card, layout.cfg, [cfg0[0], cfg0[1], cfg0[2], auth0],
                    'AUTH0 yazma', 'exact');
            } catch (e) {
                if (e.isTimeout) await this._abort();
                throw e;
            }

            // Uçtan uca doğrulama: koruma gerçekten kurulduysa kart yeni
            // parolayı kabul etmeli ve yazdığımız PACK'i döndürmeli
            if (auth0 <= layout.last) {
                await sleep(30);
                if (!await this._reselect(card.uid)) {
                    this.log('Parola yazıldı ama kart çekildiği için doğrulanamadı — ' +
                        'authenticate() ile kendin sına.', 'warn');
                } else {
                    let dogrulama = null;
                    try { dogrulama = await this.authenticate(p, { card }); }
                    catch (e) {
                        throw new Error(`Parola karta işlenemedi (${e.message}). Kart hâlâ korumasız olabilir; ` +
                            'lockStatus() ile durumu kontrol et.');
                    }
                    if (!bytesEq(dogrulama.pack, pack))
                        this.log(`Uyarı: kart PACK olarak ${dogrulama.packHex} döndürdü, ` +
                            `yazılan ${hex(pack)} idi.`, 'warn');
                }
            }

            this._lastUid = null;
            this.emit('lock', { card, mode: 'password', from: auth0, protectRead: !!o.protectRead });
            this.log(`Parola koruması kuruldu — sayfa 0x${HEX_TAB[auth0]} ve sonrası ` +
                `${o.protectRead ? 'okuma ve yazma' : 'yazma'} için parola istiyor.`, 'info');
            return true;
        }

        /**
         * Parola korumasını kaldır (AUTH0 = 0xFF). Kart korumalıysa parolayı ver.
         * @param {string|number[]} [parola]
         */
        async removePassword(parola, opts) {
            const o = opts || {};
            const card = o.card || this.card;
            if (!card) throw new Error('Alanda kart yok');
            if (card.family !== 'ul') throw new Error('Parola koruması yalnızca NTAG21x / Ultralight EV1 kartlarda var');

            const layout = await this._ulLayout(card);
            if (!layout) throw new Error('Kart ürünü tanınamadı; yapılandırma sayfalarının yeri bilinmiyor');

            if (parola !== undefined && parola !== null && parola !== '')
                await this.authenticate(parola, { card });

            const { cfg0, cfg1 } = await this._readCfg(card, layout);

            if (cfg1[0] & 0x40)
                throw new Error('Yapılandırma CFGLCK ile kalıcı kilitlenmiş; koruma kaldırılamaz');

            try {
                // AUTH0 = 0xFF: koruma başlangıcı bellek dışına itilir, koruma kalkar
                await this._writePage(card, layout.cfg, [cfg0[0], cfg0[1], cfg0[2], 0xFF],
                    'AUTH0 = 0xFF', 'exact');
                await sleep(20);
                await this._writePage(card, layout.cfg + 1, [cfg1[0] & ~0x80, cfg1[1], cfg1[2], cfg1[3]],
                    'Okuma koruması temizleme', 'exact');
            } catch (e) {
                if (e.isTimeout) await this._abort();
                throw e;
            }

            this._lastUid = null;
            this.emit('unlock', { card, mode: 'password' });
            this.log('Parola koruması kaldırıldı.', 'info');
            return true;
        }

        /**
         * Ham NfcA komutu gönder. CRC'yi PN532 ekler.
         * @param {number[]|string} komut - bayt dizisi ya da "30 04" gibi hex metin
         * @param {{mode?: 'dx'|'thru', timeout?: number}} [opts]
         */
        async transceive(komut, opts) {
            const bayt = typeof komut === 'string' ? parseHex(komut) : Array.from(komut);
            if (!bayt.length) throw new Error('Boş komut');

            const o = opts || {};
            const timeout = o.timeout || 1500;

            try {
                return o.mode === 'thru'
                    ? await this._thru(bayt, 'Ham komut', timeout)
                    : await this._dataExchange(bayt, 'Ham komut', timeout);
            } catch (e) {
                if (e.isTimeout) await this._abort();
                if (this.card) await this._reselect(this.card.uid);
                throw e;
            }
        }

        /* ===============================================================
           Tarama
           =============================================================== */

        _setCard(card) {
            const oncekiVarMi = !!this.card;
            this.card = card;

            if (!card) {
                this._lastUid = null;
                this._ulMethod = null;
                if (oncekiVarMi) this.emit('cardlost');
            }
        }

        /** Sürekli kart tarama başlat. Kart görüldükçe 'card' olayı yayılır. */
        startScan() {
            this._autoScanWanted = true;
            if (this.scanning || !this.port) return this;
            this.scanning = true;
            this._scanLoop();
            return this;
        }

        stopScan() {
            this._autoScanWanted = false;
            this.scanning = false;
            return this;
        }

        async _scanLoop() {
            while (this.scanning) {
                if (this._busy) { await sleep(60); continue; }

                let bekle = this.scanInterval;

                try {
                    const bulunan = await this._findTarget(400);

                    if (!bulunan) {
                        this._setCard(null);
                    } else if (!bytesEq(bulunan.uid, this._lastUid)) {
                        this._lastUid = bulunan.uid;
                        this._busy = true;

                        try {
                            const card = await this._identify(bulunan);
                            this.card = card;

                            if (card.family === 'iso4') {
                                this.log('Bu kart ISO14443-4 kullanıyor; blok okuma/yazma desteklenmiyor.', 'warn');
                            } else if (this.autoRead) {
                                const sonuc = await this.read({ card });
                                card.ndef = sonuc.ndef;
                                card.records = sonuc.records;
                                card.text = sonuc.text;
                                card.raw = sonuc.raw;
                                if (sonuc.missing)
                                    this.log(`Mesajın ${sonuc.missing} baytı okunamadı; kartı sabit tut.`, 'warn');
                            }

                            await this._emitAwait('card', card);
                        } catch (e) {
                            if (e.cardGone) this.log('Kart çekildi, işlem yarıda kaldı.', 'warn');
                            else {
                                this.emit('error', e);
                                this.log(e.message, 'error');
                                if (e.isTimeout) await this._abort();
                                await this.resetField();
                            }
                            this._setCard(null);
                        } finally {
                            this._busy = false;
                        }
                    } else {
                        // Aynı kart alanda duruyor — boşuna hızlı dönmeye gerek yok
                        bekle = this.idleInterval;
                    }
                } catch (e) {
                    if (e.isTimeout) {
                        await this._abort();
                        this._setCard(null);
                    } else if (this.scanning) {
                        // Kart yokken PN532 "kart yanıt vermedi" döndürebilir; bu normal
                        if (!/yanıt vermedi|kayboldu|uzaklaştırıldı/.test(e.message)) {
                            this.log('Tarama hatası: ' + e.message, 'warn');
                            bekle = 300;
                        }
                        this._setCard(null);
                    }
                }

                await sleep(bekle);
            }
        }

        /**
         * Tek atışlık kart bekle (tarama döngüsü olmadan).
         * @param {{timeout?: number}} [opts] - varsayılan 10 sn
         */
        async waitForCard(opts) {
            const timeout = (opts && opts.timeout) || 10000;
            const bitis = Date.now() + timeout;

            while (Date.now() < bitis) {
                if (this._busy) { await sleep(60); continue; }

                this._busy = true;
                try {
                    const bulunan = await this._findTarget(600);
                    if (bulunan) {
                        const card = await this._identify(bulunan);
                        this.card = card;
                        this._lastUid = card.uid;
                        return card;
                    }
                } catch (e) {
                    if (e.isTimeout) await this._abort();
                } finally {
                    this._busy = false;
                }
                await sleep(this.scanInterval);
            }

            return null;
        }

        /**
         * Kartı bekleyip tek seferde oku — tarama döngüsü kurmadan kullanmak için.
         * @returns {Promise<{card, text, records, ndef, raw}|null>}
         */
        async scanOnce(opts) {
            const card = await this.waitForCard(opts);
            if (!card) return null;

            this._busy = true;
            try {
                const sonuc = await this.read({ card });
                return Object.assign({ card }, sonuc);
            } finally {
                this._busy = false;
                this._lastUid = null;
            }
        }
    }

    /* Yardımcıları da dışa aç — çağıran taraf ham baytla uğraşırsa lazım olur */
    PN532.hex = hex;
    PN532.parseHex = parseHex;
    PN532.parseNdef = parseNdef;
    PN532.decodePlain = decodePlain;
    PN532.encodeText = encodeText;
    PN532.encodeUri = encodeUri;
    PN532.encodeMime = encodeMime;

    return PN532;
});
