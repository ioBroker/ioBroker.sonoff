import types, { autoLegacyRoles, autoRoles, legacyRoles } from './datapoints';
import type { SonoffAdapterConfig } from '../types';
import { learnStateTexts, parseOnOff, type StateTexts } from './onOff';
import { ensureParentFolders } from './objectHierarchy';

const hueCalc = true;
export const FORBIDDEN_CHARS = /[\]\\[*,;'"`<>\\?]/g;
const NO_PREFIX = '';

/** A device with a wrong password retries every few seconds: warn about it only once per hour */
export const WARN_INTERVAL = 3_600_000;

/**
 * Escapes control characters, e.g. a 0x00 byte of a corrupted MQTT message, as `\x00`. A text received
 * from a device is written to the log in one line then and does not corrupt the log file.
 *
 * @param text text to be logged
 */
export function escapeControlChars(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\u0000-\u001f\u007f]/g, char => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

/** Name of the state of every device, which sends its text as Tasmota commands with `cmnd/<topic>/Backlog` */
export const BACKLOG = 'Backlog';

/** Telegrams of Tasmota with their own processing and options, they are never additional topics */
const TASMOTA_TELEGRAMS = /^(RESULT|STATE|SENSOR|WAKEUP|SWITCH|INFO|ENERGY|MARGINS|STATUS|LWT)\d*$/;

/**
 * Builds a regular expression from the "additional topics" of the configuration (#281): a list of names
 * separated by commas, `*` matches any text, e.g. "PIR*, Motion". The case is ignored.
 *
 * @param patterns list of the configuration
 * @returns null if the list is empty
 */
export function compileTopicPatterns(patterns: string | undefined): RegExp | null {
    const list = (patterns || '')
        .split(/[,;\s]+/)
        .map(pattern => pattern.trim())
        .filter(pattern => pattern);
    if (!list.length) {
        return null;
    }
    const escaped = list.map(pattern => pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'));
    return new RegExp(`^(${escaped.join('|')})$`, 'i');
}

/**
 * Detects the type of a plain value of an additional topic: "25.4" is a number, "ON" a boolean, the rest
 * a string. Numbers win over the ON/OFF texts, so "1" and "0" are numbers.
 */
export function detectValueType(val: string, stateTexts?: StateTexts): 'number' | 'boolean' | 'string' {
    if (/^-?\d+(\.\d+)?$/.test(val)) {
        return 'number';
    }
    if (parseOnOff(val, stateTexts) !== undefined) {
        return 'boolean';
    }
    return 'string';
}

/**
 * Converts a plain value into the type of its state.
 *
 * @returns undefined if the value does not fit, e.g. "TOGGLE" for a boolean
 */
export function convertValue(
    val: string,
    type: ioBroker.CommonType,
    stateTexts?: StateTexts,
): ioBroker.StateValue | undefined {
    if (type === 'boolean') {
        return parseOnOff(val, stateTexts);
    }
    if (type === 'number') {
        const num = parseFloat(val);
        if (!isNaN(num)) {
            return num;
        }
        const on = parseOnOff(val, stateTexts);
        return on === undefined ? undefined : on ? 1 : 0;
    }
    return val;
}

function toPaddedHexString(num: number, len: number): string {
    if (len === 2) {
        if (num > 255) {
            num = 255;
        }
    }
    const str = num.toString(16);
    if (str.length >= len) {
        return str;
    }
    return '0'.repeat(len - str.length) + str;
}

/**
 * Normalize a color value to hex without "#".
 * Decimal values ("255,0,0", "#255,0,0,10,20") are converted to hex.
 * All other values are returned without "#" and keep their case: Tasmota reports "FF0000",
 * and the state must stay "#FF0000".
 */
export function normalizeColor(val: string): string {
    const str = val.trim().replace(/^#/, '');
    if (/^\d+(\s*,\s*\d+){2,4}$/.test(str)) {
        return str
            .split(',')
            .map(c => toPaddedHexString(Math.max(0, Math.min(255, parseInt(c, 10))), 2))
            .join('');
    }
    return str;
}

export interface MQTTPacket {
    topic: string;
    payload: Buffer | string;
    qos?: 0 | 1 | 2;
    retain?: boolean;
    messageId: number;
}

export interface MQTTPacketStored extends MQTTPacket {
    ts: number;
    cmd: 'pubrel' | 'publish';
    count: number;
}

export interface MQTTClient {
    __secret: string;
    id: string;
    iobId: string;
    cleanSession: boolean;
    _will?: MQTTPacket;
    _messages: MQTTPacketStored[];
    _subsID: { [key: string]: number };
    _subs: { [key: string]: string[] };
    _resendonStart?: ioBroker.Timeout | null;
    _map: { [key: string]: string };
    _fallBackName: string;
    /** True as soon as the information of the device (Status 5 and Status 2) was requested */
    _infoRequested?: boolean;
    /** The client has logged in: only then its messages are processed (built-in server) */
    _accepted?: boolean;
    /** The connection is being closed: no more packets are processed (built-in server) */
    _closing?: boolean;
    /** Setting `modeReadColors` of the device: read the colors from its telegrams */
    _readColors?: boolean;
    /** Texts of the device for ON and OFF, if they differ from the standard (e.g. "AN"/"AUS") */
    _stateTexts?: StateTexts;

    on: (event: string, callback: (args: any) => void) => void;
    connack: (options: { returnCode: number; sessionPresent?: boolean }, cb?: () => void) => void;
    puback: (options: { messageId: number }) => void;
    pubrec: (options: { messageId: number }) => void;
    pubrel: (options: { messageId: number }) => void;
    pubcomp: (options: { messageId: number }) => void;
    unsuback: (options: { messageId: number }) => void;
    suback: (options: { granted: number[]; messageId: number }) => void;
    pingresp: () => void;
    destroy: () => void;
    publish: (packet: MQTTPacket | MQTTPacket[], cb?: () => void) => void;
    stream: {
        remoteAddress: string;
        remotePort: number;
    };
}

export interface Task {
    id: string;
    data: ioBroker.StateObject | ioBroker.ChannelObject;
    storeMap?: boolean;
    setState?: true;
    setValue?: ioBroker.StateValue;
    /** Called after the object was created and `setValue` was written, e.g. to store the value of a plain topic */
    callback?: () => void | Promise<void>;
    /** Roles of the older adapter versions: an existing object with one of them gets the role from `data` */
    legacyRoles?: string[];
}

export default abstract class MQTTBase {
    // without prototype, as the IDs come from the devices: "constructor" must not be found in an empty list
    protected readonly clients: { [key: string]: MQTTClient } = Object.create(null);
    private clientsUpdate: Promise<void> = Promise.resolve();
    /** Running updates of "alive" and "unreach", the key is the `iobId` of the device */
    private readonly aliveUpdates = new Map<string, Promise<void>>();
    protected readonly tasks: Task[] = [];
    protected taskCallbacks: (() => void)[] = [];
    protected mappingClients: { [iobId: string]: string } = Object.create(null);
    /** `processTasks` is working on the queue */
    private processingTasks = false;
    /** Repeated problems (wrong password, failed write): time of the last warning and the attempts since */
    protected repeatedWarnings: { [key: string]: { lastWarning: number; attempts: number } } = {};
    protected readonly adapter: ioBroker.Adapter;

    protected readonly cacheAddedObjects: { [id: string]: boolean } = {};
    private readonly knownParentObjects = new Set<string>();
    /** ID of the values of an RF group -> ID under which they are stored, see `getRfId` */
    private readonly cachedRfIds: Record<string, string> = Object.create(null);
    protected readonly cachedModeExor: { [id: string]: boolean } = {};
    protected readonly cachedReadColors: { [id: string]: Promise<boolean> } = {};
    protected readonly cachePowerObjects: { [id: string]: true } = {};
    protected readonly specVars = [
        'Red',
        'Green',
        'Blue',
        'WW',
        'CW',
        'Color',
        'RGB_POWER',
        'WW_POWER',
        'CW_POWER',
        'Hue',
        'Saturation',
    ];
    protected readonly config: SonoffAdapterConfig;
    /** Additional topics of the configuration, which are stored although they are not known (#281) */
    protected readonly customTopics: RegExp | null;
    /** Types of the states of the additional topics with plain values, so that the type of a state never changes */
    protected readonly cachedCustomTypes: { [id: string]: ioBroker.CommonType } = {};

    constructor(adapter: ioBroker.Adapter) {
        this.adapter = adapter;
        this.config = adapter.config as SonoffAdapterConfig;
        this.config.defaultQoS = (parseInt(this.config.defaultQoS as unknown as string, 10) as 0 | 1 | 2) || 0;
        this.customTopics = compileTopicPatterns(this.config.customTopics);
    }

    /**
     * True if the last part of a topic is one of the additional topics of the configuration. The telegrams
     * of Tasmota have their own options, so even "*" does not change how they are processed.
     */
    protected isCustomTopic(stateId: string): boolean {
        return !!this.customTopics?.test(stateId) && !TASMOTA_TELEGRAMS.test(stateId);
    }

    protected abstract sendState2Client(
        client: MQTTClient,
        topic: string,
        state: ioBroker.StateValue,
        qos: 0 | 1 | 2,
        retain?: boolean,
    ): void;

    abstract destroy(): Promise<void>;

    /**
     * Warns that the payload of a device is not valid JSON. The payload is logged as received, but with
     * escaped control characters (a corrupted message can contain e.g. 0x00), see #586
     */
    private warnParseError(client: MQTTClient, stateId: string, val: string, e: unknown): void {
        this.adapter.log.warn(
            escapeControlChars(`Client [${client.id}] cannot parse data "${stateId}": _${val}_ - ${String(e)}`),
        );
    }

    private setColor(channelId: string, val: ioBroker.StateValue): void {
        const stateId = 'Color';
        if (this.clients[channelId]?._map?.[stateId]) {
            setImmediate(() =>
                this.sendState2Client(
                    this.clients[channelId],
                    this.clients[channelId]._map[stateId] || 'cmnd/sonoff/Color',
                    val,
                    this.config.defaultQoS,
                ),
            );
        } else if (this.clients[channelId]?._fallBackName) {
            setImmediate(() =>
                this.sendState2Client(
                    this.clients[channelId],
                    `cmnd/${this.clients[channelId]._fallBackName}/${stateId}`,
                    val,
                    this.config.defaultQoS,
                ),
            );
        } else {
            this.adapter.log.warn(`Unknown mapping for "${stateId}"`);
        }
    }

    private setPower(channelId: string, val: ioBroker.StateValue): void {
        const stateId = 'POWER';
        if (val === '' || val === null || val === undefined) {
            return this.adapter.log.debug('Empty power was ignored');
        }
        if (this.clients[channelId]._map?.[stateId]) {
            setImmediate(() =>
                this.sendState2Client(
                    this.clients[channelId],
                    this.clients[channelId]._map[stateId] || 'cmnd/sonoff/POWER',
                    val ? 'ON' : 'OFF',
                    this.config.defaultQoS,
                ),
            );
        } else if (this.clients[channelId]._fallBackName) {
            setImmediate(() =>
                this.sendState2Client(
                    this.clients[channelId],
                    `cmnd/${this.clients[channelId]._fallBackName}/${stateId}`,
                    val,
                    this.config.defaultQoS,
                ),
            );
        } else {
            this.adapter.log.warn(`Unknown mapping for "${stateId}"`);
        }
    }

    private setZbSendCommand(
        channelId: string,
        deviceId: string,
        attribute: string,
        val: ioBroker.StateValue | undefined,
    ): void {
        // Send Zigbee command via ZbSend
        const zbSendCommand = JSON.stringify({
            device: deviceId,
            send: {
                [attribute]: val,
            },
        });

        if (this.clients[channelId]?._fallBackName) {
            setImmediate(() =>
                this.sendState2Client(
                    this.clients[channelId],
                    `cmnd/${this.clients[channelId]._fallBackName}/ZbSend`,
                    zbSendCommand,
                    this.config.defaultQoS,
                ),
            );
        } else {
            this.adapter.log.warn(`Cannot send ZbSend command for device ${deviceId}: client not found`);
        }
    }

    /**
     * Transform shutter state names to correct Tasmota command format
     * e.g., "Shutter1_Position" -> "ShutterPosition1"
     * e.g., "Shutter1_Tilt" -> "ShutterTilt1"
     *
     * @param stateId - The original state ID to transform
     * @returns The transformed state ID for Tasmota commands
     */
    private transformShutterStateId(stateId: string): string {
        const shutterMatch = stateId.match(/^Shutter(\d+)_(Position|Direction|Target|Tilt)$/);
        if (shutterMatch) {
            const shutterNumber = shutterMatch[1];
            const command = shutterMatch[2];
            return `Shutter${command}${shutterNumber}`;
        }
        return stateId;
    }

    private setStateImmediate(channelId: string, stateId: string, val: ioBroker.StateValue, retain?: boolean): void {
        // Transform shutter state names to correct Tasmota command format
        const transformedStateId = this.transformShutterStateId(stateId);

        if (this.clients[channelId]?._map?.[stateId]) {
            setImmediate(() =>
                this.sendState2Client(
                    this.clients[channelId],
                    this.clients[channelId]._map[stateId] || `cmnd/sonoff/${transformedStateId}`,
                    val,
                    this.config.defaultQoS,
                    retain,
                ),
            );
        } else if (this.clients[channelId]?._fallBackName) {
            setImmediate(() =>
                this.sendState2Client(
                    this.clients[channelId],
                    `cmnd/${this.clients[channelId]._fallBackName}/${transformedStateId}`,
                    val,
                    this.config.defaultQoS,
                    retain,
                ),
            );
        } else {
            this.adapter.log.warn(`Unknown mapping for "${stateId}"`);
        }
    }

    private async _setState(id: string, val: ioBroker.StateValue): Promise<void> {
        this.adapter.log.debug(`Set state after task: ${id}`);
        await this.adapter.setForeignStateAsync(id, val, true);
    }

    protected updateState(task: Task, val?: ioBroker.StateValue | (() => void | Promise<void>)): void {
        if (typeof val === 'function') {
            // A part of the task and not a callback at the end of the queue, so that the values are stored in
            // the order of the messages: a device sends stat/x/RESULT = {"POWER1":"ON"} and stat/x/POWER1 = ON
            task.callback = val;
        } else if (val !== undefined) {
            task.setState = true;
            task.setValue = val;
        }
        this.tasks.push(task);
        this.adapter.log.debug(`Update state ${task.id} - ${this.tasks.length}`);
        if (this.tasks.length === 1) {
            this.processTasks().catch(err => this.adapter.log.error(err));
        }
    }

    /**
     * Finds the device channel (the `iobId` of its client) a state belongs to. That is not simply the
     * first segment after "<namespace>.": the state can be nested (e.g. "STATE.POWER1" with "Create
     * object tree" on), and a client ID may contain dots itself, as `FORBIDDEN_CHARS` keeps them. So
     * the longest leading path that belongs to a known client wins - the first segment is only the
     * fallback for a client that is not connected.
     *
     * @param id full state ID, e.g. "sonoff.0.DVES_123456.STATE.POWER1"
     */
    private getChannelId(id: string): string {
        const parts = id.substring(this.adapter.namespace.length + 1).split('.');
        // The last segment is the data point itself, never part of the channel
        for (let i = parts.length - 1; i > 1; i--) {
            const channelId = parts.slice(0, i).join('.');
            if (this.mappingClients[channelId]) {
                return channelId;
            }
        }
        return parts[0];
    }

    private async onStateChangedColors(
        id: string,
        state: ioBroker.State,
        channelId?: string,
        stateId?: string,
    ): Promise<void> {
        if (!channelId) {
            const parts = id.split('.');
            channelId = this.getChannelId(id);
            stateId = parts.pop() || '';

            if (
                stateId === 'level' ||
                stateId === 'state' ||
                stateId === 'red' ||
                stateId === 'blue' ||
                stateId === 'green'
            ) {
                stateId = `${parts.pop()}.${stateId}`;
            }
        }
        const ledModeIdExor = `${this.adapter.namespace}.${channelId}.modeLedExor`;
        if (this.cachedModeExor[ledModeIdExor] === undefined) {
            const _state = await this.adapter.getForeignStateAsync(ledModeIdExor);
            this.cachedModeExor[ledModeIdExor] = _state ? (_state.val as boolean) || false : true;
            setImmediate(() => this.onStateChangedColors(id, state, channelId, stateId));
            return;
        }

        // ledstripe objects
        const exorWhiteLeds = this.cachedModeExor[ledModeIdExor]; // exor for white leds and color leds  => if white leds are switched on, color leds are switched off and vice versa (default on)

        // now evaluate ledstripe vars
        // adaptions for magichome tasmota
        if (stateId?.match(/Color\d?/)) {
            // id = sonoff.0.DVES_96ABFA.Color
            // statid=Color
            // state = {"val":"#faadcf","ack":false,"ts":1520146102580,"q":0,"from":"system.this.adapter.web.0","lc":1520146102580}

            // set white to rgb or rgbww
            const obj = await this.adapter.getObjectAsync(id);
            if (!obj) {
                this.adapter.log.warn(`Invalid rgbww obj for ${id}`);
            } else if (typeof state.val !== 'string') {
                this.adapter.log.warn(
                    `Invalid rgbww state value for ${id} : ${JSON.stringify(state.val)} needs to be a string`,
                );
            } else {
                const role = obj.common.role;
                const val = `#${normalizeColor(state.val)}`;
                let color;

                if (role === 'level.color.rgbww') {
                    // rgbww
                    if (val.toUpperCase() === '#FFFFFF') {
                        // transform white to WW
                        //color='000000FF';
                        color = `${val.substring(1)}00`;
                    } else {
                        // strip # char and add ww
                        color = `${val.substring(1)}00`;
                    }
                } else if (role === 'level.color.rgbcwww') {
                    color = `${val.substring(1)}0000`;
                } else {
                    // rgb, strip # char
                    color = val.substring(1);
                }

                this.setColor(channelId, color);

                // set rgb too
                const hidE = id.split('.');
                const deviceDesc = `${hidE[0]}.${hidE[1]}.${hidE[2]}`;
                await this.adapter.setStateAsync(
                    `${deviceDesc}.Red`,
                    (100 * parseInt(color.substring(0, 2), 16)) / 255,
                    true,
                );
                await this.adapter.setStateAsync(
                    `${deviceDesc}.Green`,
                    (100 * parseInt(color.substring(2, 4), 16)) / 255,
                    true,
                );
                await this.adapter.setStateAsync(
                    `${deviceDesc}.Blue`,
                    (100 * parseInt(color.substring(4, 6), 16)) / 255,
                    true,
                );
            }
            return;
        }

        const hidE = id.split('.');
        const deviceDesc = `${hidE[0]}.${hidE[1]}.${hidE[2]}`;
        if (stateId?.match(/Red\d?/)) {
            // set red component
            if ((state.val as number) > 100) {
                state.val = 100;
            }
            const red = toPaddedHexString(Math.floor((255 * (state.val as number)) / 100), 2);
            const idAlive = `${deviceDesc}.Color`;
            const _state = await this.adapter.getForeignStateAsync(idAlive);
            if (!_state) {
                await this.adapter.setStateAsync(idAlive, '#000000', false);
                return;
            }
            const color = normalizeColor(_state.val?.toString() || '') || '000000';
            // replace red component
            const out = red + color.substring(2, 10);
            await this.adapter.setStateAsync(idAlive, `#${out}`, false);
            this.setColor(channelId, out);
        } else if (stateId?.match(/Green\d?/)) {
            // set green component
            if ((state.val as number) > 100) {
                state.val = 100;
            }
            const green = toPaddedHexString(Math.floor((255 * (state.val as number)) / 100), 2);
            const idAlive = `${deviceDesc}.Color`;
            const _state = await this.adapter.getForeignStateAsync(idAlive);
            if (!_state) {
                await this.adapter.setStateAsync(idAlive, '#000000', false);
                return;
            }
            const color = normalizeColor(_state.val?.toString() || '') || '000000';
            // replace green component
            const out = color.substring(0, 2) + green + color.substring(4, 10);
            await this.adapter.setStateAsync(idAlive, `#${out}`, false);
            this.setColor(channelId, out);
            return;
        }
        if (stateId?.match(/Blue\d?/)) {
            // set blue component
            if ((state.val as number) > 100) {
                state.val = 100;
            }
            const blue = toPaddedHexString(Math.floor((255 * (state.val as number)) / 100), 2);
            const idAlive = `${deviceDesc}.Color`;
            const _state = await this.adapter.getForeignStateAsync(idAlive);
            if (!_state) {
                await this.adapter.setStateAsync(idAlive, '#000000', false);
                return;
            }
            const color = normalizeColor(_state.val?.toString() || '') || '000000';
            // replace blue component
            const out = color.substring(0, 4) + blue + color.substring(6, 10);
            await this.adapter.setStateAsync(idAlive, `#${out}`, false);
            this.setColor(channelId, out);
            return;
        }

        if (stateId?.match(/RGB_POWER\d?/)) {
            // set ww component
            const rgbpow = state.val === 'true' || state.val === true || state.val === 1 || state.val === '1';
            const idAlive = `${deviceDesc}.Color`;
            const _state = await this.adapter.getForeignStateAsync(idAlive);
            if (!_state || typeof _state.val !== 'string') {
                this.adapter.log.info(`Invalid state color for ${idAlive}, correcting value to #000000`);
                await this.adapter.setStateAsync(idAlive, '#000000', false);
                return;
            }
            const color = normalizeColor(_state.val);
            let rgb = '000000';
            if (rgbpow) {
                rgb = 'FFFFFF';
            }
            // replace rgb component
            let out = rgb + color.substring(6, 10);

            if (rgbpow && exorWhiteLeds) {
                out = `${rgb}0000`;
                let idAlive = `${deviceDesc}.WW_POWER`;
                await this.adapter.setStateAsync(idAlive, false, false);
                idAlive = `${deviceDesc}.WW`;
                await this.adapter.setStateAsync(idAlive, 0, false);
                idAlive = `${deviceDesc}.CW_POWER`;
                await this.adapter.setStateAsync(idAlive, false, false);
                idAlive = `${deviceDesc}.CW`;
                await this.adapter.setStateAsync(idAlive, 0, false);
            }
            this.setColor(channelId, out);
            await this.adapter.setStateAsync(idAlive, `#${out}`, false);
            if (rgbpow) {
                this.setPower(channelId, true);
            }
            // if led_mode&1, exor white leds
            return;
        }

        if (hueCalc && stateId?.match(/Hue\d?/)) {
            // send hue only, the device keeps saturation and brightness and reports Color/Hue back
            const hue = Math.max(0, Math.min(359, Math.round(Number(state.val) || 0)));
            this.setStateImmediate(channelId, 'HSBColor1', hue);
            return;
        }

        if (hueCalc && stateId?.match(/Saturation\d?/)) {
            // send saturation only, the device keeps hue and brightness and reports Color/Saturation back
            const sat = Math.max(0, Math.min(100, Math.round(Number(state.val) || 0)));
            this.setStateImmediate(channelId, 'HSBColor2', sat);
            return;
        }

        // get color attributes to check other ledstripe vars
        const idAlive = `${deviceDesc}.Color`;
        const obj = await this.adapter.getForeignObjectAsync(idAlive);
        if (!obj) {
            // no color object
            this.adapter.log.warn(`Unknown object: ${id}: ${JSON.stringify(state)}`);
        } else {
            const role = obj.common.role;
            //if (role='level.color.rgb') return;
            let wwindex;
            if (role === 'level.color.rgbww') {
                wwindex = 6;
            } else {
                wwindex = 8;
            }

            if (stateId?.match(/WW_POWER\d?/)) {
                // set ww component
                const wwpow = state.val === 'true' || state.val === true || state.val === 1 || state.val === '1';
                let idAlive = `${deviceDesc}.Color`;
                const _state = await this.adapter.getForeignStateAsync(idAlive);
                if (!_state) {
                    this.adapter.log.warn('ill state color');
                    return;
                }
                const color = normalizeColor(_state.val?.toString() || '') || '000000';
                let ww = '00';
                if (wwpow) {
                    ww = 'FF';
                }
                // replace ww component
                let out = color.substring(0, wwindex) + ww;
                if (wwpow && exorWhiteLeds) {
                    out = `000000${ww}`;
                    const idAlive = `${deviceDesc}.RGB_POWER`;
                    await this.adapter.setStateAsync(idAlive, false, false);
                }

                idAlive = `${deviceDesc}.Color`;
                await this.adapter.setStateAsync(idAlive, `#${out}`, false);
                this.setColor(channelId, out);

                // set ww channel
                idAlive = `${deviceDesc}.WW`;
                await this.adapter.setStateAsync(idAlive, (100 * parseInt(out.substring(6, 8), 16)) / 255, true);

                // in case POWER is off, switch it on
                wwpow && this.setPower(channelId, true);
                return;
            }

            if (stateId?.match(/CW_POWER\d?/)) {
                // set ww component
                const cwpow = state.val === 'true' || state.val === true || state.val === 1 || state.val === '1';
                let idAlive = `${deviceDesc}.Color`;
                const _state = await this.adapter.getForeignStateAsync(idAlive);
                if (!_state) {
                    this.adapter.log.warn('ill state color');
                    return;
                }
                const color = normalizeColor(_state.val?.toString() || '') || '000000';
                let cw = '00';
                if (cwpow) {
                    cw = 'FF';
                }
                // replace cw component
                let out = color.substring(0, 6) + cw + color.substring(8, 10);
                if (cwpow && exorWhiteLeds) {
                    out = `000000${cw}${color.substring(8, 10)}`;
                    const idAlive = `${deviceDesc}.RGB_POWER`;
                    await this.adapter.setStateAsync(idAlive, false, false);
                }

                idAlive = `${deviceDesc}.Color`;
                await this.adapter.setStateAsync(idAlive, `#${out}`, false);
                this.setColor(channelId, out);

                // set cw channel
                idAlive = `${deviceDesc}.CW`;
                await this.adapter.setStateAsync(idAlive, (100 * parseInt(out.substring(6, 8), 16)) / 255, true);

                // in case POWER is off, switch it on
                if (cwpow) {
                    const idAlive = `${deviceDesc}.POWER`;
                    await this.adapter.setStateAsync(idAlive, true, false);
                }
                return;
            }

            if (stateId?.match(/WW\d?/)) {
                // set ww component
                const ww = toPaddedHexString(Math.floor((255 * (state.val as number)) / 100), 2);
                const idAlive = `${deviceDesc}.Color`;
                const _state = await this.adapter.getForeignStateAsync(idAlive);
                if (!_state) {
                    await this.adapter.setStateAsync(idAlive, '#000000', false);
                    return;
                }
                const color = normalizeColor(_state.val?.toString() || '') || '000000';
                // replace ww component
                const out = color.substring(0, wwindex) + ww;
                this.setColor(channelId, out);
                return;
            }

            if (stateId?.match(/CW\d?/)) {
                // set ww component
                const cw = toPaddedHexString(Math.floor((255 * (state.val as number)) / 100), 2);
                const idAlive = `${deviceDesc}.Color`;
                const _state = await this.adapter.getForeignStateAsync(idAlive);
                if (!_state) {
                    await this.adapter.setStateAsync(idAlive, '#000000', false);
                    return;
                }
                const color = normalizeColor(_state.val?.toString() || '') || '000000';
                // replace cw component
                const out = color.substring(0, 6) + cw + color.substring(8, 10);
                this.setColor(channelId, out);
            }
        }
    }

    async onStateChange(id: string, state: ioBroker.State): Promise<void> {
        this.adapter.log.debug(`onStateChange ${id}: ${JSON.stringify(state)}`);
        if (state && !state.ack) {
            // find client.id
            const channelId = this.getChannelId(id);
            const stateId = id.split('.').pop() || '';

            // Check if this is a Zigbee device state change
            // Pattern: ZbReceived_DEVICEID_ATTRIBUTE (e.g., ZbReceived_0x0856_Power)
            const zbMatch = stateId.match(/^ZbReceived_([^_]+)_(Power|Dimmer)$/);
            if (zbMatch && this.clients[this.mappingClients[channelId]]) {
                const deviceId = zbMatch[1];
                const attribute = zbMatch[2];
                let zbValue: ioBroker.StateValue | undefined;

                // Convert values for Zigbee commands
                if (attribute === 'Power') {
                    zbValue = state.val ? '1' : '0';
                } else if (attribute === 'Dimmer') {
                    zbValue = state.val;
                }

                this.adapter.log.debug(`Sending ZbSend command for device ${deviceId}: ${attribute}=${zbValue}`);
                this.setZbSendCommand(this.mappingClients[channelId], deviceId, attribute, zbValue);
                return;
            }

            if (this.clients[this.mappingClients[channelId]]) {
                if (id === `${this.adapter.namespace}.${channelId}.${BACKLOG}`) {
                    // "POWER1 TOGGLE; Delay 10; POWER1 TOGGLE" -> cmnd/<topic>/Backlog
                    const commands = state.val === null || state.val === undefined ? '' : state.val.toString().trim();
                    if (commands) {
                        this.setStateImmediate(this.mappingClients[channelId], BACKLOG, commands);
                        // the device does not answer with the commands, so confirm that they were sent
                        await this.adapter.setForeignStateAsync(id, commands, true);
                    }
                    return;
                }

                // check for special led-stripe vars
                if (!this.specVars.includes(stateId)) {
                    // other objects
                    const obj = await this.adapter.getObjectAsync(id);
                    if (!obj) {
                        this.adapter.log.warn(`Invalid object ${id}`);
                    } else {
                        const type = obj.common.type;
                        switch (type) {
                            case 'boolean':
                                this.setStateImmediate(
                                    this.mappingClients[channelId],
                                    stateId,
                                    state.val ? 'ON' : 'OFF',
                                );
                                break;
                            case 'number':
                                this.setStateImmediate(
                                    this.mappingClients[channelId],
                                    stateId,
                                    state.val === null ? '' : state.val.toString(),
                                );
                                break;
                            case 'string':
                                this.setStateImmediate(
                                    this.mappingClients[channelId],
                                    stateId,
                                    state.val === null ? '' : state.val.toString(),
                                );
                                break;
                        }
                    }
                } else if (state.val !== null) {
                    await this.onStateChangedColors(id, state, channelId, stateId);
                }
            } else {
                if (!this.config.ignoreNotConnectedWarnings) {
                    this.adapter.log.info(`Client "${channelId}" not connected`);
                }
            }
        }
    }

    /**
     * Sends a command to a device, e.g. "Upgrade 1" to start the firmware update of a Tasmota device. The
     * topic is built the same way as for a written state (`cmnd/<topic>/<command>`).
     *
     * @param iobId ID of the device without the namespace, e.g. "DVES_123456"
     * @param command Tasmota command, e.g. "Upgrade"
     * @param payload parameter of the command, e.g. "1"
     * @param retain publish with the retain flag, e.g. to clear a retained command with an empty payload
     * @returns false if the device is not connected or its topic is still unknown
     */
    public sendCommand(iobId: string, command: string, payload: string, retain?: boolean): boolean {
        const clientId = this.mappingClients[iobId];
        const client = clientId ? this.clients[clientId] : undefined;
        if (!client || (!client._map?.[command] && !client._fallBackName)) {
            return false;
        }
        this.setStateImmediate(clientId, command, payload, retain);
        return true;
    }

    /**
     * Forgets everything that was cached about the objects of one device, so the next message from it
     * recreates them. `processTasks` creates every object only once per adapter run
     * (`cacheAddedObjects`), so data points that were deleted from outside - e.g. by the device
     * manager's "delete and recreate all data points" action - would otherwise never come back until
     * the adapter is restarted.
     *
     * @param deviceId full ID of the device channel, e.g. "sonoff.0.DVES_123456"
     */
    public forgetObjects(deviceId: string): void {
        const prefix = `${deviceId}.`;
        const caches: Record<string, unknown>[] = [
            this.cacheAddedObjects,
            this.cachedModeExor,
            this.cachedReadColors,
            this.cachePowerObjects,
            this.cachedCustomTypes,
            this.cachedRfIds,
        ];
        for (const id of this.knownParentObjects) {
            if (id === deviceId || id.startsWith(prefix)) {
                this.knownParentObjects.delete(id);
            }
        }
        for (const cache of caches) {
            for (const id of Object.keys(cache)) {
                if (id === deviceId || id.startsWith(prefix)) {
                    delete cache[id];
                }
            }
        }
    }

    protected async processTasks(callback?: () => void): Promise<void> {
        if (callback) {
            this.taskCallbacks.push(callback);
        }
        // Only one loop at a time: a second one would take the same task and remove the next one unprocessed.
        // The running loop also processes the tasks and callbacks which are added meanwhile
        if (this.processingTasks) {
            return;
        }
        this.processingTasks = true;
        while (this.tasks.length) {
            const task = this.tasks[0];
            try {
                await this.processTask(task);
            } catch (err) {
                // one invalid ID or failed write must not stop the values of all other devices
                this.warnRepeated(task.id, `Cannot process "${task.id}": ${err.message}`);
                // the object may be missing, so check it again with the next value
                delete this.cacheAddedObjects[task.id];
            }
            this.tasks.shift();
            await new Promise<void>(resolve => setImmediate(resolve));
        }
        this.processingTasks = false;

        const doCallbacks = this.taskCallbacks;
        this.taskCallbacks = [];
        doCallbacks.forEach(cb => cb());
    }

    /**
     * Warns about a problem which is repeated again and again, e.g. on every connection attempt or with every
     * telegram: only once per hour with the number of attempts, the other attempts are logged as debug
     *
     * @param key what and who, e.g. "auth DVES_123456"
     * @param text the warning, control characters from the device are escaped
     */
    protected warnRepeated(key: string, text: string): void {
        text = escapeControlChars(text);
        const now = Date.now();
        const repeated = this.repeatedWarnings[key];
        if (repeated && now - repeated.lastWarning < WARN_INTERVAL) {
            repeated.attempts++;
            this.adapter.log.debug(text);
            return;
        }

        const attempts = repeated?.attempts ? ` (${repeated.attempts} more attempts since the last warning)` : '';
        this.adapter.log.warn(
            `${text.replace(/\.$/, '')}${attempts}. Further attempts are logged as debug for one hour`,
        );

        // forget the ones which did not try again, so random client IDs do not fill the memory
        for (const id in this.repeatedWarnings) {
            if (now - this.repeatedWarnings[id].lastWarning >= WARN_INTERVAL) {
                delete this.repeatedWarnings[id];
            }
        }
        this.repeatedWarnings[key] = { lastWarning: now, attempts: 0 };
    }

    /**
     * With "Create object tree" the values of a group are stored below the name of the group. But the RF bridge also
     * sends a plain value with the same name: {"RfKey1":{"Sync":14700,...}} and {"RfKey1":"Learned sent"}, {"RfRaw":
     * {"Data":"AA B1 ..."}} and {"RfRaw":"ON"}. A state must not have children, so the values of these groups are stored
     * beside it, like without the option: "RESULT.RfKey1_Sync". Existing states keep their ID.
     *
     * @param id ID of a state, e.g. "sonoff.0.DVES_123456.RESULT.RfKey1.Sync"
     */
    private async getRfId(id: string): Promise<string> {
        const match = id.match(/^(.+\.RESULT\.Rf(?:Key\d+|Raw))\.([^.]+)$/);
        if (!match) {
            return id;
        }
        this.cachedRfIds[id] ||= (await this.adapter.getForeignObjectAsync(id)) ? id : `${match[1]}_${match[2]}`;
        return this.cachedRfIds[id];
    }

    private async processTask(task: Task): Promise<void> {
        this.adapter.log.debug(`process task: ${JSON.stringify(task)}`);
        if (task.data.type === 'state') {
            task.id = await this.getRfId(task.id);
            task.data._id = task.id;
            const root = `${this.adapter.namespace}.${this.getChannelId(task.id)}`;
            try {
                await ensureParentFolders(this.adapter, root, task.id, this.knownParentObjects);
            } catch (err) {
                // A temporary failure to create a structural folder must not discard a measurement.
                // A later message will retry the missing parent.
                this.warnRepeated(`parent ${task.id}`, `Cannot create parent folders of "${task.id}": ${err.message}`);
            }
        }
        if (!this.cacheAddedObjects[task.id]) {
            this.cacheAddedObjects[task.id] = true;
            const obj = await this.adapter.getForeignObjectAsync(task.id);
            if (!obj?.common) {
                try {
                    await this.adapter.setForeignObjectAsync(task.id, task.data);
                    this.adapter.log.info(`New object created: ${task.id}`);
                } catch (err) {
                    this.warnRepeated(`object ${task.id}`, `Cannot create "${task.id}": ${err.message}`);
                    // try it again with the next value
                    delete this.cacheAddedObjects[task.id];
                }
            } else {
                if (obj.type !== task.data.type) {
                    this.warnRepeated(
                        `object ${task.id}`,
                        `Cannot use "${task.id}" as ${task.data.type}: an existing ${obj.type} has that ID`,
                    );
                    delete this.cacheAddedObjects[task.id];
                    return;
                }
                const common = (task.data as ioBroker.StateObject).common;
                // Objects created by older versions get the current role, so that the type-detector can
                // recognize the device. A role changed by the user is never in the list and stays as it is.
                const updateRole =
                    !!common.role &&
                    obj.common.role !== common.role &&
                    !!task.legacyRoles?.includes(obj.common.role || '');

                // Channels of older versions get the link to "alive", so that admin shows the connection
                const statusStates = (task.data.common as ioBroker.DeviceCommon).statusStates;
                const updateStatus =
                    !!statusStates &&
                    JSON.stringify((obj.common as ioBroker.DeviceCommon).statusStates) !== JSON.stringify(statusStates);

                if (updateStatus) {
                    (obj.common as ioBroker.DeviceCommon).statusStates = statusStates;
                    try {
                        await this.adapter.setForeignObjectAsync(task.id, obj);
                        this.adapter.log.info(`Object updated: ${task.id}`);
                    } catch (err) {
                        this.adapter.log.warn(`Object update error: ${err.message}`);
                    }
                } else if (obj.common.type !== common.type || task.storeMap !== undefined || updateRole) {
                    obj.common.type = common.type;
                    if (updateRole) {
                        obj.common.role = common.role;
                        obj.common.write = common.write;
                        // missing in the older versions, but the user can have set e.g. "m³" for a gas meter
                        for (const attr of ['unit', 'min', 'max'] as const) {
                            if (common[attr] !== undefined && obj.common[attr] === undefined) {
                                (obj.common as Record<string, unknown>)[attr] = common[attr];
                            }
                        }
                    }
                    try {
                        await this.adapter.setForeignObjectAsync(task.id, obj);
                        this.adapter.log.info(`Object updated: ${task.id}`);
                    } catch (err) {
                        this.adapter.log.warn(`Object update error: ${err.message}`);
                    }
                }
            }
        }
        if (task.setState) {
            await this._setState(task.id, task.setValue!);
        }
        await task.callback?.();
    }

    protected createClient(client: MQTTClient, callback: () => void): void {
        // mqtt.0.cmnd.sonoff.POWER
        // mqtt.0.stat.sonoff.POWER
        const isStart = !this.tasks.length;

        const id = `${this.adapter.namespace}.${client.iobId}`;
        const obj: ioBroker.ChannelObject = {
            _id: id,
            common: {
                name: client.id,
                desc: '',
                // Admin shows in the object tree, whether the device is connected (like for zigbee)
                statusStates: { onlineId: `${id}.alive` },
            } as ioBroker.ChannelCommon,
            native: {
                clientId: client.id,
            },
            type: 'channel',
        };
        this.tasks.push({ id: obj._id, data: obj });

        const stateObj: ioBroker.StateObject = {
            _id: `${id}.alive`,
            common: {
                type: 'boolean',
                role: 'indicator.reachable',
                read: true,
                write: false,
                name: `${client.id} alive`,
            },
            native: {},
            type: 'state',
        };
        this.tasks.push({ id: stateObj._id, data: stateObj });

        // The inverse of "alive": the type-detector and the visualizations read the reachability as UNREACH
        const unreachObj: ioBroker.StateObject = {
            _id: `${id}.unreach`,
            common: {
                type: 'boolean',
                role: 'indicator.maintenance.unreach',
                read: true,
                write: false,
                name: `${client.id} unreachable`,
            },
            native: {},
            type: 'state',
        };
        // normally the device is connected or sends right now, so it is reachable
        this.tasks.push({ id: unreachObj._id, data: unreachObj, setState: true, setValue: !this.isReachable(client) });

        // Any Tasmota command, also the ones without own data point, e.g. "POWER1 TOGGLE" (#277)
        const backlogObj: ioBroker.StateObject = {
            _id: `${id}.${BACKLOG}`,
            common: {
                type: 'string',
                role: 'text',
                read: true,
                write: true,
                name: `${client.id} ${BACKLOG}`,
                desc: 'Tasmota commands, several separated by ";", e.g. "POWER1 TOGGLE"',
            },
            native: {},
            type: 'state',
        };
        this.tasks.push({ id: backlogObj._id, data: backlogObj });

        if (isStart) {
            this.processTasks(callback).catch(err => this.adapter.log.error(err));
        } else {
            typeof callback === 'function' && callback();
        }
    }

    protected updateClients(): Promise<void> {
        // Connections can change while database writes are pending. Serialize complete updates so that
        // an older client list cannot overwrite a newer one with false reachability or info.connection.
        const update = this.clientsUpdate.then(() => this.writeClients());
        this.clientsUpdate = update.catch(() => {
            // The caller receives the error, but a failed update must not block later updates.
        });
        return update;
    }

    private async writeClients(): Promise<void> {
        const clientIds = [];
        const clientNames = [];
        if (this.clients) {
            for (const [id, client] of Object.entries(this.clients)) {
                const oid = `info.clients.${id.replace(/[.\s]+/g, '_').replace(FORBIDDEN_CHARS, '_')}`;
                clientIds.push(oid);
                clientNames.push(id);
                const clientObj = await this.adapter.getObjectAsync(oid);
                if (!clientObj?.native) {
                    await this.adapter.setObjectAsync(oid, {
                        type: 'state',
                        common: {
                            name: id,
                            role: 'indicator.reachable',
                            type: 'boolean',
                            read: true,
                            write: false,
                        },
                        native: {
                            ip: client.stream.remoteAddress,
                            port: client.stream.remotePort,
                        },
                    });
                } else {
                    if (
                        clientObj.native.port !== client.stream.remotePort ||
                        clientObj.native.ip !== client.stream.remoteAddress
                    ) {
                        clientObj.native.port = client.stream.remotePort;
                        clientObj.native.ip = client.stream.remoteAddress;
                        await this.adapter.setObjectAsync(clientObj._id, clientObj);
                    }
                }
                await this.adapter.setStateAsync(oid, true, true);
            }
        }
        // read all other states and set alive to false
        const allStates = await this.adapter.getStatesAsync('info.clients.*');
        for (const id in allStates) {
            if (!clientIds.includes(id.replace(`${this.adapter.namespace}.`, ''))) {
                await this.adapter.setStateAsync(id, { val: false, ack: true });
            }
        }

        await this.updateConnectionState(clientNames);
    }

    /**
     * Update info.connection: the server writes the list of the connected clients there,
     * the bridge the URL of the external broker
     */
    protected async updateConnectionState(clientNames: string[]): Promise<void> {
        await this.adapter.setStateAsync('info.connection', clientNames.join(','), true);
    }

    protected updateAlive(client: MQTTClient, alive: boolean): Promise<void> {
        // One after the other for every device: a device can connect again while the end of its old connection is
        // written. Else "false" of the old connection could overwrite "true" of the new one
        const { iobId } = client;
        const update = (this.aliveUpdates.get(iobId) || Promise.resolve()).then(() => this.writeAlive(iobId, alive));
        const done = update
            .catch(() => {
                // The caller receives the error, but a failed update must not block later updates
            })
            .then(() => {
                if (this.aliveUpdates.get(iobId) === done) {
                    this.aliveUpdates.delete(iobId);
                }
            });
        this.aliveUpdates.set(iobId, done);
        return update;
    }

    private async writeAlive(iobId: string, alive: boolean): Promise<void> {
        const state = await this.adapter.getForeignStateAsync(`${this.adapter.namespace}.${iobId}.alive`);
        if (!state || state.val !== alive) {
            await this.setAlive(iobId, alive);
        }
    }

    /** Writes "alive" and its inverse "unreach" of a device */
    protected async setAlive(iobId: string, alive: boolean): Promise<void> {
        const id = `${this.adapter.namespace}.${iobId}`;
        await this.adapter.setForeignStateAsync(`${id}.alive`, alive, true);
        // After an update from an older version, "unreach" is created with the other objects of the device a
        // moment later, and initialized there
        if (await this.adapter.getForeignObjectAsync(`${id}.unreach`)) {
            await this.adapter.setForeignStateAsync(`${id}.unreach`, !alive, true);
        }
    }

    private addObject(typeKey: string, client: MQTTClient, prefix: string, path: string[]): Task {
        // Extract the actual attribute name for the state ID construction.
        // The path is added to the ID anyway, so it must be removed from the key of the
        // data point, but only if the key really starts with it: "VEML6075_UvIndex" in the
        // path "VEML6075" is "UvIndex", but "Total_in" in the path "SML" stays "Total_in"
        let attr = typeKey;
        const pathPrefix = path.length ? `${path.join('_')}_` : '';
        if (pathPrefix && typeKey.startsWith(pathPrefix)) {
            attr = typeKey.substring(pathPrefix.length);
        }
        const replaceAttr = types[typeKey].replace || attr;
        const id = `${this.adapter.namespace}.${client.iobId}.${prefix ? `${prefix}.` : ''}${path.length ? `${path.join('_')}_` : ''}${replaceAttr.replace(FORBIDDEN_CHARS, '_')}`;
        return {
            id,
            data: {
                _id: id,
                common: {
                    name: `${client.id} ${prefix ? `${prefix} ` : ''}${path.length ? `${path.join(' ')} ` : ''} ${replaceAttr}`,
                    ...types[typeKey],
                },
                native: {},
                type: 'state',
            },
            legacyRoles: legacyRoles[typeKey],
        };
    }

    private async syncPowerState(powerId: string, val: ioBroker.StateValue): Promise<void> {
        if (!this.cachePowerObjects[powerId]) {
            const exists = await this.adapter.getForeignObjectAsync(powerId);
            if (exists) {
                this.cachePowerObjects[powerId] = true;
            }
        }
        if (this.cachePowerObjects[powerId]) {
            const state = await this.adapter.getForeignStateAsync(powerId);
            if (!state || state.val != val) {
                this.adapter.log.debug(`Sync .STATE.POWER to .POWER: ${powerId}`);
                await this.adapter.setForeignStateAsync(powerId, val, true);
            }
        }
    }

    private checkData(
        client: MQTTClient,
        topic: string,
        prefix: string,
        data: { [attr: string]: any },
        unit?: { pressureUnit: string; tempUnit: string } | string,
        path?: string[],
    ): void {
        if (!data || typeof data !== 'object') {
            return;
        }

        path ||= [];
        prefix ||= '';

        // Extract pressure and temperature units if available at this level for nested data
        const pressureUnit = data.PressureUnit || (unit && typeof unit === 'object' ? unit.pressureUnit : undefined);
        const tempUnit = data.TempUnit || (unit && typeof unit === 'object' ? unit.tempUnit : undefined);

        for (const attr in data) {
            if (!Object.prototype.hasOwnProperty.call(data, attr)) {
                this.adapter.log.warn(`[${client.id}] attr error: ${attr}${data[attr]}`);
                continue;
            }

            // Skip unit fields - they are used for dynamic unit override, not as states
            if (attr === 'TempUnit' || attr === 'PressureUnit') {
                continue;
            }

            if (typeof data[attr] === 'object') {
                // check for arrays
                if (types[attr]) {
                    if (types[attr].type === 'array') {
                        // transform to an array of attributes
                        for (let i = 1; i <= 10; i++) {
                            const val = data[attr][i - 1];
                            if (typeof val === 'undefined') {
                                break;
                            }
                            // define a new object
                            const replaceAttr = attr.replace(FORBIDDEN_CHARS, '_') + i.toString();
                            const id = `${this.adapter.namespace}.${client.iobId}.${prefix ? `${prefix}.` : ''}${path.length ? `${path.join('_')}_` : ''}${replaceAttr}`;
                            const obj: Task = {
                                id,
                                data: {
                                    _id: id,
                                    common: {
                                        name: `${client.id} ${prefix ? `${prefix} ` : ''}${path.length ? `${path.join(' ')} ` : ''} ${replaceAttr}`,
                                        ...types[attr],
                                        type: typeof val as ioBroker.CommonType,
                                    },
                                    native: {},
                                    type: 'state',
                                },
                            };
                            if (
                                !['number', 'string', 'boolean'].includes(
                                    (obj.data as ioBroker.StateObject).common.type,
                                )
                            ) {
                                (obj.data as ioBroker.StateObject).common.type = 'string';
                            }
                            this.updateState(obj, val);
                        }
                    } else {
                        let nPath: string[] | undefined = [...path];
                        nPath.push(attr.replace(FORBIDDEN_CHARS, '_'));
                        const nestedUnits = pressureUnit || tempUnit ? { pressureUnit, tempUnit } : unit;
                        this.checkData(client, topic, prefix, data[attr], nestedUnits, nPath);
                        nPath = undefined;
                    }
                } else {
                    let nPath: string[] | undefined = [...path];
                    nPath.push(attr.replace(FORBIDDEN_CHARS, '_'));
                    const nestedUnits = pressureUnit || tempUnit ? { pressureUnit, tempUnit } : unit;
                    if (this.config.OBJ_TREE) {
                        this.checkData(client, topic, `${prefix}.${nPath.join('.')}`, data[attr], nestedUnits);
                    } else {
                        this.checkData(client, topic, prefix, data[attr], nestedUnits, nPath);
                    }
                    nPath = undefined;
                }
            } else if (types[attr] || (path.length > 0 && types[`${path.join('_')}_${attr}`])) {
                let allowReadColors;

                // Check for path-based type definition first, then fallback to simple attr type
                const typeKey =
                    path.length > 0 && types[`${path.join('_')}_${attr}`] ? `${path.join('_')}_${attr}` : attr;

                // create object
                const obj = this.addObject(typeKey, client, prefix, path);
                const replaceAttr = types[typeKey].replace || attr;

                if (types[typeKey].storeMap) {
                    client._map[replaceAttr] = topic.replace(/^\w+\//, 'cmnd/').replace(/\/\w+$/, `/${replaceAttr}`);
                }

                // With "Create object tree" the group is in the prefix, so the definition of "Channel" (a writable
                // level) was used instead of "Wifi_Channel"
                if (attr === 'Channel' && prefix.endsWith('.Wifi')) {
                    Object.assign(obj.data.common, types.Wifi_Channel);
                    obj.legacyRoles = legacyRoles.Wifi_Channel;
                }

                // handle dynamic pressure unit override
                if (attr === 'Pressure' && pressureUnit && typeof pressureUnit === 'string') {
                    (obj.data as ioBroker.StateObject).common.unit = pressureUnit;
                }

                // handle dynamic temperature unit override
                if (attr === 'Temperature' && tempUnit && typeof tempUnit === 'string') {
                    (obj.data as ioBroker.StateObject).common.unit = tempUnit;
                }

                // adaptions for magichome tasmota
                if (attr === 'Color') {
                    // read vars
                    allowReadColors = !!client._readColors; // allow for color read from MQTT (default off)

                    // OpenBeken and Tasmota with SetOption17 1 report the color as decimal "r,g,b[,c[,w]]"
                    data[attr] = normalizeColor(String(data[attr]));

                    // if ledFlags bit 2, read color from tasmota, else ignore
                    if (data[attr].length === 10) {
                        obj.data.common.role = 'level.color.rgbcwww'; // RGB + cold white + white???
                    } else if (data[attr].length === 8) {
                        obj.data.common.role = 'level.color.rgbww'; // RGB + White
                    } else {
                        obj.data.common.role = 'level.color.rgb';
                    }

                    if (hueCalc) {
                        // Create LEDs modes if required
                        let xObj = this.addObject('modeReadColors', client, prefix, path);
                        this.updateState(xObj);

                        xObj = this.addObject('modeLedExor', client, prefix, path);
                        this.updateState(xObj);

                        xObj = this.addObject('Hue', client, prefix, path);
                        this.updateState(xObj);

                        xObj = this.addObject('Saturation', client, prefix, path);
                        this.updateState(xObj);

                        xObj = this.addObject('Red', client, prefix, path);
                        (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                        this.updateState(
                            xObj,
                            allowReadColors ? (100 * parseInt(data[attr].substring(0, 2), 16)) / 255 : undefined,
                        );

                        xObj = this.addObject('Green', client, prefix, path);
                        (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                        this.updateState(
                            xObj,
                            allowReadColors ? (100 * parseInt(data[attr].substring(2, 4), 16)) / 255 : undefined,
                        );

                        xObj = this.addObject('Blue', client, prefix, path);
                        (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                        this.updateState(
                            xObj,
                            allowReadColors ? (100 * parseInt(data[attr].substring(4, 6), 16)) / 255 : undefined,
                        );

                        xObj = this.addObject('RGB_POWER', client, prefix, path);
                        (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                        let val = parseInt(data[attr].substring(0, 6), 16);
                        this.updateState(xObj, allowReadColors ? val > 0 : undefined);

                        if (obj.data.common.role === 'level.color.rgbww') {
                            // rgbww
                            xObj = this.addObject('WW', client, prefix, path);
                            (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                            this.updateState(
                                xObj,
                                allowReadColors ? (100 * parseInt(data[attr].substring(6, 8), 16)) / 255 : undefined,
                            );

                            xObj = this.addObject('WW_POWER', client, prefix, path);
                            (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                            this.updateState(xObj, allowReadColors ? val > 0 : undefined);
                        } else if (obj.data.common.role === 'level.color.rgbcwww') {
                            // rgbcwww
                            xObj = this.addObject('CW', client, prefix, path);
                            (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                            this.updateState(
                                xObj,
                                allowReadColors ? (100 * parseInt(data[attr].substring(6, 8), 16)) / 255 : undefined,
                            );

                            xObj = this.addObject('CW_POWER', client, prefix, path);
                            (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                            this.updateState(xObj, allowReadColors ? val > 0 : undefined);

                            xObj = this.addObject('WW', client, prefix, path);
                            (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                            this.updateState(
                                xObj,
                                allowReadColors ? (100 * parseInt(data[attr].substring(8, 10), 16)) / 255 : undefined,
                            );

                            xObj = this.addObject('WW_POWER', client, prefix, path);
                            (xObj.data as ioBroker.StateObject).common.read = allowReadColors;
                            val = parseInt(data[attr].substring(8, 10), 16);
                            this.updateState(xObj, allowReadColors ? val > 0 : undefined);
                        }
                    }
                }

                let val: number | string | boolean | undefined;
                if ((obj.data as ioBroker.StateObject).common.type === 'number') {
                    val = parseFloat(data[attr]);
                } else if ((obj.data as ioBroker.StateObject).common.type === 'boolean') {
                    val = parseOnOff(data[attr], client._stateTexts) === true;
                } else {
                    if (attr === 'Color') {
                        // add # char
                        if (allowReadColors) {
                            val = `#${data[attr]}`;
                        }
                    } else {
                        val = data[attr];
                    }
                }

                // Sync .STATE.POWER -> .POWER
                if (obj.id.includes('.STATE.POWER')) {
                    const powerId = obj.id.replace('.STATE.POWER', '.POWER');
                    obj.callback = () =>
                        this.syncPowerState(powerId, val ?? null).catch(err =>
                            this.warnRepeated(powerId, `Cannot sync "${powerId}": ${err.message}`),
                        );
                }
                this.updateState(obj, val);

                // Special handling for Zigbee devices: create writable control states for Power and Dimmer
                if (
                    (attr === 'Power' || attr === 'Dimmer') &&
                    prefix === 'SENSOR' &&
                    path.length >= 2 &&
                    path[0] === 'ZbReceived'
                ) {
                    // Extract device ID from path (e.g., ZbReceived_0x0856_Power -> 0x0856)
                    const deviceId = path[1];

                    // Create a writable control state for Zigbee devices
                    const controlObj = Object.assign({}, obj);

                    // Modify object properties for control state
                    if (attr === 'Power') {
                        // For Zigbee Power: boolean switch, not power consumption in watts
                        controlObj.data.common = {
                            type: 'boolean',
                            role: 'switch',
                            read: true,
                            write: true,
                            name: `${client.id} ${prefix ? `${prefix} ` : ''}${path.join(' ')} ${attr} Control`,
                        };
                        // Convert numeric power value (0/1) to boolean for control state
                        const controlVal = Boolean(val);
                        this.updateState(controlObj, controlVal);
                    } else if (attr === 'Dimmer') {
                        // For Zigbee Dimmer: ensure it's writable
                        (controlObj.data as ioBroker.StateObject).common.write = true;
                        controlObj.data.common.name = `${client.id} ${prefix ? `${prefix} ` : ''}${path.join(' ')} ${attr} Control`;
                        this.updateState(controlObj, val);
                    }

                    this.adapter.log.debug(`Created Zigbee control state for device ${deviceId}: ${controlObj.id}`);
                }
            } else {
                // not in list, auto insert
                // tele/sonoff/SENSOR  tele/sonoff/STATE => read only
                // stat/sonoff/RESULT => read,write

                const parts = topic.split('/');
                // auto generate objects
                if (
                    (parts[0] === 'tele' &&
                        ((this.config.TELE_SENSOR && parts[2] === 'SENSOR') ||
                            (this.config.STAT_RESULT && parts[2] === 'RESULT') ||
                            (this.config.TELE_STATE && parts[2] === 'STATE') ||
                            (this.config.TELE_MARGINS && parts[2] === 'MARGINS') ||
                            // undefined for instances created before the option existed
                            (this.config.TELE_SWITCH !== false && parts[2] === 'SWITCH'))) ||
                    (parts[0] === 'stat' && this.config.STAT_RESULT && parts[2] === 'RESULT') ||
                    // JSON of an additional topic of the configuration (#281)
                    this.isCustomTopic(parts[parts.length - 1])
                ) {
                    let val = data[attr];
                    const replaceAttr = attr;
                    const attributes: ioBroker.StateCommon = {
                        role: 'value',
                        read: true,
                        // RESULT is the answer to a command, so it can be controlled
                        write: parts[2] === 'RESULT',
                        type: typeof val as ioBroker.CommonType,
                        name: `${client.id} ${prefix ? `${prefix} ` : ''}${path.length ? `${path.join(' ')} ` : ''} ${replaceAttr}`,
                    };

                    if (!['number', 'string', 'boolean'].includes(attributes.type)) {
                        attributes.type = 'string';
                        val = (val || '').toString();
                    }

                    // with "Create object tree" the group is in the prefix
                    const group = path.length ? path : prefix.endsWith('.Wifi') ? ['Wifi'] : [];
                    const autoRole = autoRoles[[...group, attr].join('_')];
                    if (autoRole) {
                        attributes.role = autoRole.role;
                        if (autoRole.unit) {
                            attributes.unit = autoRole.unit;
                        }
                    } else if (attributes.type === 'string') {
                        attributes.role = 'text';
                    } else if (attributes.type === 'boolean') {
                        // "switch" and "state" would be taken by the type-detector for a light or a socket
                        attributes.role = attributes.write ? 'switch.setting' : 'indicator';
                    } else if (attributes.write) {
                        // "level" would be taken by the type-detector for a dimmer or a blind
                        attributes.role = 'state';
                    }

                    // js-controller refuses an ID with a dot at the end, e.g. "Zaehler Nr." of a smart meter
                    const id = `${this.adapter.namespace}.${client.iobId}.${prefix ? `${prefix}.` : ''}${path.length ? `${path.join('_')}_` : ''}${replaceAttr.replace(/\.$/, '_')}`;
                    const obj: Task = {
                        id,
                        data: {
                            _id: id,
                            common: attributes,
                            native: {},
                            type: 'state',
                        },
                        legacyRoles: autoLegacyRoles,
                    };
                    (obj.data as ioBroker.StateObject).common.name =
                        `${client.id} ${prefix ? `${prefix} ` : ''}${path.length ? `${path.join(' ')} ` : ''} ${replaceAttr}`;

                    // Sync .STATE.POWER -> .POWER
                    if (obj.id.includes('.STATE.POWER')) {
                        const powerId = obj.id.replace('.STATE.POWER', '.POWER');
                        obj.callback = () =>
                            this.syncPowerState(powerId, val ?? null).catch(err =>
                                this.warnRepeated(powerId, `Cannot sync "${powerId}": ${err.message}`),
                            );
                    }
                    this.updateState(obj, val);
                }
            }
        }
    }

    /** A device which sends is reachable. The bridge also receives stored messages of devices which are offline */
    protected isReachable(_client: MQTTClient, _packet?: MQTTPacket): boolean {
        return true;
    }

    protected async receivedTopic(packet: MQTTPacket, client: MQTTClient): Promise<void> {
        if (!packet) {
            this.adapter.log.warn(`Empty packet received: ${JSON.stringify(packet)}`);
            return;
        }

        // Last will topic: "Online" is published by the device itself, "Offline" by the broker
        // if the device is gone. With the built-in broker the connection state is used instead,
        // but in bridge mode this is the only way to detect that a device disappeared.
        if (packet.topic.endsWith('/LWT')) {
            const lwt = packet.payload.toString('utf8').trim().toLowerCase();
            this.adapter.log.debug(`Client [${client.id}] received: ${packet.topic} = ${lwt}`);
            // empty: the stored message was deleted at the broker, this tells nothing about the device
            if (lwt) {
                await this.updateAlive(client, lwt !== 'offline');
            }
            return;
        }

        // The last will of a closed connection with another topic than LWT, e.g. "<device>/connected" of OpenBeken, is
        // not a sign of life
        if (!client._closing && this.isReachable(client, packet)) {
            await this.updateAlive(client, true);
        }

        // All messages wait till the setting is read, else the ones which do not need it would overtake the others
        const readColorsId = `${this.adapter.namespace}.${client.iobId}.modeReadColors`;
        this.cachedReadColors[readColorsId] ||= this.adapter.getForeignStateAsync(readColorsId).then(
            state => !!state?.val,
            () => false,
        );
        client._readColors = await this.cachedReadColors[readColorsId];

        if (client._will?.topic && packet.topic === client._will.topic) {
            client._will.payload = packet.payload;
            return;
        }

        let val = packet.payload.toString('utf8');
        this.adapter.log.debug(`Client [${client.id}] received: ${packet.topic} = ${val}`);

        client._map ||= {};

        const parts = packet.topic.split('/');

        // Tasmota: <prefix>/<topic>/... (tele/kitchen/STATE), OpenBeken: <topic>/... (kitchen/connected), #647
        client._fallBackName ||= ['tele', 'stat', 'cmnd'].includes(parts[0]) ? parts[1] : parts[0];

        let stateId = parts.pop() || '';

        // Handle OpenBeken topics with /get or /set suffix
        // e.g., devicename/led_enableAll/get -> stateId should be led_enableAll
        if ((stateId === 'get' || stateId === 'set') && parts.length > 0) {
            const possibleStateId = parts[parts.length - 1];
            if (possibleStateId && possibleStateId.startsWith('led_') && types[possibleStateId]) {
                stateId = parts.pop() || ''; // Use led_enableAll instead of get/set
            }
        }

        if (val.includes('nan')) {
            val = val.replace(/:nan,/g, ':"NaN",').replace(/:nan}/g, ':"NaN"}').replace(/:nan]/g, ':"NaN"]');
        }

        if (stateId === 'RESULT') {
            // ignore: stat/Sonoff/RESULT = {"POWER":"ON"}
            // testserver.js reports error, so reject above cmd
            const str = val.replace(/\s+/g, '');
            const power = str.match(/^\{"POWER":"([^"]*)"\}/);
            if (power && parseOnOff(power[1], client._stateTexts) !== undefined) {
                return;
            }

            // answer to StateText1/StateText2: {"StateText1":"AUS"} - remember how the device names OFF and ON
            if (str.startsWith('{"StateText')) {
                try {
                    client._stateTexts ||= {};
                    if (learnStateTexts(JSON.parse(val), client._stateTexts)) {
                        this.adapter.log.debug(
                            `Client [${client.id}] uses "${client._stateTexts.on || 'ON'}"/"${client._stateTexts.off || 'OFF'}" for ON/OFF`,
                        );
                        return;
                    }
                } catch (e) {
                    this.warnParseError(client, stateId, val, e);
                    return;
                }
            }

            if (parts[0] === 'stat' || parts[0] === 'tele') {
                try {
                    if (this.config.OBJ_TREE) {
                        this.checkData(client, packet.topic, 'RESULT', JSON.parse(val));
                    } else {
                        this.checkData(client, packet.topic, NO_PREFIX, JSON.parse(val));
                    }
                } catch (e) {
                    this.warnParseError(client, stateId, val, e);
                }
            }
            return;
        }

        // tele/sonoff_4ch/STATE = {"Time":"2017-10-02T19:26:06", "Uptime":0, "Vcc":3.226, "POWER1":"OFF", "POWER2":"OFF", "POWER3":"OFF", "POWER4":"OFF", "Wifi":{"AP":1, "SSId":"AAA", "RSSI": 15}}
        // tele/sonoff/SENSOR    = {"Time":"2017-10-05T17:43:19", "DS18x20":{"DS1":{"Type":"DS18B20", "Address":"28FF9A9876815022A", "Temperature":12.2}}, "TempUnit":"C"}
        // tele/sonoff5/SENSOR   = {"Time":"2017-10-03T14:02:25", "AM2301-14":{"Temperature":21.6, "Humidity":54.7}, "TempUnit":"C"}
        // tele/sonoff/SENSOR    = {"Time":"2018-02-23T17:36:59", "Analog0":298}
        if (parts[0] === 'tele' && stateId.match(/^(RESULT|STATE|SENSOR|WAKEUP)\d?$/)) {
            try {
                if (this.config.OBJ_TREE) {
                    if (stateId.match(/^(STATE)\d?$/)) {
                        this.checkData(client, packet.topic, 'STATE', JSON.parse(val));
                    } else if (stateId.match(/^(SENSOR)\d?$/)) {
                        this.checkData(client, packet.topic, 'SENSOR', JSON.parse(val));
                    } else if (stateId.match(/^(WAKEUP)\d?$/)) {
                        this.checkData(client, packet.topic, 'WAKEUP', JSON.parse(val));
                    } else if (stateId.match(/^(RESULT)\d?$/)) {
                        this.checkData(client, packet.topic, 'RESULT', JSON.parse(val));
                    }
                } else {
                    this.checkData(client, packet.topic, NO_PREFIX, JSON.parse(val));
                }
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (parts[0] === 'tele' && stateId.match(/^INFO\d?$/)) {
            // tele/SonoffPOW/INFO1 = {"Module":"Sonoff Pow", "Version":"5.8.0", "FallbackTopic":"SonoffPOW", "GroupTopic":"sonoffs"}
            // tele/SonoffPOW/INFO2 = {"WebServerMode":"Admin", "Hostname":"Sonoffpow", "IPAddress":"192.168.2.182"}
            // tele/SonoffPOW/INFO3 = {"RestartReason":"Software/System restart"}
            try {
                this.checkData(client, packet.topic, 'INFO', JSON.parse(val));
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (parts[0] === 'tele' && stateId.match(/^(ENERGY)\d?$/)) {
            // tele/sonoff_4ch/ENERGY = {"Time":"2017-10-02T19:24:32", "Total":1.753, "Yesterday":0.308, "Today":0.205, "Period":0, "Power":3, "Factor":0.12, "Voltage":221, "Current":0.097}
            try {
                this.checkData(client, packet.topic, 'ENERGY', JSON.parse(val));
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (parts[0] === 'tele' && stateId.match(/^(MARGINS)\d?$/)) {
            // tele/sonoffPOW/MARGINS = {"Time":"2020-04-23T10:15:00","PowerLow":100,"PowerHigh":2000,"PowerDelta":50}
            try {
                this.checkData(client, packet.topic, 'MARGINS', JSON.parse(val));
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (parts[0] === 'tele' && stateId === 'SWITCH') {
            // Remote controls, e.g. eWeLink R5 with the Berry script Tasmota-eWeLinkRemote (#515):
            // tele/tasmota_B58068/SWITCH = {"Button1":{"Action":"hold"},"Signal":-61,"DeviceId":"5AC87680","DeviceType":"R5","Sequence":19,"Timestamp":1770919852}
            try {
                const data = JSON.parse(val) as Record<string, unknown>;
                // The states are written in this order: the button comes last, so a script triggered by
                // it reads the DeviceId of the same press
                const buttonsLast = Object.fromEntries([
                    ...Object.entries(data).filter(([key]) => !/^Button\d+$/.test(key)),
                    ...Object.entries(data).filter(([key]) => /^Button\d+$/.test(key)),
                ]);
                this.checkData(client, packet.topic, this.config.OBJ_TREE ? 'SWITCH' : NO_PREFIX, buttonsLast);
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (parts[0] === 'stat' && stateId === 'STATUS10') {
            // stat/device/STATUS10 = {"StatusSNS":{"Time":"...","Switch2":"ON","Switch3":"OFF",...}}
            // This is the same data as the periodic tele/.../SENSOR telemetry, just requested on demand,
            // so it must land under the exact same state IDs - using "SENSOR" here too (with OBJ_TREE
            // on) avoids creating a second, duplicate copy of e.g. the ENERGY reading.
            try {
                const data = JSON.parse(val) as { StatusSNS?: Record<string, unknown> };
                if (data.StatusSNS && typeof data.StatusSNS === 'object') {
                    this.checkData(client, packet.topic, this.config.OBJ_TREE ? 'SENSOR' : NO_PREFIX, data.StatusSNS);
                }
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (parts[0] === 'stat' && stateId === 'STATUS5') {
            // stat/device/STATUS5 = {"StatusNET":{"Hostname":"...","IPAddress":"...",...}}
            try {
                const data = JSON.parse(val) as { StatusNET?: Record<string, unknown> };
                if (data.StatusNET && typeof data.StatusNET === 'object') {
                    this.checkData(client, packet.topic, 'INFO', data.StatusNET);
                }
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (parts[0] === 'stat' && stateId === 'STATUS2') {
            // stat/device/STATUS2 = {"StatusFWR":{"Version":"...","Hardware":"...",...}}
            try {
                const data = JSON.parse(val) as { StatusFWR?: Record<string, unknown> };
                if (data.StatusFWR && typeof data.StatusFWR === 'object') {
                    this.checkData(client, packet.topic, 'INFO', data.StatusFWR);
                }
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
        } else if (types[stateId]) {
            // /ESP_BOX/BM280/Pressure = 1010.09
            // /ESP_BOX/BM280/Humidity = 42.39
            // /ESP_BOX/BM280/Temperature = 25.86
            // /ESP_BOX/BM280/Approx. Altitude = 24

            // cmnd/sonoff/POWER
            // stat/sonoff/POWER

            if (types[stateId]) {
                const id = `${this.adapter.namespace}.${client.iobId}.${stateId.replace(/[-.+\s]+/g, '_').replace(FORBIDDEN_CHARS, '_')}`;
                const obj: Task = {
                    id,
                    data: {
                        _id: id,
                        common: {
                            name: `${client.id} ${stateId}`,
                            ...types[stateId],
                        },
                        native: {},
                        type: 'state',
                    },
                    legacyRoles: legacyRoles[stateId],
                };

                // push only new objects
                this.updateState(obj, async (): Promise<void> => {
                    if ((obj.data as ioBroker.StateObject).common.type === 'number') {
                        await this.adapter.setStateAsync(id, parseFloat(val), true);
                    } else if ((obj.data as ioBroker.StateObject).common.type === 'boolean') {
                        const on = parseOnOff(val, client._stateTexts);
                        if (on !== undefined) {
                            await this.adapter.setStateAsync(id, on, true);
                        }
                    } else {
                        await this.adapter.setStateAsync(id, val, true);
                    }

                    // Store topic mapping for state changes
                    let mappedTopic = packet.topic;
                    if (mappedTopic.endsWith('/get') && stateId.startsWith('led_')) {
                        // OpenBeken: devicename/led_enableAll/get -> cmnd/devicename/led_enableAll
                        // (<device>/<x>/set is only handled for numeric channels by OpenBeken)
                        mappedTopic = `cmnd/${parts.join('/')}/${stateId}`;
                    } else if (mappedTopic.endsWith('/get')) {
                        mappedTopic = mappedTopic.replace(/\/get$/, '/set');
                    } else if (parts[0] === 'stat' || parts[0] === 'tele') {
                        // Convert stat/tele topics to cmnd for outgoing commands.
                        // Only the first and the last part are replaced, so nested full topics
                        // like tele/house/floor/device/POWER stay intact
                        mappedTopic = mappedTopic.replace(/^\w+\//, 'cmnd/').replace(/\/[^/]+$/, `/${stateId}`);
                    } else if (stateId.startsWith('led_')) {
                        // OpenBeken without suffix: devicename/led_enableAll -> cmnd/devicename/led_enableAll
                        mappedTopic = `cmnd/${packet.topic}`;
                    }
                    client._map[stateId] = mappedTopic;
                });
            }
        } else if (this.isCustomTopic(stateId)) {
            await this.processCustomTopic(client, packet.topic, stateId, val);
        } else {
            this.adapter.log.debug(`Client [${client.id}] ignores the unknown topic ${packet.topic}`);
        }
    }

    /**
     * Stores the message of an additional topic of the configuration (#281). JSON is processed like a
     * SENSOR telegram under the name of the topic, e.g. "Motion_State" ("Motion.State" with "Create
     * object tree"). A plain value becomes a read-only state with the name of the topic, its type is
     * detected from the first value: stat/sonoff/PIR1 = ON -> "PIR1" (boolean).
     *
     * @param client the device
     * @param topic full topic, e.g. "stat/sonoff/PIR1"
     * @param stateId last part of the topic, e.g. "PIR1"
     * @param val payload
     */
    private async processCustomTopic(client: MQTTClient, topic: string, stateId: string, val: string): Promise<void> {
        const name = stateId.replace(/[-.+\s]+/g, '_').replace(FORBIDDEN_CHARS, '_');
        const text = val.trim();

        if (text.startsWith('{')) {
            try {
                const data = JSON.parse(text);
                if (this.config.OBJ_TREE) {
                    this.checkData(client, topic, name, data);
                } else {
                    this.checkData(client, topic, NO_PREFIX, data, undefined, [name]);
                }
            } catch (e) {
                this.warnParseError(client, stateId, val, e);
            }
            return;
        }

        const id = `${this.adapter.namespace}.${client.iobId}.${name}`;
        let type = this.cachedCustomTypes[id];
        if (!type) {
            // A state of an earlier run (or changed by the user) keeps its type
            const obj = await this.adapter.getForeignObjectAsync(id);
            type =
                this.cachedCustomTypes[id] ||
                (obj?.type === 'state' && ['number', 'boolean', 'string'].includes(obj.common.type)
                    ? obj.common.type
                    : detectValueType(text, client._stateTexts));
            this.cachedCustomTypes[id] = type;
        }

        const value = convertValue(text, type, client._stateTexts);
        if (value === undefined) {
            this.adapter.log.debug(`Client [${client.id}] ignores "${text}" of ${topic}, it is not a ${type}`);
            return;
        }

        this.updateState(
            {
                id,
                data: {
                    _id: id,
                    common: {
                        name: `${client.id} ${stateId}`,
                        type,
                        role: type === 'boolean' ? 'indicator' : type === 'number' ? 'value' : 'text',
                        read: true,
                        write: false,
                    },
                    native: {},
                    type: 'state',
                },
            },
            value,
        );
    }
}
