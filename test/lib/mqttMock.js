/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const EventEmitter = require('node:events');

// ------------------------------------------------------------------------
// The bridge connects to a real broker with the "mqtt" package. Replace it
// with a fake client, so the message processing can be tested without network
// ------------------------------------------------------------------------
class FakeMqttClient extends EventEmitter {
    constructor() {
        super();
        this.published = [];
        this.subscriptions = [];
        // messages with QoS 1 or 2 which are not confirmed by the broker
        this.outgoing = {};
        // like the real client: set before the event "connect" and before the listeners of the adapter to "close"
        this.connected = false;
        this.on('connect', () => (this.connected = true));
        this.on('close', () => (this.connected = false));
    }

    subscribe(topics, options, cb) {
        this.subscriptions.push(...(Array.isArray(topics) ? topics : [topics]));
        if (typeof cb === 'function') {
            cb(null);
        }
    }

    publish(topic, payload, options) {
        const packet = { topic, payload: payload === undefined ? '' : payload.toString() };
        if (options?.retain) {
            packet.retain = true;
        }
        this.published.push(packet);
    }

    removeOutgoingMessage(messageId) {
        delete this.outgoing[messageId];
        return this;
    }

    end(force, options, cb) {
        if (typeof cb === 'function') {
            cb();
        }
    }
}

let currentClient = null;

const fakeConnect = (url, options) => {
    currentClient.url = url;
    currentClient.options = options;
    return currentClient;
};

const mqttPath = require.resolve('mqtt');
require.cache[mqttPath] = {
    id: mqttPath,
    filename: mqttPath,
    loaded: true,
    exports: {
        connect: fakeConnect,
        default: { connect: fakeConnect },
    },
};

const MQTTBridge = require('../../build/lib/bridge').default;

// ------------------------------------------------------------------------
// Minimal in-memory implementation of the used adapter functions
// ------------------------------------------------------------------------
function createAdapter(config) {
    const objects = {};
    const states = {};
    const handlers = {};
    const toId = id => (id.startsWith('sonoff.0.') ? id : `sonoff.0.${id}`);
    // Escapes every regex-special character in the pattern, then turns the (now escaped) "*" wildcard
    // back into ".*" - so a pattern like "sonoff.0.foo.*" only matches literal dots, not any character
    const toRegExp = pattern =>
        new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*')}$`);

    const adapter = {
        namespace: 'sonoff.0',
        config,
        objects,
        states,
        // set by "setup", mirrors what main.ts does with the running server/bridge
        server: null,
        log: {
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: err => console.error(`Adapter error: ${err}`),
        },
        setForeignObjectAsync: async (id, obj) => {
            objects[id] = { ...JSON.parse(JSON.stringify(obj)), _id: id };
        },
        getForeignObjectAsync: async id => objects[id] || null,
        setForeignObjectNotExistsAsync: async (id, obj) => {
            if (!objects[id]) {
                await adapter.setForeignObjectAsync(id, obj);
            }
        },
        getAdapterObjectsAsync: async () => ({ ...objects }),
        extendForeignObjectAsync: async (id, obj) => {
            objects[id] = {
                ...objects[id],
                ...obj,
                common: { ...objects[id]?.common, ...obj.common },
                _id: id,
            };
            return objects[id];
        },
        delForeignObjectAsync: async id => {
            delete objects[id];
            delete states[id];
        },
        delForeignStateAsync: async id => {
            delete states[id];
        },
        // like js-controller: without a type only the states are returned
        getForeignObjectsAsync: async (pattern, type = 'state') => {
            const regExp = toRegExp(pattern);
            const result = {};
            Object.keys(objects).forEach(
                id => regExp.test(id) && objects[id].type === type && (result[id] = objects[id]),
            );
            return result;
        },
        setObjectAsync: (id, obj) => adapter.setForeignObjectAsync(toId(id), obj),
        getObjectAsync: id => adapter.getForeignObjectAsync(toId(id)),
        setForeignStateAsync: async (id, val, ack) => {
            const state = val && typeof val === 'object' && 'val' in val ? val : { val, ack };
            // like js-controller: the time of the write, so the newest of two data points can be found
            const ts = Math.max(Date.now(), states[id] ? states[id].ts + 1 : 0);
            states[id] = { val: state.val, ack: !!state.ack, ts };
        },
        setStateAsync: (id, val, ack) => adapter.setForeignStateAsync(toId(id), val, ack),
        setForeignState: (id, val, ack, cb) =>
            adapter.setForeignStateAsync(id, val, ack).then(() => typeof cb === 'function' && cb()),
        getForeignStateAsync: async id => states[id] || null,
        getForeignState: (id, cb) => cb(null, states[id] || null),
        getStateAsync: id => adapter.getForeignStateAsync(toId(id)),
        getStatesAsync: async pattern => {
            const regExp = toRegExp(toId(pattern));
            const result = {};
            Object.keys(states).forEach(id => regExp.test(id) && (result[id] = states[id]));
            return result;
        },
        // --- used by the device manager -------------------------------------
        on: (event, handler) => {
            handlers[event] = handler;
        },
        emit: (event, ...args) => handlers[event] && handlers[event](...args),
        getChannelsOfAsync: async () => Object.values(objects).filter(obj => obj.type === 'channel'),
        getStatesOfAsync: async () => Object.values(objects).filter(obj => obj.type === 'state'),
        subscribeStatesAsync: async () => {},
        subscribeObjectsAsync: async () => {},
        // --- timers of the adapter (cleared by js-controller on unload) -----
        setTimeout: (cb, ms, ...args) => setTimeout(cb, ms, ...args),
        clearTimeout: timer => clearTimeout(timer),
        setInterval: (cb, ms, ...args) => setInterval(cb, ms, ...args),
        clearInterval: timer => clearInterval(timer),
    };

    return adapter;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function setup(configOverrides) {
    currentClient = new FakeMqttClient();
    const adapter = createAdapter({
        useExternalBroker: true,
        externalBrokerUrl: 'mqtt://localhost:1883',
        externalBrokerUser: '',
        externalBrokerPassword: '',
        externalBrokerTopics: 'tele/#, stat/#, +/tele/+, +/stat/+, +/led_+/get',
        defaultQoS: 0,
        TELE_SENSOR: true,
        TELE_STATE: true,
        STAT_RESULT: true,
        OBJ_TREE: false,
        ...configOverrides,
    });

    const bridge = new MQTTBridge(adapter);
    adapter.server = bridge;
    const client = currentClient;
    client.emit('connect');

    // "retain": the broker had stored the message and sends it because of the subscription
    const send = async (topic, payload, retain = false) => {
        client.emit('message', topic, Buffer.from(payload), { qos: 0, retain });
        // wait till the message and all resulting object/state tasks are processed
        await bridge.queue;
        await delay(50);
    };

    return { adapter, bridge, client, send };
}

module.exports = { createAdapter, setup, delay, FakeMqttClient };
