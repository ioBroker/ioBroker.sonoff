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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_fs_1 = require("node:fs");
const mqtt_1 = __importDefault(require("mqtt"));
const mqttBase_1 = __importStar(require("./mqttBase"));
/**
 * Where the name of a device comes from. A name from a less reliable source never overwrites
 * a name from a better one, so devices are not renamed back and forth with every message.
 */
const NAME_PRIORITY = {
    /** Fallback: the topic itself */
    topic: 0,
    /** "Hostname" from tele/.../STATE, tele/.../INFO2 or stat/.../STATUS5 */
    hostname: 1,
    /** "MqttClient" from stat/.../STATUS6 - the same name as with the built-in broker */
    mqttClient: 2,
};
const TASMOTA_PREFIXES = ['tele', 'stat', 'cmnd'];
// "tele/#" and "stat/#" are the standard full topics, "+/tele/+" and "+/stat/+" the device-first ones
const DEFAULT_TOPICS = ['tele/#', 'stat/#', '+/tele/+', '+/stat/+'];
const NAME_TIMEOUT_MS = 30_000;
/** A device which has just connected may not have subscribed to its commands yet, so it is asked a second time */
const NAME_RETRY_MS = 5_000;
/** The broker sends the stored (retained) messages right after the subscription, so they have arrived by then */
const STORED_MESSAGES_MS = 10_000;
const TASKS_TIMEOUT_MS = 5_000;
const MAX_PENDING_MESSAGES = 100;
/**
 * MQTT bridge: connects as a client to an existing (external) MQTT broker
 * instead of starting an own broker. All message processing is shared with the
 * server implementation via MQTTBase.
 */
