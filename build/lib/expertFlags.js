"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ExpertFlags = void 0;
exports.fingerprint = fingerprint;
exports.groupObjects = groupObjects;
exports.usedStateIds = usedStateIds;
exports.isRarelyUsed = isRarelyUsed;
exports.expertChanges = expertChanges;
/*
 * A state gets `common.expert`, so admin shows it only in expert mode, if it is rarely needed (see {@link RARELY_USED})
 * and the type-detector does not use it for a device. All other states have no `common.expert`. A state the user has
 * set `common.expert` to `false` for stays visible.
 *
 * That the type-detector does not use a state is not enough to hide it (#670): it finds every device type only once
 * per channel, so it leaves out e.g. all relays but one, the second temperature sensor or the energy counters.
 *
 * The detection runs for every channel, device or folder that holds states, and sees the whole device: the
 * type-detector looks for indicators such as UNREACH, LOWBAT or RSSI in the device of a detected channel.
 */
const type_detector_1 = __importStar(require("@iobroker/type-detector"));
/**
 * Detected types that do not count as a use. `info` takes every state no other type took: its main state has no
 * role filter, so with it counted no state would ever be "unused".
 */
const NOT_A_USE = [type_detector_1.Types.info, type_detector_1.Types.unknown];
/**
 * States hardly anyone needs: internals of the firmware, details of the network, and commands and settings that can
 * cut off or damage the device. A state that is not listed is always visible, so in doubt do not add it.
 *
 * The names are the ones of {@link stateName}: the same with and without "Create object tree".
 */
const RARELY_USED = [
    // info.deviceManager: the channel between dm-utils and the GUI of the device manager, hidden by dm-utils itself
    /^deviceManager$/,
    // internals of the firmware in every STATE telegram; "Uptime" is the readable form of "UptimeSec"
    /^(Heap|LoadAvg|MqttCount|Sleep|SleepMode|UptimeSec|LedTable)$/,
    /^Berry_(HeapUsed|Objects)$/,
    // time of the telegram, the same as the timestamp of the states
    /^Time$/,
    // SSId, RSSI and Signal stay visible
    /^Wifi_(AP|BSSId|Channel|Mode|LinkCount|Downtime)$/,
    // Module, Version, Hardware, Hostname, IPAddress, Mac and RestartReason stay visible
    /^INFO_(BuildDateTime|Core|SDK|CpuFrequency|Gateway|Subnetmask|DNSServer\d|IP6Global|IP6Local)$/,
    /^INFO_(HTTP_API|Webserver|WifiConfig|WifiPower)$/,
    // any command, and the ones that restart, reset or flash the device
    /^(Backlog|Restart|Reset|Upgrade|OtaUrl)$/,
    // credentials and settings that can cut off the device, from the answers to commands (stat/RESULT)
    /^(Mqtt(Host|Port|User|Password|Client)|WebPassword|Password\d?|SSId\d|SetOption\d+|GPIO\d+)$/,
];
/** The check runs X ms after the first change of objects, so a burst of new objects is one run */
const CHECK_DELAY_MS = 5_000;
/**
 * The attributes of an object the type-detector looks at. A change of another one - a name, the expert flag
 * itself - needs no new check.
 *
 * @param obj the object
 */
function fingerprint(obj) {
    const common = (obj.common || {});
    return JSON.stringify([
        obj.type,
        common.role,
        common.type,
        common.read,
        common.write,
        common.unit,
        common.min,
        common.max,
        !!common.states,
    ]);
}
/**
 * The ID of the object a state belongs to: its nearest ancestor that exists. A state can sit below a path without
 * objects, like `INFO` in `sonoff.0.DVES_123456.INFO.Module`.
 *
 * @param id full ID of the state
 * @param objects the objects to look in
 * @returns undefined for a state at the top of the instance, e.g. `sonoff.0.someState`
 */
