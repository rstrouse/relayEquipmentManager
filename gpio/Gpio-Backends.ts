import * as fs from "fs";

import { GpioPin } from "../boards/Controller";
import { logger } from "../logger/Logger";

export interface BackendContext {
    controllerType: string;
    pinouts: any;
}

export interface BackendPinAddress {
    gpio: number;
    chipRegex?: string;
    source: string;
}

export interface GpioBackend {
    readonly id: string;
    readonly displayName: string;
    readonly usesSysfs: boolean;
    isAccessible(): boolean;
    resolveAddress(pinDef: GpioPin, pinout: any, context: BackendContext): BackendPinAddress;
    createGpio(address: BackendPinAddress, direction: string, edge: string, options: any): any;
}

export interface GpioPlatformInfo {
    platform: string;
    isLinux: boolean;
    isRaspberryPi: boolean;
    osInfo: string | null;
    osCodename: string | null;
    sysfsAvailable: boolean;
    sysfsWritable: boolean;
    hasGpioCharacterDevice: boolean;
    onoffAccessible: boolean;
    libgpiodAccessible: boolean;
}

export interface GpioBackendSelection {
    backend: GpioBackend | null;
    reason: string;
    platform: GpioPlatformInfo;
    noReconfigureDirection?: boolean;
}

class MockGpioPin {
    private _opts: any;
    private _pinId: number;
    private _direction: string;
    private _edge: string;
    private _value: number = 0;
    private _watches: ((err: any, value: number) => void)[] = [];
    private _isExported = true;
    constructor(pinId: number, direction: string, edge?: string, options?: any) {
        this._pinId = pinId;
        switch (direction) {
            case "high": this._value = 1; this._direction = "out"; break;
            case "low": this._value = 0; this._direction = "out"; break;
            default: this._direction = direction; this._value = 0; break;
        }
        this._edge = edge;
        this._opts = Object.assign({ activeLow: false, debounceTimeout: 0, reconfigureDirection: true }, options || {});
    }
    public read(callback?: (err: any, value: number) => void): any {
        if (typeof callback !== "undefined") return callback(null, this._value);
        return Promise.resolve(this._value);
    }
    public readSync(): number { return this._value; }
    public write(val: number, callback?: (err: any, value: number) => void): any {
        if (this._direction === "in") {
            const err = new Error(`EPERM: GPIO #${this._pinId} write not permitted on input.`);
            if (typeof callback !== "undefined") return callback(err, this._value);
            return Promise.reject(err);
        }
        this.setValueInternal(val);
        if (typeof callback !== "undefined") return callback(null, this._value);
        return Promise.resolve(this._value);
    }
    public writeSync(val: number): any {
        if (this._direction === "in") return Promise.reject(new Error(`EPERM: GPIO #${this._pinId} write not permitted.`));
        this.setValueInternal(val);
        return Promise.resolve(val);
    }
    public watch(callback: (err: any, value: number) => void) { this._watches.push(callback); }
    public unwatch(callback?: (err: any, value: number) => void) {
        if (typeof callback === "undefined") this._watches.length = 0;
        else {
            for (let i = this._watches.length - 1; i >= 0; i--) if (this._watches[i] === callback) this._watches.splice(i, 1);
        }
    }
    public unwatchAll() { this._watches.length = 0; }
    public edge(): string { return this._edge; }
    public setEdge(edge: string) { this._edge = edge; }
    public activeLow(): boolean { return !!this._opts.activeLow; }
    public setActiveLow(activeLow: boolean) { this._opts.activeLow = activeLow; }
    public direction(): string { return this._direction; }
    public unexport() { this._isExported = false; }
    private setValueInternal(val: number) {
        const oldVal = this._value;
        this._value = val;
        if (oldVal !== val) {
            const fire = (this._edge === "both") ||
                (this._edge === "rising" && val === 1) ||
                (this._edge === "falling" && val === 0);
            if (fire) {
                for (let i = 0; i < this._watches.length; i++) {
                    try { this._watches[i](null, val); } catch (e) { /* swallow */ }
                }
            }
        }
    }
}

