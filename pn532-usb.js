/*!
 * pn532-usb.js — WebUSB üstünde Web Serial uyumlu port kabuğu
 *
 * Android Chrome'da navigator.serial yok, navigator.usb var. Bu dosya USB-TTL
 * köprüsünü (CH340 / CP210x / FTDI / CDC-ACM) doğrudan sürüp dışarıya
 * SerialPort'la aynı yüzeyi verir: open() / readable / writable / setSignals()
 * / close(). Böylece pn532.js'in çerçeve katmanı olduğu gibi çalışır.
 *
 * Gereksinim: https:// (secure context) + USB OTG destekleyen Android cihaz.
 * iOS'ta ne WebUSB ne Web Serial var — orada çalışmaz.
 *
 *   <script src="pn532-usb.js"></script>
 *   <script src="pn532.js"></script>
 *
 * @license MIT
 * Copyright (c) 2026 mustafaomereser
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else if (typeof define === 'function' && define.amd) define([], factory);
    else root.PN532UsbSerial = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /* Bilinen USB-TTL köprüleri. requestDevice() bu listeyle filtreler;
       listede olmayan bir çip varsa {any:true} ile tüm cihazlar gösterilir.
       Yalnızca vendorId kullanılıyor: classCode filtresi cihaz descriptor'ına
       bakar, çoğu köprüde orada 0x00/0xFF yazar ve eşleşme kaçar. */
    const FILTERS = [
        { vendorId: 0x1a86 }, // CH340 / CH341 / CH9102 (QinHeng / WCH)
        { vendorId: 0x10c4 }, // CP2102 / CP2104 (Silicon Labs)
        { vendorId: 0x0403 }, // FT232 (FTDI)
        { vendorId: 0x067b }, // PL2303 (Prolific)
        { vendorId: 0x2341 }, // Arduino
        { vendorId: 0x1b4f }, // SparkFun
        { vendorId: 0x239a }, // Adafruit
        { vendorId: 0x303a }, // Espressif
        { vendorId: 0x0483 }, // ST (STM32 sanal COM)
        { vendorId: 0x2e8a }  // Raspberry Pi (Pico CDC)
    ];

    /* ===================================================================
       Descriptor tarama
       =================================================================== */

    // Bulk in+out çifti taşıyan arayüzü bul. CDC-ACM'de veri arayüzü (0x0A)
    // ile kontrol arayüzü (0x02) ayrıdır; SET_LINE_CODING kontrol arayüzüne gider.
    function scanInterfaces(device) {
        const cfg = device.configuration;
        let data = null, ctrl = null;

        for (const itf of cfg.interfaces) {
            for (const alt of itf.alternates) {
                if (alt.interfaceClass === 0x02 && ctrl === null) ctrl = itf.interfaceNumber;

                const eIn = alt.endpoints.find(e => e.direction === 'in' && e.type === 'bulk');
                const eOut = alt.endpoints.find(e => e.direction === 'out' && e.type === 'bulk');
                if (!eIn || !eOut || data) continue;

                data = {
                    num: itf.interfaceNumber,
                    alt: alt.alternateSetting,
                    cls: alt.interfaceClass,
                    epIn: eIn.endpointNumber,
                    epOut: eOut.endpointNumber,
                    pktIn: eIn.packetSize || 64
                };
            }
        }
        return { data, ctrl };
    }

    function pickDriver(device, info) {
        const cls = info.data.cls;
        if (cls === 0xFF) {
            if (device.vendorId === 0x1a86) return 'ch340';
            if (device.vendorId === 0x10c4) return 'cp210x';
            if (device.vendorId === 0x0403) return 'ftdi';
        }
        if (cls === 0x0A || info.ctrl !== null) return 'cdc';
        return 'raw'; // tanınmadı: baud'a dokunulmaz, çipin varsayılanı denenir
    }

    /* ===================================================================
       Baud hesapları
       =================================================================== */

    // Linux ch341.c formülü. 115200 -> a=0xCC03, b=0x09
    function ch340Divisor(baud) {
        let factor = Math.floor(1532620800 / baud);
        let divisor = 3;

        while (factor > 0xfff0 && divisor) { factor >>= 3; divisor--; }
        if (factor > 0xfff0) throw new Error(`CH340 ${baud} baud'u desteklemiyor`);

        factor = 0x10000 - factor;
        return { a: (factor & 0xff00) | divisor, b: factor & 0xff };
    }

    // FTDI: 3 MHz taban, 3 bitlik kesir kodu divisor'ün üst bitlerine gömülür.
    // 115200 -> 0x001A, 9600 -> 0x4138
    const FTDI_FRAC = [0, 3, 2, 4, 1, 5, 6, 7]; // 0, .125, .25, .375, .5, .625, .75, .875
    function ftdiDivisor(baud) {
        const d = 3000000 / baud;
        let tam = Math.floor(d);
        let kesir = Math.round((d - tam) * 8);
        if (kesir === 8) { tam++; kesir = 0; }

        const div = (tam & 0x3FFF) | (FTDI_FRAC[kesir] << 14);
        return { value: div & 0xFFFF, index: (div >>> 16) & 0xFF };
    }

    /* FTDI her IN paketinin başına 2 bayt modem durumu ekler — atılmazsa
       PN532 çerçeve çözümlemesi bozulur. */
    function stripFtdi(arr, pkt) {
        const parcalar = [];
        let toplam = 0;

        for (let i = 0; i < arr.length; i += pkt) {
            const son = Math.min(i + pkt, arr.length);
            if (son - i > 2) {
                const p = arr.subarray(i + 2, son);
                parcalar.push(p);
                toplam += p.length;
            }
        }

        const out = new Uint8Array(toplam);
        let o = 0;
        for (const p of parcalar) { out.set(p, o); o += p.length; }
        return out;
    }

    /* ===================================================================
       Port
       =================================================================== */

    class UsbSerialPort {
        constructor(device) {
            this.device = device;
            this.readable = null;
            this.writable = null;

            this._info = null;
            this._driver = 'raw';
            this._claimed = [];
            this._closing = false;
        }

        /** Web Serial'daki SerialPort.getInfo() karşılığı. */
        getInfo() {
            return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId };
        }

        get driver() { return this._driver; }

        /* ---- Kontrol transferi kısayolları ---- */

        _vOut(request, value, index, data) {
            return this.device.controlTransferOut(
                { requestType: 'vendor', recipient: 'device', request, value, index }, data);
        }

        _vIn(request, value, index, len) {
            return this.device.controlTransferIn(
                { requestType: 'vendor', recipient: 'device', request, value, index }, len);
        }

        _vIfaceOut(request, value, index, data) {
            return this.device.controlTransferOut(
                { requestType: 'vendor', recipient: 'interface', request, value, index }, data);
        }

        _cOut(request, value, index, data) {
            return this.device.controlTransferOut(
                { requestType: 'class', recipient: 'interface', request, value, index }, data);
        }

        /* ---- Açma ---- */

        async open(opts) {
            const baud = (opts && opts.baudRate) || 115200;
            const dev = this.device;

            if (!dev.opened) await dev.open();
            if (!dev.configuration) await dev.selectConfiguration(1);

            const info = scanInterfaces(dev);
            if (!info.data)
                throw new Error('Bu USB cihazında bulk veri arayüzü yok — seri köprü değil.');

            this._info = info;
            this._driver = pickDriver(dev, info);
            this._closing = false;
            this._claimed = [];

            // CDC'de kontrol arayüzü de bizim olmalı, yoksa SET_LINE_CODING reddedilir
            const alinacak = this._driver === 'cdc' && info.ctrl !== null && info.ctrl !== info.data.num
                ? [info.ctrl, info.data.num]
                : [info.data.num];

            for (const n of alinacak) {
                try {
                    await dev.claimInterface(n);
                    this._claimed.push(n);
                } catch (e) {
                    // Kontrol arayüzünü işletim sistemi tutuyor olabilir; veri
                    // arayüzü alınabiliyorsa yola devam edilir.
                    if (n === info.data.num)
                        throw new Error(`Arayüz ${n} alınamadı: ${e.message}`);
                }
            }

            if (info.data.alt !== 0)
                await dev.selectAlternateInterface(info.data.num, info.data.alt);

            await this._configure(baud);
            this._buildStreams();
        }

        async _configure(baud) {
            const info = this._info;
            const iface = info.data.num;

            if (this._driver === 'ch340') {
                await this._vIn(0x5F, 0, 0, 2);            // sürüm sorgusu
                await this._vOut(0xA1, 0, 0);              // seri init
                await this._ch340Baud(baud);
                await this._vIn(0x95, 0x2518, 0, 2);
                await this._vOut(0x9A, 0x2518, 0x0050);    // LCR: 8N1
                await this._vIn(0x95, 0x0706, 0, 2);       // durum
                await this._vOut(0xA1, 0x501F, 0xD90A);
                await this._ch340Baud(baud);               // init sonrası tazele
                await this._vOut(0xA4, (~0x60) & 0xFF, 0); // DTR + RTS
                return;
            }

            if (this._driver === 'cp210x') {
                await this._vIfaceOut(0x00, 0x0001, iface); // IFC_ENABLE
                const b = new Uint8Array(4);
                new DataView(b.buffer).setUint32(0, baud, true);
                await this._vIfaceOut(0x1E, 0, iface, b);   // SET_BAUDRATE
                await this._vIfaceOut(0x03, 0x0800, iface); // 8N1
                await this._vIfaceOut(0x07, 0x0303, iface); // MHS: DTR + RTS
                return;
            }

            if (this._driver === 'ftdi') {
                const ch = iface + 1;
                await this._vOut(0x00, 0x0000, ch);         // RESET
                const d = ftdiDivisor(baud);
                await this._vOut(0x03, d.value, (d.index << 8) | ch);
                await this._vOut(0x04, 0x0008, ch);         // 8N1
                await this._vOut(0x01, 0x0303, ch);         // DTR + RTS
                return;
            }

            if (this._driver === 'cdc') {
                const ctrl = info.ctrl !== null ? info.ctrl : iface;
                const b = new Uint8Array(7);
                const dv = new DataView(b.buffer);
                dv.setUint32(0, baud, true);
                b[4] = 0; // 1 stop bit
                b[5] = 0; // parity yok
                b[6] = 8; // 8 veri biti
                await this._cOut(0x20, 0, ctrl, b);  // SET_LINE_CODING
                await this._cOut(0x22, 0x0003, ctrl); // DTR + RTS
            }
            // 'raw': çipi tanımadık, baud'a dokunmuyoruz
        }

        async _ch340Baud(baud) {
            const d = ch340Divisor(baud);
            await this._vOut(0x9A, 0x1312, d.a);
            await this._vOut(0x9A, 0x0F2C, d.b);
        }

        /* ---- Akışlar ---- */

        _buildStreams() {
            const info = this._info.data;
            const dev = this.device;
            const ftdi = this._driver === 'ftdi';

            this.readable = new ReadableStream({
                pull: async ctrl => {
                    if (this._closing) { try { ctrl.close(); } catch (e) {} return; }

                    try {
                        const r = await dev.transferIn(info.epIn, info.pktIn * 4);

                        if (r.status === 'stall') {
                            await dev.clearHalt('in', info.epIn);
                            return;
                        }
                        if (!r.data || !r.data.byteLength) return;

                        let arr = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
                        if (ftdi) arr = stripFtdi(arr, info.pktIn);
                        if (arr.length) ctrl.enqueue(arr);
                    } catch (e) {
                        // Port kapanırken transferIn reddedilir; bu normal
                        if (this._closing) { try { ctrl.close(); } catch (e2) {} }
                        else ctrl.error(e);
                    }
                },
                cancel: () => { this._closing = true; }
            });

            this.writable = new WritableStream({
                write: chunk => dev.transferOut(info.epOut, chunk).then(r => {
                    if (r.status === 'stall') return dev.clearHalt('out', info.epOut);
                })
            });
        }

        /* ---- Sinyaller ---- */

        async setSignals(s) {
            const dtr = !!(s && s.dataTerminalReady);
            const rts = !!(s && s.requestToSend);
            const info = this._info;
            if (!info) throw new Error('Port kapalı');

            switch (this._driver) {
                case 'ch340': {
                    const ctl = (dtr ? 0x20 : 0) | (rts ? 0x40 : 0);
                    return this._vOut(0xA4, (~ctl) & 0xFF, 0);
                }
                case 'cp210x':
                    return this._vIfaceOut(0x07, 0x0300 | (dtr ? 1 : 0) | (rts ? 2 : 0), info.data.num);
                case 'ftdi': {
                    const ch = info.data.num + 1;
                    await this._vOut(0x01, dtr ? 0x0101 : 0x0100, ch);
                    return this._vOut(0x01, rts ? 0x0202 : 0x0200, ch);
                }
                case 'cdc': {
                    const ctrl = info.ctrl !== null ? info.ctrl : info.data.num;
                    return this._cOut(0x22, (dtr ? 1 : 0) | (rts ? 2 : 0), ctrl);
                }
                default:
                    throw new Error('Bu çipte sinyal denetimi yok');
            }
        }

        /* ---- Kapatma ---- */

        async close() {
            this._closing = true;

            try {
                if (this.readable && !this.readable.locked) await this.readable.cancel();
            } catch (e) {}
            try {
                if (this.writable && !this.writable.locked) await this.writable.abort();
            } catch (e) {}

            for (const n of this._claimed) {
                try { await this.device.releaseInterface(n); } catch (e) {}
            }
            this._claimed = [];

            try { if (this.device.opened) await this.device.close(); } catch (e) {}

            this.readable = null;
            this.writable = null;
            this._info = null;
        }
    }

    /* ===================================================================
       Modül yüzeyi — navigator.serial'ın karşılığı
       =================================================================== */

    const cache = new WeakMap(); // aynı USBDevice hep aynı port nesnesini versin

    function wrap(device) {
        let p = cache.get(device);
        if (!p) { p = new UsbSerialPort(device); cache.set(device, p); }
        return p;
    }

    return {
        isSupported() {
            return typeof navigator !== 'undefined' && !!navigator.usb;
        },

        get unsupportedReason() {
            if (typeof navigator === 'undefined') return 'Tarayıcı ortamı yok.';
            if (typeof window !== 'undefined' && !window.isSecureContext)
                return 'Sayfa güvenli bağlamda değil. WebUSB için https:// şart.';
            if (!navigator.usb)
                return 'Bu tarayıcı WebUSB desteklemiyor. Android\'de Chrome/Edge kullan; iOS\'ta hiçbir tarayıcı desteklemiyor.';
            return null;
        },

        /** İzin verilmiş USB cihazlarını port olarak döndür. */
        async getPorts() {
            if (!navigator.usb) return [];
            const cihazlar = await navigator.usb.getDevices();
            return cihazlar.map(wrap);
        },

        /**
         * Kullanıcıya cihaz seçtir (kullanıcı hareketi içinden çağrılmalı).
         * Varsayılan filtresizdir: VID filtresi tanımadığı köprüleri listeden
         * düşürüp "hiçbir cihaz yok" izlenimi veriyordu. Çip tanıma zaten
         * seçimden sonra descriptor'dan yapılıyor.
         * @param {{filtered?: boolean}} [opts] - filtered:true ise bilinen VID'lere daraltır
         */
        async requestPort(opts) {
            const filters = (opts && opts.filtered) ? FILTERS : [];
            const d = await navigator.usb.requestDevice({ filters });
            return wrap(d);
        },

        target: typeof navigator !== 'undefined' ? navigator.usb : null,

        /**
         * Ortam ve görünen cihaz dökümü. Liste boş geldiğinde nerede takıldığını
         * ayırt etmek için: tarayıcı mı desteklemiyor, Android mi cihazı hiç
         * görmüyor, yoksa filtre mi tutmuyor.
         */
        async diagnose() {
            const nav = typeof navigator !== 'undefined' ? navigator : {};
            const r = {
                secureContext: typeof window !== 'undefined' ? !!window.isSecureContext : null,
                protocol: typeof location !== 'undefined' ? location.protocol : '?',
                userAgent: nav.userAgent || '?',
                hasSerial: 'serial' in nav,
                hasUsb: !!nav.usb,
                granted: [],
                error: null
            };

            if (!nav.usb) return r;

            try {
                const cihazlar = await nav.usb.getDevices();
                r.granted = cihazlar.map(d => ({
                    vid: '0x' + d.vendorId.toString(16).padStart(4, '0'),
                    pid: '0x' + d.productId.toString(16).padStart(4, '0'),
                    name: d.productName || '(isimsiz)',
                    maker: d.manufacturerName || '(bilinmiyor)',
                    deviceClass: d.deviceClass
                }));
            } catch (e) {
                r.error = e.message;
            }
            return r;
        },

        UsbSerialPort,
        FILTERS
    };
});