function containerOf(id, objects) {
    const parts = id.split('.');
    // `adapter.instance.<object>` is the shortest ID of an object of the instance
    for (let length = parts.length - 1; length > 2; length--) {
        const parent = parts.slice(0, length).join('.');
        if (objects[parent] && objects[parent].type !== 'state') {
            return parent;
        }
    }
    return undefined;
}
/**
 * Splits the objects of an instance into the groups detected together: a device with all objects below it, else
 * everything below the same object at the top of the instance (a channel, folder or state).
 *
 * @param objects all objects of the instance, keyed by their full ID
 * @param namespace the namespace of the instance, e.g. `sonoff.0`
 * @returns the objects of every group, keyed by the ID of the group
 */
function groupObjects(objects, namespace) {
    const groups = new Map();
    const prefix = `${namespace}.`;
    for (const [id, obj] of Object.entries(objects)) {
        if (!obj || !id.startsWith(prefix)) {
            continue;
        }
        const parts = id.split('.');
        // the outermost device above or at the object, a BLE device in a folder for example
        let key = parts.slice(0, 3).join('.');
        for (let length = 3; length <= parts.length; length++) {
            const ancestor = parts.slice(0, length).join('.');
            if (objects[ancestor]?.type === 'device') {
                key = ancestor;
                break;
            }
        }
        let group = groups.get(key);
        if (!group) {
            group = {};
            groups.set(key, group);
        }
        group[id] = obj;
    }
    return groups;
}
/**
 * The IDs of the states the type-detector uses in one group
 *
 * @param objects the objects of the group (see {@link groupObjects}), keyed by their full ID
 */
function usedStateIds(objects) {
    const containers = new Map();
    for (const [id, obj] of Object.entries(objects)) {
        if (obj.type !== 'state') {
            continue;
        }
        const container = containerOf(id, objects);
        if (container) {
            const states = containers.get(container) || [];
            states.push(id);
            containers.set(container, states);
        }
    }
    const keys = Object.keys(objects).sort();
    // A detector caches its results per ID and the function enums of the first objects it saw, so it lives for
    // one group only
    const detector = new type_detector_1.default();
    const used = new Set();
    for (const [container, states] of containers) {
        let detect;
        if (objects[container].type === 'channel') {
            // the channel with the device around it, for the indicators of the device
            detect = { objects, keys };
        }
        else {
            // the states directly in a device or folder: the type-detector would take everything below it
            const own = { [container]: objects[container] };
            states.forEach(id => (own[id] = objects[id]));
            detect = { objects: own, keys: Object.keys(own).sort() };
        }
        const controls = detector.detect({
            objects: detect.objects,
            id: container,
            _keysOptional: detect.keys,
            _keysOptionalSorted: true,
            _usedIdsOptional: [],
        });
        for (const control of controls || []) {
            if (NOT_A_USE.includes(control.type)) {
                continue;
            }
            for (const state of control.states) {
                if (state.id) {
                    used.add(state.id);
                }
            }
        }
    }
    return used;
}
/**
 * The name of a state within its device, without the telegram it came with: "Wifi_Channel" for
 * `sonoff.0.dev.Wifi_Channel` and `sonoff.0.dev.STATE.Wifi.Channel`. Only INFO stays in the name: "INFO_Version" for
 * `sonoff.0.dev.INFO.Version` and `sonoff.0.dev.INFO.Info1_Version`.
 *
 * @param id full ID of the state
 */
function stateName(id) {
    return id
        .split('.')
        .slice(3)
        .join('_')
        .replace(/^(STATE|SENSOR|RESULT|ENERGY|MARGINS|SWITCH|WAKEUP)_/, '')
        .replace(/^INFO_Info\d_/, 'INFO_');
}
/**
 * Is it a state that hardly anyone needs?
 *
 * @param id full ID of the state
 */
function isRarelyUsed(id) {
    const name = stateName(id);
    return RARELY_USED.some(pattern => pattern.test(name));
}
/**
 * The states of one group whose `common.expert` is wrong: missing at a rarely needed state the type-detector does not
 * use, or set at another one. `false` is the choice of the user and never changed
 *
 * @param objects the objects of the group (see {@link groupObjects}), keyed by their full ID
 */