class MockBackend implements GpioBackend {
    public readonly id = "mock";
    public readonly displayName = "mock (no hardware)";
    public readonly usesSysfs = false;
    public isAccessible(): boolean { return true; }
    public resolveAddress(pinDef: GpioPin, pinout: any, context: BackendContext): BackendPinAddress {
        return { gpio: Number(pinout?.gpioId), source: "mock" };
    }
    public createGpio(address: BackendPinAddress, direction: string, edge: string, options: any): any {
        return new MockGpioPin(address.gpio, direction, edge, options);
    }
}

class SysfsOnOffBackend implements GpioBackend {
    public readonly id = "sysfs-onoff";
    public readonly displayName = "onoff (sysfs)";
    public readonly usesSysfs = true;
    constructor(private gp: any) { }
    public isAccessible(): boolean {
        return typeof this.gp !== "undefined" && this.gp !== null && this.gp.accessible === true;
    }
    public resolveAddress(pinDef: GpioPin, pinout: any, context: BackendContext): BackendPinAddress {
        const gpioId = Number(pinout?.gpioId);
        const declaredBase = Number(context?.pinouts?.gpioBackends?.sysfs?.base);
        if (!Number.isInteger(gpioId) || !Number.isInteger(declaredBase) || declaredBase <= 0 || gpioId < declaredBase) {
            return { gpio: gpioId, source: "pinout.gpioId" };
        }
        // The pinout bakes in a kernel-specific sysfs base (e.g. 600 on Pi 5) that moves between kernel
        // releases. Rebase the BCM offset onto the base the running kernel actually reports.
        const chip = findSysfsGpioChip(context);
        if (!chip || chip.base === declaredBase) return { gpio: gpioId, source: "pinout.gpioId" };
        return {
            gpio: chip.base + (gpioId - declaredBase),
            source: `sysfs ${chip.name} (${chip.label}) base ${chip.base}`
        };
    }
    public createGpio(address: BackendPinAddress, direction: string, edge: string, options: any): any {
        try {
            return new this.gp(address.gpio, direction, edge, options);
        } catch (err) {
            // On Pi 5 (pinctrl-rp1) the edge write can fail with EINVAL right after a fresh export. The line is left
            // exported, so a retry takes onoff's previously-exported path, which swallows errors; verify edge ourselves.
            if (err?.code !== "EINVAL" || !fs.existsSync(`/sys/class/gpio/gpio${address.gpio}`)) throw err;
            logger.warn(`GPIO line ${address.gpio} rejected configuration right after export (${err.message}); retrying.`);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
            let gpio: any;
            try {
                gpio = new this.gp(address.gpio, direction, edge, options);
                if (edge && direction === "in") {
                    const actual = fs.readFileSync(`/sys/class/gpio/gpio${address.gpio}/edge`, "utf8").trim();
                    if (actual !== edge) throw new Error(`edge is '${actual}' after retry, expected '${edge}'`);
                }
                return gpio;
            } catch (retryErr) {
                try { if (gpio && typeof gpio.unexport === "function") gpio.unexport(); else fs.writeFileSync("/sys/class/gpio/unexport", `${address.gpio}`); } catch (e) { /* best effort */ }
                throw retryErr;
            }
        }
    }
}