class MQTTBridge extends mqttBase_1.default {
    mqttClient = null;
    deviceNames = {};
    /** Names from a less reliable source, used only if the device does not answer "Status 6" */
    candidateNames = {};
    pendingMessages = {};
    pendingTimers = {};
    tasmotaTopics = new Set();
    topicFormats = {};
    reportedConflicts = new Set();
    /** Topics of the devices whose last will is "Offline" */
    offlineTopics = new Set();
    /** Connection errors which were logged since the last connection, the client retries every 5 seconds */
    reportedErrors = new Set();
    /** The connection to the broker was established and is not reported as lost yet */
    brokerConnected = false;
    stopping = false;
    connectedAt = 0;
    /** Topics of the devices which were alive when the connection to the broker was lost */
    lostTopics = new Set();
    restoreTimer;
    /** All messages are processed strictly one after another */
    queue = Promise.resolve();
    constructor(adapter) {
        super(adapter);
        if (!this.config.externalBrokerUrl) {
            this.adapter.log.error('External broker URL is not configured');
            return;
        }
        this.connect();
    }
    async destroy() {
        this.stopping = true;
        this.brokerConnected = false;
        this.adapter.clearTimeout(this.restoreTimer);
        this.forgetAllPending();
        // wait till the currently processed message is done
        await this.queue.catch(() => { });
        if (this.mqttClient) {
            for (const id in this.clients) {
                await this.setAlive(this.clients[id].iobId, false);
            }
            await this.adapter.setStateAsync('info.connection', '', true);
            // without connection there is nothing to finish, the attempt to connect must be stopped at once
            await new Promise(resolve => this.mqttClient.end(!this.mqttClient.connected, {}, () => resolve()));
            this.mqttClient = null;
        }
    }
    /** In bridge mode info.connection shows the URL of the external broker, not the devices */
    async updateConnectionState() {
        // nothing to do, the state is set when the connection to the broker is established or lost
    }
    sendState2Client(client, topic, state, qos, retain) {
        const brokerTopic = this.toBrokerTopic(topic);
        this.adapter.log.debug(`Send to external broker "${client.id}": ${brokerTopic} = ${state}`);
        this.publish(brokerTopic, state === null ? 'null' : (state?.toString() ?? ''), { qos, retain: !!retain });
    }
    /**
     * The only place where messages are sent. Without connection the MQTT client would store them and send
     * all of them as soon as the broker is back, so a device could be switched hours later.
     */
    publish(topic, payload, options) {
        if (!this.mqttClient?.connected) {
            this.adapter.log.debug(`Not connected to the external broker, message is discarded: ${topic}`);
            return;
        }
        this.mqttClient.publish(topic, payload, options);
    }
    async onStateChange(id, state) {
        if (this.mqttClient?.connected) {
            return super.onStateChange(id, state);
        }
        // like the built-in server for a device which is not connected
        if (!this.config.ignoreNotConnectedWarnings) {
            this.adapter.log.info(`Not connected to the external MQTT broker, command is discarded: ${id}`);
        }
    }
    sendCommand(iobId, command, payload, retain) {
        return !!this.mqttClient?.connected && super.sendCommand(iobId, command, payload, retain);
    }
    normalizeUrl(url) {
        if (!url.includes('://')) {
            return `mqtt://${url}`;
        }
        return url;
    }
    /** Topics to subscribe to. Can be configured, e.g. to support other full topics or OpenBeken devices */
    getSubscriptions() {
        const topics = (this.config.externalBrokerTopics || '')
            .split(/[,;\s]+/)
            .map(topic => topic.trim())
            .filter(topic => topic);
        return topics.length ? topics : DEFAULT_TOPICS;
    }
    /** Read an optional certificate file for encrypted connections */
    readCertificate(path, name) {
        if (!path) {
            return undefined;
        }
        try {
            return (0, node_fs_1.readFileSync)(path);
        }
        catch (err) {
            this.adapter.log.error(`Cannot read ${name} "${path}": ${err.message}`);
            return undefined;
        }
    }
    getConnectOptions() {
        const options = {
            username: this.config.externalBrokerUser || undefined,
            password: this.config.externalBrokerPassword || undefined,
            clientId: this.config.externalBrokerClientId || `iobroker_sonoff_${this.adapter.namespace}`,
            keepalive: parseInt(this.config.externalBrokerKeepalive, 10) || 60,
            clean: this.config.externalBrokerCleanSession !== false,
            reconnectPeriod: 5000,
            // e.g. "Server unavailable" while the broker is starting
            reconnectOnConnackError: true,
            // The adapter subscribes after every connection. If the client did it, it would skip the subscription
            // with a resumed session (clean session off), and the broker would not send the stored last wills
            resubscribe: false,
        };
        // Certificates are only used for encrypted connections: mqtts://, ssl://, tls://, wss://
        if (this.normalizeUrl(this.config.externalBrokerUrl).includes('s://')) {
            options.rejectUnauthorized = this.config.externalBrokerRejectUnauthorized !== false;
            options.ca = this.readCertificate(this.config.externalBrokerCaPath, 'CA certificate');
            options.cert = this.readCertificate(this.config.externalBrokerCertPath, 'client certificate');
            options.key = this.readCertificate(this.config.externalBrokerKeyPath, 'client key');
        }
        return options;
    }
    connect() {
        const url = this.normalizeUrl(this.config.externalBrokerUrl);
        const subscriptions = this.getSubscriptions();
        this.adapter.log.info(`Connecting to external MQTT broker: ${url}`);
        this.mqttClient = mqtt_1.default.connect(url, this.getConnectOptions());
        this.mqttClient.on('connect', () => {
            this.brokerConnected = true;
            this.connectedAt = Date.now();
            this.reportedErrors.clear();
            this.adapter.clearTimeout(this.restoreTimer);
            this.restoreTimer = this.adapter.setTimeout(() => {
                this.queue = this.queue
                    .then(() => this.restoreAlive())
                    .catch(err => this.adapter.log.error(`Cannot update the devices: ${err.message}`));
            }, STORED_MESSAGES_MS);
            this.adapter.log.info(`Connected to external MQTT broker ${url}`);
            this.adapter
                .setStateAsync('info.connection', url, true)
                .catch(err => this.adapter.log.error(`Cannot set connection state: ${err}`));
            this.mqttClient.subscribe(subscriptions, { qos: this.config.defaultQoS }, err => {
                if (err) {
                    this.adapter.log.error(`Cannot subscribe to external broker: ${err.message}`);
                }
                else {
                    this.adapter.log.info(`Subscribed to ${subscriptions.join(', ')}`);
                }
            });
            this.updateClients().catch(err => this.adapter.log.error(`Cannot update clients: ${err.message}`));
        });
        this.mqttClient.on('message', (topic, payload, packet) => {
            // else the device would stay alive after the stop
            if (this.stopping) {
                return;
            }
            // Some brokers set the flag for all messages, e.g. the ioBroker MQTT adapter with the option for it
            const retain = packet.retain && Date.now() - this.connectedAt < STORED_MESSAGES_MS;
            // Devices are created and renamed asynchronously, so the messages must not overlap
            this.queue = this.queue
                .then(() => this.handleExternalMessage(topic, payload, { qos: packet.qos, retain }))
                .catch(err => this.adapter.log.error(`Cannot handle external message: ${err.message}`));
        });
        this.mqttClient.on('error', (err) => {
            // a host with several addresses gives an AggregateError without message
            const text = `External MQTT broker error: ${err.message || err.code}`;
            if (this.reportedErrors.has(text)) {
                this.adapter.log.debug(text);
                return;
            }
            this.reportedErrors.add(text);
            this.adapter.log.error(`${text}. Repeated errors are logged as debug till the connection is established`);
        });
        // also called after every unsuccessful attempt to connect
        this.mqttClient.on('close', () => {
            this.adapter.log.debug('External MQTT broker connection closed');
            // Commands with QoS 1 or 2 which were not confirmed: the client would send them with the next connection
            for (const messageId of Object.keys(this.mqttClient?.outgoing || {})) {
                this.mqttClient.removeOutgoingMessage(Number(messageId));
            }
            if (this.brokerConnected) {
                this.brokerConnected = false;
                this.adapter.clearTimeout(this.restoreTimer);
                this.adapter.log.warn('Connection to the external MQTT broker lost. Commands are discarded till it is established again');
                // after the messages which are still in the queue
                this.queue = this.queue
                    .then(() => this.handleConnectionLost())
                    .catch(err => this.adapter.log.error(`Cannot update the devices: ${err.message}`));
            }
            this.adapter
                .setStateAsync('info.connection', '', true)
                .catch(err => this.adapter.log.error(`Cannot set connection state: ${err}`));
        });
        this.mqttClient.on('reconnect', () => {
            this.adapter.log.debug('Reconnecting to external MQTT broker...');
        });
    }
    /**
     * No device can be reached without the broker. After the reconnection the broker sends the stored last
     * wills, so the devices which are online become alive again.
     */
    async handleConnectionLost() {
        // The question for the name was lost, it is asked again with the next message. The messages are not kept: after
        // a long outage e.g. the press of a button would be stored like a new one
        this.forgetAllPending();
        await this.waitForTasks();
        for (const client of Object.values(this.clients)) {
            const alive = await this.adapter.getForeignStateAsync(`${this.adapter.namespace}.${client.iobId}.alive`);
            if (alive?.val) {
                this.lostTopics.add(client._fallBackName || '');
                await this.updateAlive(client, false);
            }
        }
    }
    /**
     * Some devices have no stored LWT message, e.g. Tasmota with SetOption104 or OpenBeken, whose last will has another
     * topic. They would stay not reachable until their next message, so after the reconnection they get the state from
     * before the outage.
     */
    async restoreAlive() {
        for (const client of Object.values(this.clients)) {
            if (this.lostTopics.has(client._fallBackName || '') && this.isReachable(client)) {
                await this.updateAlive(client, true);
            }
        }
        this.lostTopics.clear();
    }
    /** The objects are created in the background. Wait for it, so nothing is written with an outdated name or state */
    async waitForTasks() {
        const end = Date.now() + TASKS_TIMEOUT_MS;
        while (this.tasks.length && Date.now() < end) {
            await new Promise(resolve => setImmediate(resolve));
        }
    }
    /** Forget the messages of an unknown device, it is asked again for its name with the next message */
    forgetPending(topicPrefix) {
        this.adapter.clearTimeout(this.pendingTimers[topicPrefix]);
        delete this.pendingTimers[topicPrefix];
        delete this.pendingMessages[topicPrefix];
        delete this.candidateNames[topicPrefix];
    }
    forgetAllPending() {
        for (const topicPrefix of Object.keys(this.pendingMessages)) {
            this.forgetPending(topicPrefix);
        }
    }
    /**
     * Determine which device a topic belongs to and how the full topic is built:
     * - tele/device/STATE                 => device, standard
     * - tele/house/floor/dev/STATE        => house/floor/dev, standard (nested full topics)
     * - device/tele/STATE                 => device, device-first (full topic %topic%/%prefix%/)
     * - gateway/tele/device/STATE         => device, standard with the prefix "gateway"
     * - device/led_enableAll/get          => device, no tasmota structure (OpenBeken)
     */
    analyzeTopic(topic) {
        const parts = topic.split('/');
        const index = parts.findIndex(part => TASMOTA_PREFIXES.includes(part));
        const command = parts[parts.length - 1];
        // the prefix is the first part: tele/device/STATE
        if (index === 0) {
            return {
                device: parts.length > 2 ? parts.slice(1, -1).join('/') : '',
                structure: 'standard',
                prefix: '',
                standardTopic: topic,
            };
        }
        // the prefix stands directly before the command: device/tele/STATE
        if (index > 0 && index === parts.length - 2) {
            const device = parts.slice(0, index).join('/');
            return {
                device,
                structure: 'device-first',
                prefix: '',
                standardTopic: `${parts[index]}/${device}/${command}`,
            };
        }
        // something stands in front of the full topic: gateway/tele/device/STATE
        if (index > 0) {
            const device = parts.slice(index + 1, -1).join('/');
            return {
                device,
                structure: 'standard',
                prefix: parts.slice(0, index).join('/'),
                standardTopic: `${parts[index]}/${device}/${command}`,
            };
        }
        return { device: parts[0] || '', standardTopic: topic };
    }
    /** Convert a standard topic (cmnd/device/POWER) into the structure and prefix the device uses */
    toBrokerTopic(topic) {
        const parts = topic.split('/');
        if (parts.length < 3 || !TASMOTA_PREFIXES.includes(parts[0])) {
            return topic;
        }
        const device = parts.slice(1, -1).join('/');
        const format = this.topicFormats[device];
        if (!format) {
            return topic;
        }
        const command = parts[parts.length - 1];
        const fullTopic = format.structure === 'device-first'
            ? `${device}/${parts[0]}/${command}`
            : `${parts[0]}/${device}/${command}`;
        return format.prefix ? `${format.prefix}/${fullTopic}` : fullTopic;
    }
    publishCommand(device, command, payload) {
        this.publish(this.toBrokerTopic(`cmnd/${device}/${command}`), payload);
    }
    /** Ask the device for its MQTT client ID (stat/device/STATUS6), as long as it has only a less reliable name */
    requestName(topicPrefix) {
        const priority = this.deviceNames[topicPrefix]?.priority ?? NAME_PRIORITY.topic;
        if (this.tasmotaTopics.has(topicPrefix) && priority < NAME_PRIORITY.mqttClient) {
            this.publishCommand(topicPrefix, 'Status', '6');
        }
    }
    toPacket(topic, payload, packet) {
        return {
            topic,
            payload,
            qos: packet.qos,
            retain: packet.retain,
            messageId: 0,
        };
    }
    /**
     * Find the name of the device in the payload of a message.
     * The topic must be the standard topic, e.g. tele/device/STATE
     */
    detectDeviceName(topic, payload) {
        const text = payload.toString('utf8');
        if (!text.startsWith('{')) {
            return null;
        }
        let data;
        try {
            data = JSON.parse(text);
        }
        catch {
            return null;
        }
        // stat/device/STATUS6 = {"StatusMQT":{"MqttClient":"DVES_123456", ...}}
        // Names with "%" are unresolved templates, e.g. the answer to the command "Hostname" is "%s-%04d"
        const isValidName = (name) => typeof name === 'string' && !!name && !name.includes('%');
        const mqttClient = data.StatusMQT?.MqttClient;
        if (topic.startsWith('stat/') && isValidName(mqttClient)) {
            return { name: mqttClient, priority: NAME_PRIORITY.mqttClient };
        }
        // stat/device/STATUS5 = {"StatusNET":{"Hostname":"tasmota-1234", ...}}
        const netHostname = data.StatusNET?.Hostname;
        if (/^stat\/.+\/STATUS5$/.test(topic) && isValidName(netHostname)) {
            return { name: netHostname, priority: NAME_PRIORITY.hostname };
        }
        // tele/device/STATE or tele/device/INFO2 = {..., "Hostname":"tasmota-1234", ...}
        // The answer to a command in stat/device/RESULT is ignored
        if (/^tele\/.+\/(STATE|INFO2)$/.test(topic) && isValidName(data.Hostname)) {
            return { name: data.Hostname, priority: NAME_PRIORITY.hostname };
        }
        return null;
    }
    async createClientForDevice(topicPrefix, deviceName) {
        const client = this.createPseudoClient(deviceName, topicPrefix);
        this.clients[client.id] = client;
        this.mappingClients[client.iobId] = client.id;
        this.createClient(client, () => { });
        await this.updateClients();
        this.adapter.log.debug(`Created device "${deviceName}" for topic "${topicPrefix}"`);
        // The external broker keeps running while the adapter restarts, so the devices do not
        // repeat their boot messages. Ask them for the information which is normally sent in INFO2/INFO3
        if (this.tasmotaTopics.has(topicPrefix)) {
            this.publishCommand(topicPrefix, 'Status', '5');
            this.publishCommand(topicPrefix, 'Status', '2');
            // Texts for OFF and ON, e.g. a German firmware sends "AUS"/"AN"
            this.publishCommand(topicPrefix, 'StateText1', '');
            this.publishCommand(topicPrefix, 'StateText2', '');
            // the device was named by its hostname or topic, the MQTT client ID can still come later
            this.requestName(topicPrefix);
        }
        return client;
    }
    async renameDevice(oldName, newName, topicPrefix, priority) {
        if (oldName === newName) {
            return;
        }
        if (this.clients[newName]) {
            const conflict = `${topicPrefix}=>${newName}`;
            if (!this.reportedConflicts.has(conflict)) {
                this.reportedConflicts.add(conflict);
                this.adapter.log.warn(`Cannot rename device "${oldName}" (topic: "${topicPrefix}") to "${newName}": another device with this name already exists`);
            }
            return;
        }
        this.adapter.log.info(`Renaming device "${oldName}" => "${newName}" (topic: "${topicPrefix}")`);
        const oldIobId = oldName.replace(mqttBase_1.FORBIDDEN_CHARS, '_');
        const newIobId = newName.replace(mqttBase_1.FORBIDDEN_CHARS, '_');
        const oldPrefix = `${this.adapter.namespace}.${oldIobId}`;
        const newPrefix = `${this.adapter.namespace}.${newIobId}`;
        await this.waitForTasks();
        // The device can have been known with the new name before, e.g. if it did not answer after the start of
        // the adapter. These objects can be changed by the user, so they stay as they are
        const knownObjects = await this.getStatesAndFolders(newPrefix);
        // The channel has the name, the icon and the color which the user has set, e.g. in the device manager
        const channel = await this.adapter.getForeignObjectAsync(oldPrefix);
        if (channel?.common && !(await this.adapter.getForeignObjectAsync(newPrefix))) {
            await this.adapter.setForeignObjectAsync(newPrefix, {
                type: 'channel',
                common: {
                    ...channel.common,
                    name: channel.common.name === oldName ? newName : channel.common.name,
                    statusStates: { onlineId: `${newPrefix}.alive` },
                },
                native: { ...channel.native, clientId: newName },
            });
        }
        // Create new client and update routing maps synchronously BEFORE the objects are moved.
        // This ensures incoming messages during the async object migration are routed
        // to the new client name immediately, not the old one.
        const newClient = this.createPseudoClient(newName, topicPrefix);
        // Preserve existing topic mappings so commands work immediately after rename
        if (this.clients[oldName]?._map) {
            newClient._map = { ...this.clients[oldName]._map };
        }
        this.createClient(newClient, () => { });
        delete this.clients[oldName];
        delete this.mappingClients[oldIobId];
        this.clients[newName] = newClient;
        this.mappingClients[newIobId] = newName;
        this.deviceNames[topicPrefix] = { name: newName, priority };
        const objects = await this.getStatesAndFolders(oldPrefix);
        for (const [oldId, obj] of Object.entries(objects)) {
            if (!obj) {
                continue;
            }
            const suffix = oldId.slice(oldPrefix.length);
            const newId = `${newPrefix}${suffix}`;
            // no new folder above known states, other adapters would see these states differently
            const isKnown = knownObjects[newId] ||
                (obj.type === 'folder' && Object.keys(knownObjects).some(id => id.startsWith(`${newId}.`)));
            if (!isKnown) {
                const { _id, ...objWithoutId } = obj;
                void _id;
                await this.adapter.setForeignObjectAsync(newId, objWithoutId);
            }
            if (obj.type === 'state') {
                const state = await this.adapter.getForeignStateAsync(oldId);
                if (state) {
                    // always confirmed, otherwise a discarded command would be sent now
                    await this.adapter.setForeignStateAsync(newId, state.val, true);
                }
            }
            await this.adapter.delForeignObjectAsync(oldId);
        }
        await this.adapter.delForeignObjectAsync(oldPrefix);
        await this.updateClients();
    }
    /** All states below a device and the folders above them, the folders first */
    async getStatesAndFolders(prefix) {
        return {
            ...(await this.adapter.getForeignObjectsAsync(`${prefix}.*`, 'folder')),
            ...(await this.adapter.getForeignObjectsAsync(`${prefix}.*`, 'state')),
        };
    }
    /**
     * Assign the detected name to a topic: create the device or rename an existing one.
     * With `force` a name from a less reliable source is used without waiting for the MQTT client ID.
     */
    async applyDeviceName(topicPrefix, name, priority, force) {
        const current = this.deviceNames[topicPrefix];
        if (priority >= NAME_PRIORITY.mqttClient) {
            delete this.candidateNames[topicPrefix];
        }
        else if (!current && !force && this.tasmotaTopics.has(topicPrefix)) {
            // After a restart the hostname comes first (tele/.../STATE), but the device could be named
            // by its MQTT client ID before. Wait for "Status 6", the message is buffered by the caller
            const candidate = this.candidateNames[topicPrefix];
            if (!candidate || priority >= candidate.priority) {
                this.candidateNames[topicPrefix] = { name, priority };
            }
            return;
        }
        if (current) {
            if (current.name === name) {
                if (priority > current.priority) {
                    current.priority = priority;
                }
                return;
            }
            if (priority < current.priority) {
                // do not rename the device because of a less reliable source
                return;
            }
            await this.renameDevice(current.name, name, topicPrefix, priority);
            return;
        }
        if (this.pendingTimers[topicPrefix]) {
            this.adapter.clearTimeout(this.pendingTimers[topicPrefix]);
            delete this.pendingTimers[topicPrefix];
        }
        const topicIobId = topicPrefix.replace(mqttBase_1.FORBIDDEN_CHARS, '_');
        if (topicIobId !== name.replace(mqttBase_1.FORBIDDEN_CHARS, '_')) {
            const existingObj = await this.adapter.getForeignObjectAsync(`${this.adapter.namespace}.${topicIobId}`);
            if (existingObj) {
                // The objects were created with the topic as fallback name => migrate them
                this.deviceNames[topicPrefix] = { name: topicPrefix, priority: NAME_PRIORITY.topic };
                await this.renameDevice(topicPrefix, name, topicPrefix, priority);
                // if the renaming was not possible, the device must exist with its old name
                await this.ensureClient(topicPrefix);
                await this.processPending(topicPrefix);
                return;
            }
        }
        this.deviceNames[topicPrefix] = { name, priority };
        await this.createClientForDevice(topicPrefix, name);
        await this.processPending(topicPrefix);
    }
    /** Make sure that a client exists for the current name of a topic */
    async ensureClient(topicPrefix) {
        const device = this.deviceNames[topicPrefix];
        if (device && !this.clients[device.name]) {
            await this.createClientForDevice(topicPrefix, device.name);
        }
    }
    /** Process the messages which arrived before the name of the device was known */
    async processPending(topicPrefix) {
        const pending = this.pendingMessages[topicPrefix];
        delete this.pendingMessages[topicPrefix];
        const device = this.deviceNames[topicPrefix];
        const client = device ? this.clients[device.name] : null;
        if (!pending?.length || !client) {
            return;
        }
        for (const msg of pending) {
            await this.receivedTopic(this.toPacket(msg.topic, msg.payload, msg.packet), client).catch(err => this.adapter.log.error(`Error processing buffered message: ${err.message}`));
        }
    }
    async fallbackToTopicPrefix(topicPrefix) {
        delete this.pendingTimers[topicPrefix];
        // the messages can be forgotten in the meantime, e.g. because the connection was lost
        if (this.deviceNames[topicPrefix] || !this.pendingMessages[topicPrefix]) {
            return;
        }
        const candidate = this.candidateNames[topicPrefix];
        // The device is switched off or sleeps (deep sleep), the broker sent only stored messages. The device can
        // already exist with its MQTT client ID, so it is not created a second time, but asked for its name when it
        // sends something
        if (this.hasOnlyStoredMessages(topicPrefix)) {
            const iobId = (candidate?.name || topicPrefix).replace(mqttBase_1.FORBIDDEN_CHARS, '_');
            if (!(await this.adapter.getForeignObjectAsync(`${this.adapter.namespace}.${iobId}`))) {
                this.adapter.log.debug(`"${topicPrefix}" does not answer, it is asked again when it sends something`);
                this.forgetPending(topicPrefix);
                return;
            }
        }
        if (candidate) {
            delete this.candidateNames[topicPrefix];
            this.adapter.log.debug(`No MQTT client ID received for "${topicPrefix}" within ${NAME_TIMEOUT_MS / 1000}s, using the hostname "${candidate.name}" as device name`);
            await this.applyDeviceName(topicPrefix, candidate.name, candidate.priority, true);
            return;
        }
        this.adapter.log.debug(`No device name received for "${topicPrefix}" within ${NAME_TIMEOUT_MS / 1000}s, using the topic as device name`);
        this.deviceNames[topicPrefix] = { name: topicPrefix, priority: NAME_PRIORITY.topic };
        await this.createClientForDevice(topicPrefix, topicPrefix);
        await this.processPending(topicPrefix);
    }
    /**
     * Not a message which the broker had stored, not a command, which is received with the subscription "#", not the
     * last will "Offline", which the broker sends for the device, and not the deletion of a stored message (empty)
     */
    isSentByDevice(topic, payload, packet) {
        const text = payload.toString('utf8').trim();
        return (!packet.retain &&
            !!text &&
            !topic.startsWith('cmnd/') &&
            !(topic.endsWith('/LWT') && text.toLowerCase() === 'offline'));
    }
    /** The still unknown device itself did not send anything yet */
    hasOnlyStoredMessages(topicPrefix) {
        return !!this.pendingMessages[topicPrefix]?.every(msg => !this.isSentByDevice(msg.topic, msg.payload, msg.packet));
    }
    /** Store a message till the name of the device is known */
    bufferMessage(topicPrefix, topic, payload, packet) {
        const isFirst = !this.pendingMessages[topicPrefix];
        // The device was switched off or slept until now, so it did not get the questions before
        const isAwake = this.isSentByDevice(topic, payload, packet) && this.hasOnlyStoredMessages(topicPrefix);
        if (isFirst || isAwake) {
            this.pendingMessages[topicPrefix] ||= [];
            this.adapter.clearTimeout(this.pendingTimers[topicPrefix]);
            delete this.pendingTimers[topicPrefix];
            // ask the device how its MQTT client is called
            this.requestName(topicPrefix);
        }
        const pending = this.pendingMessages[topicPrefix];
        if (pending.length >= MAX_PENDING_MESSAGES) {
            pending.shift();
        }
        pending.push({ topic, payload, packet });
        this.pendingTimers[topicPrefix] ||= this.adapter.setTimeout(() => {
            this.requestName(topicPrefix);
            this.pendingTimers[topicPrefix] = this.adapter.setTimeout(() => {
                this.queue = this.queue
                    .then(() => this.fallbackToTopicPrefix(topicPrefix))
                    .catch(err => this.adapter.log.error(`Cannot create device "${topicPrefix}": ${err.message}`));
            }, NAME_TIMEOUT_MS - NAME_RETRY_MS);
        }, NAME_RETRY_MS);
    }
    /** Remember whether the device is offline. Only its last will tells that, also if it was stored by the broker */
    updateOfflineTopics(topicPrefix, topic, payload, packet) {
        const isLastWill = topic.endsWith('/LWT') && !!payload.length;
        if (isLastWill && payload.toString('utf8').trim().toLowerCase() === 'offline') {
            this.offlineTopics.add(topicPrefix);
        }
        else if (this.offlineTopics.has(topicPrefix) && (isLastWill || this.isSentByDevice(topic, payload, packet))) {
            this.offlineTopics.delete(topicPrefix);
            // The device comes online for the first time since the start of the adapter, the stored values are outdated
            if (this.hasOnlyStoredMessages(topicPrefix)) {
                this.forgetPending(topicPrefix);
            }
        }
    }
    /** The stored messages of a device which is offline do not make it alive */
    isReachable(client, packet) {
        const topicPrefix = client._fallBackName || '';
        // after an outage only the last will, a new message or the timer make the device alive again
        return !this.offlineTopics.has(topicPrefix) && !(packet?.retain && this.lostTopics.has(topicPrefix));
    }
    async handleExternalMessage(topic, payload, packet) {
        const info = this.analyzeTopic(topic);
        const topicPrefix = info.device;
        if (!topicPrefix) {
            this.adapter.log.debug(`Ignore message with unexpected topic: ${topic}`);
            return;
        }
        if (info.structure) {
            this.tasmotaTopics.add(topicPrefix);
            this.topicFormats[topicPrefix] = { structure: info.structure, prefix: info.prefix || '' };
        }
        // process the message like it would come with the standard full topic
        topic = info.standardTopic;
        this.updateOfflineTopics(topicPrefix, topic, payload, packet);
        // The name of the device can be part of this message
        const detected = this.detectDeviceName(topic, payload);
        if (detected) {
            await this.applyDeviceName(topicPrefix, detected.name, detected.priority);
        }
        else if (!this.deviceNames[topicPrefix] && !this.tasmotaTopics.has(topicPrefix)) {
            // Devices which do not use the tasmota topics (e.g. OpenBeken) cannot be asked
            // for their name, so the topic is used immediately
            this.deviceNames[topicPrefix] = { name: topicPrefix, priority: NAME_PRIORITY.topic };
            await this.createClientForDevice(topicPrefix, topicPrefix);
            await this.processPending(topicPrefix);
        }
        const device = this.deviceNames[topicPrefix];
        if (device) {
            const client = this.clients[device.name];
            if (client) {
                await this.receivedTopic(this.toPacket(topic, payload, packet), client);
                // INFO1 is sent after every boot, e.g. after a firmware update. The external broker keeps
                // running, so the device is not created again and STATUS2/STATUS5 would only be requested
                // on the next adapter start - "INFO.Version" and the IP address would stay outdated.
                if (!packet.retain && this.tasmotaTopics.has(topicPrefix) && /^tele\/.+\/INFO1$/.test(topic)) {
                    this.publishCommand(topicPrefix, 'Status', '5');
                    this.publishCommand(topicPrefix, 'Status', '2');
                    this.requestName(topicPrefix);
                }
            }
            return;
        }
        // a command of another client (subscription "#") tells nothing about the device, it can also be a group topic
        if (!topic.startsWith('cmnd/')) {
            this.bufferMessage(topicPrefix, topic, payload, packet);
        }
    }
    createPseudoClient(id, fallBackName) {
        return {
            __secret: `${Date.now()}_${Math.round(Math.random() * 10000)}`,
            id,
            iobId: id.replace(mqttBase_1.FORBIDDEN_CHARS, '_'),
            cleanSession: true,
            _messages: [],
            _subsID: {},
            _subs: {},
            _resendonStart: null,
            _map: {},
            _fallBackName: fallBackName,
            publish: (packet) => {
                const pkts = Array.isArray(packet) ? packet : [packet];
                pkts.forEach(p => this.publish(this.toBrokerTopic(p.topic), p.payload, {
                    qos: p.qos || 0,
                    retain: p.retain || false,
                }));
            },
            connack: () => { },
            puback: () => { },
            pubrec: () => { },
            pubrel: () => { },
            pubcomp: () => { },
            unsuback: () => { },
            suback: () => { },
            pingresp: () => { },
            destroy: () => { },
            on: () => { },
            stream: { remoteAddress: 'external-broker', remotePort: 0 },
        };
    }
}
exports.default = MQTTBridge;
//# sourceMappingURL=bridge.js.map