function expertChanges(objects) {
    const used = usedStateIds(objects);
    const changes = [];
    for (const [id, obj] of Object.entries(objects)) {
        if (obj.type !== 'state') {
            continue;
        }
        const expert = isRarelyUsed(id) && !used.has(id);
        // the type allows only `true`, but a user can enter `false` in the object editor
        const current = obj.common?.expert;
        if (current !== false && expert !== !!current) {
            changes.push({ id, expert });
        }
    }
    return changes;
}
/**
 * Keeps `common.expert` of the states of an instance up to date (see {@link expertChanges}): checks all of
 * them at start, and again after objects were created, deleted or changed in what the type-detector looks at.
 * Only states whose flag is wrong are written.
 */
class ExpertFlags {
    adapter;
    timer;
    running = false;
    /** Objects changed while the check was running: it runs once more afterwards */
    again = false;
    stopped = false;
    /** ID → {@link fingerprint} of every object, as the last check saw them */
    known = new Map();
    constructor(adapter) {
        this.adapter = adapter;
    }
    /** Checks all states a few seconds from now, if no check is waiting yet */
    schedule() {
        if (this.timer || this.stopped) {
            return;
        }
        // not moved by later calls: objects changing all the time must not put the check off forever
        this.timer = this.adapter.setTimeout(() => {
            this.timer = undefined;
            void this.check();
        }, CHECK_DELAY_MS);
    }
    /**
     * To be called with every change of an object of the instance (the adapter must subscribe to its objects)
     *
     * @param id full ID of the object
     * @param obj the object, null or undefined if it was deleted
     */
    onObjectChange(id, obj) {
        if (!id.startsWith(`${this.adapter.namespace}.`)) {
            return;
        }
        // the same as at the last check, e.g. an `extendObject` that changed nothing, or the expert flag written
        if (this.known.get(id) === (obj ? fingerprint(obj) : undefined)) {
            return;
        }
        this.schedule();
    }
    /** No checks any more, e.g. on unload */
    stop() {
        this.stopped = true;
        if (this.timer) {
            this.adapter.clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
    /** Checks the expert flag of all states of the instance and corrects the wrong ones */
    async check() {
        if (this.running) {
            this.again = true;
            return;
        }
        this.running = true;
        let hidden = 0;
        let shown = 0;
        try {
            const objects = (await this.adapter.getAdapterObjectsAsync());
            this.known.clear();
            for (const [id, obj] of Object.entries(objects)) {
                if (obj) {
                    this.known.set(id, fingerprint(obj));
                }
            }
            for (const group of groupObjects(objects, this.adapter.namespace).values()) {
                for (const { id, expert } of expertChanges(group)) {
                    if (this.stopped) {
                        return;
                    }
                    try {
                        if (expert) {
                            await this.adapter.extendForeignObjectAsync(id, { common: { expert: true } });
                            hidden++;
                        }
                        else {
                            // extendObject cannot remove an attribute
                            const obj = await this.adapter.getForeignObjectAsync(id);
                            if (obj?.common?.expert) {
                                delete obj.common.expert;
                                await this.adapter.setForeignObjectAsync(id, obj);
                                shown++;
                            }
                        }
                    }
                    catch (e) {
                        this.adapter.log.warn(`Cannot update the expert flag of ${id}: ${e.message}`);
                    }
                }
                // a device at a time, the detection of a large installation must not block the events
                await new Promise(resolve => setImmediate(resolve));
            }
        }
        catch (e) {
            this.adapter.log.warn(`Cannot check the expert flag of the states: ${e.message}`);
        }
        finally {
            this.running = false;
        }
        if (hidden || shown) {
            this.adapter.log.info(`Rarely used states are visible in expert mode only: ${hidden} state(s) hidden, ${shown} shown again`);
        }
        if (this.again && !this.stopped) {
            this.again = false;
            this.schedule();
        }
    }
}
exports.ExpertFlags = ExpertFlags;
//# sourceMappingURL=expertFlags.js.map