class LibgpiodOnOffBackend implements GpioBackend {
    public readonly id = "libgpiod-onoff";
    public readonly displayName = "@bratbit/onoff (libgpiod)";
    public readonly usesSysfs = false;
    constructor(private gp: any) { }
    public isAccessible(): boolean {
        return typeof this.gp !== "undefined" && this.gp !== null && detectGpioCharacterDevice();
    }
    private getSysfsBase(context: BackendContext): number {
        const declaredBase = Number(context?.pinouts?.gpioBackends?.sysfs?.base);
        if (Number.isInteger(declaredBase) && declaredBase >= 0) return declaredBase;
        switch (context.controllerType) {
            case "raspi-bookworm":
                return 512;
            case "raspi-5":
                return 600;
            default:
                return 0;
        }
    }
    private configureChipRegex(pinDef: GpioPin, pinout: any, context: BackendContext): string | undefined {
        let regex = pinout?.chipRegex || context?.pinouts?.gpioBackends?.libgpiod?.chipRegex;
        if (typeof regex !== "string" || regex.length === 0) {
            if (context.controllerType === "raspi-5") regex = "pinctrl-rp1";
            else if (context.controllerType.startsWith("raspi")) regex = "pinctrl-bcm";
        }
        if (typeof regex === "string" && regex.length > 0 && typeof this.gp.setChipRegex === "function") {
            this.gp.setChipRegex(regex);
            return regex;
        }
    }
    private resolveLineOffset(pinDef: GpioPin, pinout: any, context: BackendContext): number {
        if (Number.isInteger(pinout?.lineOffset)) return Number(pinout.lineOffset);
        if (Number.isInteger(pinout?.bcmId)) return Number(pinout.bcmId);
        if (typeof pinout?.name === "string") {
            const match = pinout.name.match(/BCM\s+(\d+)/i);
            if (match) return parseInt(match[1], 10);
        }
        const gpioId = Number(pinout?.gpioId);
        if (!Number.isInteger(gpioId) || gpioId < 0) {
            throw new Error(`Invalid GPIO mapping for pin ${pinDef.headerId}-${pinDef.id}`);
        }
        const base = this.getSysfsBase(context);
        if (gpioId >= base) return gpioId - base;
        return gpioId;
    }
    public resolveAddress(pinDef: GpioPin, pinout: any, context: BackendContext): BackendPinAddress {
        const chipRegex = this.configureChipRegex(pinDef, pinout, context);
        const lineOffset = this.resolveLineOffset(pinDef, pinout, context);
        return {
            gpio: lineOffset,
            chipRegex: chipRegex,
            source: Number(pinout?.gpioId) === lineOffset ? "pinout.gpioId" : "pinout.lineOffset"
        };
    }
    public createGpio(address: BackendPinAddress, direction: string, edge: string, options: any): any {
        return new this.gp(address.gpio, direction, edge, options);
    }
}

export interface SysfsGpioChip {
    name: string;
    base: number;
    ngpio: number;
    label: string;
}

let sysfsChipCache: SysfsGpioChip[] | null = null;

export function listSysfsGpioChips(): SysfsGpioChip[] {
    if (sysfsChipCache) return sysfsChipCache;
    const chips: SysfsGpioChip[] = [];
    try {
        const root = "/sys/class/gpio";
        if (fs.existsSync(root)) {
            for (const name of fs.readdirSync(root)) {
                if (!name.startsWith("gpiochip")) continue;
                try {
                    const read = (f: string) => fs.readFileSync(`${root}/${name}/${f}`, "utf8").trim();
                    const base = parseInt(read("base"), 10);
                    const ngpio = parseInt(read("ngpio"), 10);
                    if (Number.isInteger(base) && Number.isInteger(ngpio)) chips.push({ name, base, ngpio, label: read("label") });
                } catch (err) { /* skip unreadable chip */ }
            }
        }
    } catch (err) { /* sysfs unavailable */ }
    sysfsChipCache = chips;
    return chips;
}

function findSysfsGpioChip(context: BackendContext): SysfsGpioChip | undefined {
    const chips = listSysfsGpioChips();
    if (chips.length === 0) return undefined;
    let regex: string = context?.pinouts?.gpioBackends?.libgpiod?.chipRegex;
    if (typeof regex !== "string" || regex.length === 0) {
        if (context?.controllerType === "raspi-5") regex = "pinctrl-rp1";
        else if (context?.controllerType?.startsWith("raspi")) regex = "pinctrl-bcm";
    }
    if (typeof regex === "string" && regex.length > 0) {
        try {
            const rx = new RegExp(regex, "i");
            const match = chips.find(c => rx.test(c.label));
            if (match) return match;
        } catch (err) { /* bad regex in pinout; fall through */ }
    }
    // No label match: the header GPIO controller is the chip with the most lines.
    return chips.reduce((a, b) => (b.ngpio > a.ngpio ? b : a));
}

// Reports how far a sysfs line got (exported? direction/edge values?) so an opaque EINVAL can be pinned to export, direction or edge.
export function describeSysfsLine(line: number): string {
    const dir = `/sys/class/gpio/gpio${line}`;
    try {
        if (!fs.existsSync(dir)) return `not exported (${dir} missing)`;
        const read = (f: string) => { try { return fs.readFileSync(`${dir}/${f}`, "utf8").trim(); } catch (err) { return `unreadable (${err.code || err.message})`; } };
        return `exported; direction=${read("direction")} edge=${read("edge")} value=${read("value")} active_low=${read("active_low")}`;
    } catch (err) {
        return `unknown (${err.message})`;
    }
}

function detectGpioCharacterDevice(): boolean {
    try {
        if (!fs.existsSync("/dev")) return false;
        const entries = fs.readdirSync("/dev");
        return entries.some(elem => elem.startsWith("gpiochip"));
    } catch (err) {
        return false;
    }
}

function readOsReleaseValue(key: string): string | null {
    try {
        if (!fs.existsSync("/etc/os-release")) return null;
        const data = fs.readFileSync("/etc/os-release", "utf8");
        const rgx = new RegExp(`^${key}=(.+)$`, "m");
        const match = data.match(rgx);
        if (!match || !match[1]) return null;
        return match[1].trim().replace(/^"/, "").replace(/"$/, "");
    } catch (err) {
        return null;
    }
}

function detectRaspberryPi(): boolean {
    try {
        if (!fs.existsSync("/proc/device-tree/model")) return false;
        const model = fs.readFileSync("/proc/device-tree/model", "utf8").trim();
        return model.includes("Raspberry Pi");
    } catch (err) {
        return false;
    }
}

function isPi5(): boolean {
    try {
        if (!fs.existsSync("/proc/device-tree/model")) return false;
        const model = fs.readFileSync("/proc/device-tree/model", "utf8").trim();
        return /Raspberry Pi 5/i.test(model);
    } catch (err) {
        return false;
    }
}

function safeLoadOnOff(): any {
    try {
        return require("onoff").Gpio;
    } catch (err) {
        return null;
    }
}

function safeLoadBratbitOnOff(): any {
    try {
        return require("@bratbit/onoff").Gpio;
    } catch (err) {
        return null;
    }
}

function createSysfsBackend(): GpioBackend | null {
    const gp = safeLoadOnOff();
    if (!gp) return null;
    return new SysfsOnOffBackend(gp);
}

function createLibgpiodBackend(): GpioBackend | null {
    const gp = safeLoadBratbitOnOff();
    if (!gp) return null;
    return new LibgpiodOnOffBackend(gp);
}

export function getGpioPlatformInfo(): GpioPlatformInfo {
    const onoff = safeLoadOnOff();
    const libgpiod = safeLoadBratbitOnOff();
    let sysfsWritable = false;
    try {
        fs.accessSync("/sys/class/gpio/export", fs.constants.W_OK);
        sysfsWritable = true;
    } catch (err) {
        sysfsWritable = false;
    }
    return {
        platform: process.platform,
        isLinux: process.platform === "linux",
        isRaspberryPi: detectRaspberryPi(),
        osInfo: readOsReleaseValue("PRETTY_NAME"),
        osCodename: readOsReleaseValue("VERSION_CODENAME"),
        sysfsAvailable: fs.existsSync("/sys/class/gpio"),
        sysfsWritable: sysfsWritable,
        hasGpioCharacterDevice: detectGpioCharacterDevice(),
        onoffAccessible: !!(onoff && onoff.accessible),
        libgpiodAccessible: !!(libgpiod && detectGpioCharacterDevice())
    };
}

export function selectGpioBackend(info?: GpioPlatformInfo): GpioBackendSelection {
    const platform = info || getGpioPlatformInfo();
    const requested = (process.env.REM_GPIO_BACKEND || "").trim().toLowerCase();
    const sysfsBackend = createSysfsBackend();
    const libgpiodBackend = createLibgpiodBackend();
    const mockBackend = new MockBackend();
    if (requested === "mock") {
        return { backend: mockBackend, reason: "Forced by REM_GPIO_BACKEND=mock", platform };
    }
    if (requested === "sysfs-onoff") {
        if (sysfsBackend && platform.sysfsWritable && sysfsBackend.isAccessible()) {
            return { backend: sysfsBackend, reason: "Forced by REM_GPIO_BACKEND=sysfs-onoff", platform };
        }
        return { backend: null, reason: "REM_GPIO_BACKEND requested sysfs-onoff but sysfs is unavailable", platform };
    }
    if (requested === "libgpiod-onoff") {
        if (libgpiodBackend && libgpiodBackend.isAccessible()) {
            return { backend: libgpiodBackend, reason: "Forced by REM_GPIO_BACKEND=libgpiod-onoff", platform };
        }
        return { backend: null, reason: "REM_GPIO_BACKEND requested libgpiod-onoff but backend is unavailable", platform };
    }
    if (platform.osCodename === "trixie") {
        // Trixie's libgpiod has a reconfigure assertion bug (gpiod_line_request_reconfigure_lines)
        // that crashes the process on ALL Raspberry Pi models (Pi3B+, Pi4B, Pi5), not just Pi5/RP1.
        if (platform.isRaspberryPi) {
            if (sysfsBackend && platform.sysfsWritable && sysfsBackend.isAccessible()) {
                return { backend: sysfsBackend, reason: "Trixie on Raspberry Pi detected; using sysfs to avoid libgpiod reconfigure crash", platform };
            }
            // sysfs unavailable on Trixie — use libgpiod but disable reconfigureDirection to avoid assertion crash
            if (libgpiodBackend && libgpiodBackend.isAccessible()) {
                return { backend: libgpiodBackend, reason: "Trixie on Raspberry Pi; using libgpiod with reconfigure workaround (sysfs unavailable)", platform, noReconfigureDirection: true };
            }
            return { backend: null, reason: "Trixie on Raspberry Pi: no safe GPIO backend available. Install @bratbit/onoff.", platform };
        }
        if (libgpiodBackend && libgpiodBackend.isAccessible()) {
            return { backend: libgpiodBackend, reason: "Trixie detected (non-Pi); selected libgpiod backend", platform };
        }
        return { backend: null, reason: "Trixie detected but no libgpiod backend is available. Install @bratbit/onoff.", platform };
    }
    if (sysfsBackend && platform.sysfsWritable && sysfsBackend.isAccessible()) {
        return { backend: sysfsBackend, reason: "Selected sysfs backend", platform };
    }
    if (libgpiodBackend && libgpiodBackend.isAccessible()) {
        return { backend: libgpiodBackend, reason: "Selected libgpiod backend because sysfs backend is unavailable", platform };
    }
    if (!platform.isLinux || !platform.isRaspberryPi) {
        return { backend: mockBackend, reason: `No GPIO hardware detected on ${platform.platform}; using mock backend`, platform };
    }
    return { backend: mockBackend, reason: "No compatible GPIO backend detected; falling back to mock backend", platform };
}
