/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const { once } = require('node:events');
const net = require('node:net');
const tls = require('node:tls');
// creates the self-signed certificate like js-controller does for the default certificates of ioBroker
const forge = require('node-forge');
// not the "mqtt" package: "./lib/mqttMock" replaces it with a fake client for the bridge tests
const mqttConnection = require('mqtt-connection');
const { createAdapter, delay } = require('./lib/mqttMock');
const MQTTServer = require('../build/lib/server').default;
const MQTTBase = require('../build/lib/mqttBase').default;
const { repairMissingParentFolders } = require('../build/lib/objectHierarchy');

describe('MQTT client reachability list', function () {
    this.timeout(5000);

    function deferred() {
        let resolve;
        const promise = new Promise(done => (resolve = done));
        return { promise, resolve };
    }

    function client(id, port = 12345) {
        return { id, stream: { remoteAddress: '127.0.0.1', remotePort: port } };
    }

    it('keeps all clients online when many devices connect during an earlier update', async () => {
        const adapter = createAdapter({ defaultQoS: 0 });
        const broker = new MQTTBase(adapter);
        const entered = deferred();
        const resume = deferred();
        const getStates = adapter.getStatesAsync;
        let first = true;
        adapter.getStatesAsync = async pattern => {
            if (first) {
                first = false;
                entered.resolve();
                await resume.promise;
            }
            return getStates(pattern);
        };

        broker.clients.PC = client('PC');
        const updates = [broker.updateClients()];
        await entered.promise;
        const names = ['PC'];
        for (let i = 0; i < 25; i++) {
            const name = `device_${i}`;
            names.push(name);
            broker.clients[name] = client(name, 12346 + i);
            updates.push(broker.updateClients());
        }
        // Let overlapping updates finish before the oldest one resumes. No wall-clock delays.
        await new Promise(setImmediate);
        resume.resolve();
        await Promise.all(updates);

        for (const name of names) {
            assert.strictEqual(adapter.states[`sonoff.0.info.clients.${name}`].val, true, name);
        }
        assert.strictEqual(adapter.states['sonoff.0.info.connection'].val, names.join(','));
    });

    it('handles a client disconnecting while its object is being read', async () => {
        const adapter = createAdapter({ defaultQoS: 0 });
        const broker = new MQTTBase(adapter);
        const entered = deferred();
        const resume = deferred();
        const getObject = adapter.getObjectAsync;
        let first = true;
        adapter.getObjectAsync = async id => {
            if (first) {
                first = false;
                entered.resolve();
                await resume.promise;
            }
            return getObject(id);
        };

        broker.clients.NAS = client('NAS');
        const connecting = broker.updateClients();
        await entered.promise;
        delete broker.clients.NAS;
        const disconnecting = broker.updateClients();
        await new Promise(setImmediate);
        resume.resolve();
        await Promise.all([connecting, disconnecting]);

        assert.strictEqual(adapter.states['sonoff.0.info.clients.NAS'].val, false);
        assert.strictEqual(adapter.states['sonoff.0.info.connection'].val, '');
    });

    it('reports a database error to its caller and still processes the next queued update', async () => {
        const adapter = createAdapter({ defaultQoS: 0 });
        const broker = new MQTTBase(adapter);
        const entered = deferred();
        const resume = deferred();
        const getObject = adapter.getObjectAsync;
        let first = true;
        adapter.getObjectAsync = async id => {
            if (first) {
                first = false;
                entered.resolve();
                await resume.promise;
                throw new Error('Database temporarily unavailable');
            }
            return getObject(id);
        };

        broker.clients.NAS = client('NAS');
        const failed = assert.rejects(broker.updateClients(), /Database temporarily unavailable/);
        await entered.promise;
        const retry = broker.updateClients();
        resume.resolve();
        await Promise.all([failed, retry]);

        assert.strictEqual(adapter.states['sonoff.0.info.clients.NAS'].val, true);
        assert.strictEqual(adapter.states['sonoff.0.info.connection'].val, 'NAS');
    });
});

describe('Queue of the received values', function () {
    this.timeout(5000);

    const HOUR = 'Further attempts are logged as debug for one hour';

    function setup(OBJ_TREE = false) {
        const adapter = createAdapter({ defaultQoS: 0, TELE_SENSOR: true, TELE_STATE: true, OBJ_TREE });
        const warnings = [];
        adapter.log.warn = text => warnings.push(text);
        const broker = new MQTTBase(adapter);
        broker.sendState2Client = () => {};
        const send = async (id, topic, payload) => {
            broker.clients[id] ||= { id, iobId: id, stream: { remoteAddress: '127.0.0.1', remotePort: 12345 } };
            await broker.receivedTopic({ topic, payload: Buffer.from(payload) }, broker.clients[id]);
            await delay(50);
        };
        return { adapter, broker, send, warnings };
    }

    function task(name) {
        const id = `sonoff.0.device.${name}`;
        return { id, data: { _id: id, type: 'state', common: { name, type: 'number', role: 'value' }, native: {} } };
    }

    it('creates intermediate folders before storing nested telemetry states', async () => {
        const { adapter, send } = setup(true);
        adapter.config.STAT_RESULT = true;
        await send('plug', 'tele/plug/INFO2', '{"Info2":{"IPAddress":"192.0.2.1"}}');
        await send('plug', 'tele/plug/STATE', '{"Wifi":{"RSSI":42},"Berry":{"HeapUsed":10}}');
        await send('plug', 'tele/plug/SENSOR', '{"Meter":{"Temperature":12.5}}');
        await send('plug', 'stat/plug/RESULT', '{"Dimmer":50}');

        for (const id of [
            'INFO',
            'INFO.Info2',
            'STATE',
            'STATE.Wifi',
            'STATE.Berry',
            'SENSOR',
            'SENSOR.Meter',
            'RESULT',
        ]) {
            assert.equal(adapter.objects[`sonoff.0.plug.${id}`]?.type, 'folder', id);
        }
        assert.equal(adapter.states['sonoff.0.plug.SENSOR.Meter.Temperature']?.val, 12.5);
        assert.equal(adapter.states['sonoff.0.plug.STATE.Wifi.RSSI']?.val, 42);
    });

    it('keeps existing groups and conflicting scalar states unchanged', async () => {
        const { adapter, broker, send } = setup(true);
        const existing = {
            type: 'channel',
            common: { name: 'Custom group' },
            native: { marker: true },
        };
        await adapter.setForeignObjectAsync('sonoff.0.plug.SENSOR', existing);
        const scalar = {
            type: 'state',
            common: { name: 'Existing scalar', type: 'string', role: 'text', read: true, write: false },
            native: { marker: true },
        };
        await adapter.setForeignObjectAsync('sonoff.0.plug.SENSOR.Meter', scalar);
        await adapter.setForeignStateAsync('sonoff.0.plug.SENSOR.Meter', 'keep', true);
        await send('plug', 'tele/plug/SENSOR', '{"Meter":{"Temperature":12.5},"Other":{"Temperature":13}}');
        assert.deepEqual(adapter.objects['sonoff.0.plug.SENSOR'], { ...existing, _id: 'sonoff.0.plug.SENSOR' });
        assert.deepEqual(adapter.objects['sonoff.0.plug.SENSOR.Meter'], {
            ...scalar,
            _id: 'sonoff.0.plug.SENSOR.Meter',
        });
        assert.equal(adapter.states['sonoff.0.plug.SENSOR.Meter'].val, 'keep');
        assert.equal(adapter.states['sonoff.0.plug.SENSOR.Meter.Temperature'].val, 12.5);

        // The inverse shape conflict must not turn a group created by a previous JSON message into a state.
        const other = 'sonoff.0.plug.SENSOR.Other';
        broker.updateState({ id: other, data: { ...scalar, _id: other } }, 'new scalar');
        await delay(50);
        assert.equal(adapter.objects[other].type, 'folder');
        assert.equal(adapter.states[other], undefined);
        assert.equal(adapter.states[`${other}.Temperature`].val, 13);
    });

    it('restores retained groups without inventing device roots or touching existing data', async () => {
        const adapter = createAdapter({ defaultQoS: 0 });
        const root = 'sonoff.0.retained.device';
        await adapter.setForeignObjectAsync(root, {
            type: 'channel',
            common: { name: 'Retained device' },
            native: { clientId: 'retained.device' },
        });
        const id = `${root}.SENSOR.Meter.Temperature`;
        await adapter.setForeignObjectAsync(id, {
            type: 'state',
            common: { name: 'Custom temperature', type: 'number', role: 'value.temperature' },
            native: {},
        });
        await adapter.setForeignStateAsync(id, 17.5, true);
        const stateObject = JSON.parse(JSON.stringify(adapter.objects[id]));
        const state = { ...adapter.states[id] };
        await adapter.setForeignObjectAsync('sonoff.0.orphan.STATE.RSSI', {
            type: 'state',
            common: { name: 'Orphan' },
            native: {},
        });
        await adapter.setForeignObjectAsync('sonoff.1.other.STATE.RSSI', {
            type: 'state',
            common: { name: 'Foreign' },
            native: {},
        });
        await repairMissingParentFolders(adapter);
        assert.equal(adapter.objects[`${root}.SENSOR`].type, 'folder');
        assert.equal(adapter.objects[`${root}.SENSOR.Meter`].type, 'folder');
        assert.deepEqual(adapter.objects[id], stateObject);
        assert.deepEqual(adapter.states[id], state);
        assert.equal(adapter.objects['sonoff.0.retained'], undefined);
        assert.equal(adapter.objects['sonoff.0.orphan'], undefined);
        assert.equal(adapter.objects['sonoff.1.other'], undefined);
        const previous = JSON.parse(JSON.stringify(adapter.objects));
        await repairMissingParentFolders(adapter);
        assert.deepEqual(adapter.objects, previous, 'repair must be idempotent');
    });

    // ioBroker.devices reads the settings of a tile from the parent of a state if there is one, so a new folder above
    // existing states removes the enabled tiles
    it('adds only INFO above existing states with "Create object tree"', async () => {
        const { adapter, send } = setup(true);
        const { objects } = adapter;
        const addState = id =>
            adapter.setForeignObjectAsync(id, { type: 'state', common: { name: id, role: 'text' }, native: {} });
        const folders = () =>
            Object.keys(objects)
                .filter(id => objects[id].type === 'folder')
                .sort();
        const root = 'sonoff.0.plug';
        await adapter.setForeignObjectAsync(root, {
            type: 'channel',
            common: { name: 'Plug' },
            native: { clientId: 'plug' },
        });
        await addState(`${root}.INFO.Info1.Version`);
        await addState(`${root}.STATE.POWER`);
        await addState(`${root}.STATE.Wifi.AP`);
        await addState(`${root}.SENSOR.ENERGY.Power`);
        await repairMissingParentFolders(adapter);
        assert.deepEqual(folders(), [`${root}.INFO`, `${root}.INFO.Info1`]);

        await send('plug', 'tele/plug/STATE', '{"Uptime":"0T02:23:45","POWER":"ON","Wifi":{"AP":1,"RSSI":58}}');
        await send('plug', 'tele/plug/SENSOR', '{"ENERGY":{"Power":42},"DS18x20":{"DS1":{"Temperature":12.2}}}');
        assert.equal(adapter.states[`${root}.STATE.POWER`].val, true);
        assert.equal(adapter.states[`${root}.STATE.Wifi.RSSI`].val, 58);
        assert.equal(adapter.states[`${root}.SENSOR.ENERGY.Power`].val, 42);
        assert.deepEqual(folders(), [
            `${root}.INFO`,
            `${root}.INFO.Info1`,
            `${root}.SENSOR.DS18x20`,
            `${root}.SENSOR.DS18x20.DS1`,
        ]);
    });

    it('creates no folder between two devices with dots in their names', async () => {
        const { adapter } = setup();
        for (const clientId of ['house', 'house.kitchen.lamp']) {
            const id = `sonoff.0.${clientId}`;
            await adapter.setForeignObjectAsync(id, {
                type: 'channel',
                common: { name: clientId },
                native: { clientId },
            });
            await adapter.setForeignObjectAsync(`${id}.INFO.Version`, {
                type: 'state',
                common: { name: 'Version' },
                native: {},
            });
        }
        await repairMissingParentFolders(adapter);
        assert.equal(adapter.objects['sonoff.0.house.INFO'].type, 'folder');
        assert.equal(adapter.objects['sonoff.0.house.kitchen.lamp.INFO'].type, 'folder');
        assert.equal(adapter.objects['sonoff.0.house.kitchen'], undefined);
    });

    // matter takes the first "value" in the folder STATE for the brightness of a dimmer
    it('gives the Wi-Fi states the same roles with and without "Create object tree"', async () => {
        for (const [OBJ_TREE, prefix] of [
            [false, 'sonoff.0.lamp.Wifi_'],
            [true, 'sonoff.0.lamp.STATE.Wifi.'],
        ]) {
            const { adapter, send } = setup(OBJ_TREE);
            // created by an older version
            await adapter.setForeignObjectAsync(`${prefix}Channel`, {
                type: 'state',
                common: { name: 'Channel', type: 'number', role: 'level', read: true, write: true },
                native: {},
            });
            await send('lamp', 'tele/lamp/STATE', '{"Channel":[1],"Wifi":{"AP":1,"Channel":6,"LinkCount":3}}');
            for (const name of ['AP', 'Channel', 'LinkCount']) {
                const { role, write } = adapter.objects[prefix + name].common;
                assert.deepEqual({ role, write }, { role: 'info.status', write: false }, prefix + name);
            }
        }
    });

    it('recreates nested groups after device objects are forgotten', async () => {
        const { adapter, broker, send } = setup(true);
        await send('plug', 'tele/plug/SENSOR', '{"Meter":{"Temperature":12}}');
        for (const id of Object.keys(adapter.objects)) {
            if (id.startsWith('sonoff.0.plug.')) {
                await adapter.delForeignObjectAsync(id);
            }
        }
        broker.forgetObjects('sonoff.0.plug');
        await send('plug', 'tele/plug/SENSOR', '{"Meter":{"Temperature":13}}');
        assert.equal(adapter.objects['sonoff.0.plug.SENSOR'].type, 'folder');
        assert.equal(adapter.objects['sonoff.0.plug.SENSOR.Meter'].type, 'folder');
        assert.equal(adapter.states['sonoff.0.plug.SENSOR.Meter.Temperature'].val, 13);
    });

    it('processes every value once if new ones arrive just when the queue got empty', async () => {
        const { adapter, broker } = setup();
        const written = [];
        adapter.setForeignStateAsync = async (id, val) => {
            const name = id.split('.').pop();
            written.push(`${name}=${val}`);
            if (name === 'A') {
                // called after "A" was removed from the queue, but before the queue is checked again
                setImmediate(() => ['B', 'C', 'D', 'E'].forEach((next, i) => broker.updateState(task(next), i + 2)));
            } else {
                await delay(5);
            }
        };

        broker.updateState(task('A'), 1);
        await delay(100);

        assert.deepStrictEqual(written, ['A=1', 'B=2', 'C=3', 'D=4', 'E=5']);
    });

    it('stores the values in the order of the messages, also of plain topics', async () => {
        const { adapter, broker } = setup();
        const written = [];
        // the mock uses it for all writes
        const setState = adapter.setForeignStateAsync;
        adapter.setForeignStateAsync = async (id, val, ack) => {
            if (id.endsWith('.POWER1')) {
                written.push(val);
            }
            return setState(id, val, ack);
        };
        broker.clients.plug = { id: 'plug', iobId: 'plug' };
        adapter.states['sonoff.0.plug.alive'] = { val: true };

        // Tasmota reports every switching twice, here two times in quick succession and as the first messages
        for (const val of ['ON', 'OFF']) {
            for (const [topic, payload] of [
                ['stat/plug/RESULT', `{"POWER1":"${val}"}`],
                ['stat/plug/POWER1', val],
            ]) {
                void broker.receivedTopic({ topic, payload: Buffer.from(payload) }, broker.clients.plug);
            }
        }
        await delay(50);

        assert.deepStrictEqual(written, [true, true, false, false]);
    });

    it('stores the last POWER, also from STATE with "Create object tree"', async () => {
        const { adapter, broker } = setup(true);
        broker.clients.lamp = { id: 'lamp', iobId: 'lamp' };
        adapter.states['sonoff.0.lamp.alive'] = { val: true };

        for (const [topic, payload] of [
            ['stat/lamp/POWER', 'ON'],
            ['tele/lamp/SENSOR', '{"ENERGY":{"Power":12,"Voltage":230,"Current":0.05}}'],
            ['stat/lamp/POWER', 'OFF'],
            ['tele/lamp/STATE', '{"POWER":"ON"}'],
        ]) {
            void broker.receivedTopic({ topic, payload: Buffer.from(payload) }, broker.clients.lamp);
        }
        await delay(50);

        assert.strictEqual(adapter.states['sonoff.0.lamp.POWER'].val, true);
    });

    it('goes on with the other values and devices after a failed write', async () => {
        const { adapter, send, warnings } = setup();
        const setState = adapter.setForeignStateAsync;
        let failures = 2;
        adapter.setForeignStateAsync = async (id, val, ack) => {
            if (failures && id.endsWith('.ENERGY_Voltage')) {
                failures--;
                throw new Error('Connection is closed.');
            }
            return setState(id, val, ack);
        };
        const telegram = '{"ENERGY":{"Power":12,"Voltage":230,"Current":0.05}}';

        // a failure which is repeated with every telegram must not flood the log
        await send('plug', 'tele/plug/SENSOR', telegram);
        await send('plug', 'tele/plug/SENSOR', telegram);
        assert.strictEqual(failures, 0);
        assert.deepStrictEqual(warnings, [
            `Cannot process "sonoff.0.plug.ENERGY_Voltage": Connection is closed. ${HOUR}`,
        ]);
        assert.strictEqual(adapter.states['sonoff.0.plug.ENERGY_Current'].val, 0.05);

        await send('lamp', 'stat/lamp/POWER', 'ON');
        assert.strictEqual(adapter.states['sonoff.0.lamp.POWER'].val, true);

        await send('plug', 'tele/plug/SENSOR', telegram);
        assert.strictEqual(adapter.states['sonoff.0.plug.ENERGY_Voltage'].val, 230);
        assert.strictEqual(warnings.length, 1, warnings.join('\n'));
    });

    it('goes on if the value of a plain topic cannot be written', async () => {
        const { adapter, send, warnings } = setup();
        const setState = adapter.setStateAsync;
        adapter.setStateAsync = async (id, val, ack) => {
            if (id === 'sonoff.0.lamp.POWER' && val) {
                throw new Error('Connection is closed.');
            }
            return setState(id, val, ack);
        };

        // must not end in an unhandled rejection, js-controller stops the adapter for that
        await send('lamp', 'stat/lamp/POWER', 'ON');
        assert.deepStrictEqual(warnings, [`Cannot process "sonoff.0.lamp.POWER": Connection is closed. ${HOUR}`]);
        await send('lamp', 'stat/lamp/POWER', 'OFF');
        assert.strictEqual(adapter.states['sonoff.0.lamp.POWER'].val, false);
    });

    it('goes on if POWER cannot be updated from STATE with "Create object tree"', async () => {
        const { adapter, send, warnings } = setup(true);
        await send('lamp', 'stat/lamp/POWER', 'OFF');
        const setState = adapter.setForeignStateAsync;
        adapter.setForeignState = adapter.setForeignStateAsync = async (id, val, ack) => {
            if (id === 'sonoff.0.lamp.POWER') {
                throw new Error('Connection is closed.');
            }
            return setState(id, val, ack);
        };

        // must not end in an unhandled rejection either
        await send('lamp', 'tele/lamp/STATE', '{"POWER":"ON"}');
        await send('lamp', 'tele/lamp/STATE', '{"POWER":"ON"}');
        assert.strictEqual(adapter.states['sonoff.0.lamp.STATE.POWER'].val, true);
        assert.deepStrictEqual(warnings, [`Cannot sync "sonoff.0.lamp.POWER": Connection is closed. ${HOUR}`]);
    });

    it('escapes control characters of the device in the warnings', async () => {
        const { adapter, send, warnings } = setup();
        const setState = adapter.setForeignStateAsync;
        adapter.setForeignStateAsync = async (id, val, ack) => {
            if (id.includes('X_')) {
                throw new Error('Connection is closed.');
            }
            return setState(id, val, ack);
        };

        await send('plug', 'tele/plug/SENSOR', '{"X":{"a\\nb":1}}');
        assert.deepStrictEqual(warnings, [`Cannot process "sonoff.0.plug.X_a\\x0ab": Connection is closed. ${HOUR}`]);
    });

    it('creates an object with the next value if it failed the first time', async () => {
        const { adapter, send, warnings } = setup();
        const setObject = adapter.setForeignObjectAsync;
        let failed = false;
        adapter.setForeignObjectAsync = async (id, obj) => {
            if (!failed && id.endsWith('.ENERGY_Voltage')) {
                failed = true;
                throw new Error('Connection is closed.');
            }
            return setObject(id, obj);
        };

        await send('plug', 'tele/plug/SENSOR', '{"ENERGY":{"Voltage":230}}');
        assert.deepStrictEqual(warnings, [
            `Cannot create "sonoff.0.plug.ENERGY_Voltage": Connection is closed. ${HOUR}`,
        ]);
        await send('plug', 'tele/plug/SENSOR', '{"ENERGY":{"Voltage":231}}');
        assert.ok(adapter.objects['sonoff.0.plug.ENERGY_Voltage']);
    });

    for (const [tree, prefix] of [
        [false, 'sonoff.0.meter.SML_'],
        [true, 'sonoff.0.meter.SENSOR.SML.'],
    ]) {
        it(`stores a value whose name ends with a dot (OBJ_TREE: ${tree})`, async () => {
            const { adapter, send, warnings } = setup(tree);
            // like js-controller
            for (const name of ['getForeignObjectAsync', 'setForeignObjectAsync', 'setForeignStateAsync']) {
                const original = adapter[name];
                adapter[name] = async (id, ...args) => {
                    if (id.endsWith('.')) {
                        throw new Error(`The id "${id}" is invalid. Ids are not allowed to end in "."`);
                    }
                    return original(id, ...args);
                };
            }

            await send('meter', 'tele/meter/SENSOR', '{"SML":{"Total_in":1.5,"Zaehler Nr.":"ABC","Power_curr":3}}');

            assert.deepStrictEqual(warnings, []);
            assert.strictEqual(adapter.states[`${prefix}Total_in`].val, 1.5);
            assert.strictEqual(adapter.states[`${prefix}Zaehler Nr_`].val, 'ABC');
            assert.match(adapter.objects[`${prefix}Zaehler Nr_`].common.name, /Zaehler Nr\.$/);
            assert.strictEqual(adapter.states[`${prefix}Power_curr`].val, 3);
        });
    }
});

// https://github.com/ioBroker/ioBroker.sonoff/issues/647
describe('Device name for the commands without mapping', function () {
    this.timeout(5000);

    function setup(id) {
        const adapter = createAdapter({ defaultQoS: 0, TELE_STATE: true, OBJ_TREE: false });
        const broker = new MQTTBase(adapter);
        const published = [];
        broker.sendState2Client = (client, topic, val) => published.push({ topic, payload: String(val) });
        const client = { id, iobId: id, stream: { remoteAddress: '127.0.0.1', remotePort: 12345 } };
        broker.clients[id] = client;
        broker.mappingClients[id] = id;
        const send = (topic, payload) => broker.receivedTopic({ topic, payload: Buffer.from(payload) }, client);
        return { adapter, broker, client, published, send };
    }

    it('takes the first part of an OpenBeken topic', async () => {
        const { adapter, broker, client, published, send } = setup('Big_Lamp1');

        await send('Big_Lamp1/connected', 'online');
        await send('tele/Big_Lamp1/STATE', '{"Time":"2026-12-07T16:20:00","POWER":"ON"}');
        assert.strictEqual(client._fallBackName, 'Big_Lamp1');

        adapter.objects['sonoff.0.Big_Lamp1.Dimmer'] = {
            _id: 'sonoff.0.Big_Lamp1.Dimmer',
            type: 'state',
            common: { name: 'Dimmer', type: 'number', role: 'level.dimmer', read: true, write: true },
            native: {},
        };
        published.length = 0;
        await broker.onStateChange('sonoff.0.Big_Lamp1.Dimmer', { val: 80, ack: false });
        await delay(50);
        assert.deepStrictEqual(published, [{ topic: 'cmnd/Big_Lamp1/Dimmer', payload: '80' }]);
    });

    it('takes the second part of a Tasmota topic, also after the last will', async () => {
        const { client, send } = setup('DVES_X');

        await send('tele/DVES_X/LWT', 'Online');
        await send('tele/DVES_X/STATE', '{"Time":"2026-12-07T16:20:00","POWER":"ON"}');
        assert.strictEqual(client._fallBackName, 'DVES_X');
    });

    it('takes the first part of the device-first full topic (%topic%/%prefix%/)', async () => {
        const { client, send } = setup('DVES_X');

        await send('DVES_X/tele/STATE', '{"Time":"2026-12-07T16:20:00","POWER":"ON"}');
        assert.strictEqual(client._fallBackName, 'DVES_X');
    });
});

async function getFreePort() {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

/** A self-signed certificate for "localhost", created for the test, so no private key is in the repository */
function createCertificate() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const cert = forge.pki.createCertificate();
    cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    const attrs = [{ name: 'commonName', value: 'localhost' }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
    return { key: privateKey, cert: forge.pki.certificateToPem(cert) };
}

/**
 * Connects once like a device and resolves with the return code of CONNACK: 0 = accepted, 4 = wrong user or
 * password, -1 = the connection was closed without an answer
 */
function connectOnce(port, clientId, password, secure) {
    return new Promise(resolve => {
        // like Tasmota with SetOption132 1: the self-signed certificate is accepted
        const stream = secure
            ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
            : net.createConnection(port, '127.0.0.1');
        const client = mqttConnection(stream);
        let done = false;
        const finish = returnCode => {
            if (!done) {
                done = true;
                stream.destroy();
                resolve(returnCode);
            }
        };
        client.on('connack', packet => finish(packet.returnCode));
        client.on('close', () => finish(-1));
        client.on('error', () => finish(-1));
        stream.on(secure ? 'secureConnect' : 'connect', () =>
            client.connect({
                protocolId: 'MQTT',
                protocolVersion: 4,
                clientId,
                username: 'user',
                password: Buffer.from(password),
                keepalive: 60,
                clean: true,
            }),
        );
    });
}

/** Holds the timers for the login (30 seconds), so that a test can run them at once with "cb". Returns the active ones */
function holdLoginTimers(adapter) {
    const timers = new Set();
    const { setTimeout: start, clearTimeout: stop } = adapter;
    adapter.setTimeout = (cb, ms, ...args) => {
        if (ms !== 30_000) {
            return start(cb, ms, ...args);
        }
        const timer = { cb };
        timers.add(timer);
        return timer;
    };
    adapter.clearTimeout = timer => (timers.has(timer) ? timers.delete(timer) : stop(timer));
    return timers;
}

describe('MQTT server (built-in broker)', function () {
    this.timeout(10000);

    // https://github.com/ioBroker/ioBroker.sonoff/issues/548
    it('warns about a wrong password only once and not on every retry of the device', async () => {
        const port = await getFreePort();
        const adapter = createAdapter({ port, bind: '127.0.0.1', user: 'user', password: 'secret', defaultQoS: 0 });
        const warnings = [];
        const debugs = [];
        adapter.log.warn = text => warnings.push(text);
        adapter.log.debug = text => debugs.push(text);
        const server = new MQTTServer(adapter);
        await delay(100);

        for (let i = 0; i < 3; i++) {
            assert.strictEqual(await connectOnce(port, 'speedy', 'wrong'), 4, 'the connection must be refused');
        }
        const authWarnings = () => warnings.filter(text => text.includes('invalid password'));
        assert.strictEqual(authWarnings().length, 1, warnings.join('\n'));
        assert.match(authWarnings()[0], /^Client \[speedy\] has invalid password or username\./);
        assert.strictEqual(debugs.filter(text => text.includes('[speedy] has invalid password')).length, 2);

        // another device is reported on its own
        assert.notStrictEqual(await connectOnce(port, 'cs720', 'wrong'), 0);
        assert.strictEqual(authWarnings().length, 2, warnings.join('\n'));
        assert.match(authWarnings()[1], /^Client \[cs720\]/);

        // after a successful login a wrong password is reported at once again
        assert.strictEqual(await connectOnce(port, 'speedy', 'secret'), 0);
        await delay(100);
        assert.notStrictEqual(await connectOnce(port, 'speedy', 'wrong'), 0);
        assert.strictEqual(authWarnings().length, 3, warnings.join('\n'));

        await server.destroy();
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/529
    it('accepts the devices over TLS (MQTTS)', async () => {
        const port = await getFreePort();
        const adapter = createAdapter({ port, bind: '127.0.0.1', user: 'user', password: 'secret', defaultQoS: 0 });
        const infos = [];
        adapter.log.info = text => infos.push(text);
        const server = new MQTTServer(adapter, createCertificate());
        await delay(100);
        assert.ok(
            infos.some(text => text.startsWith('Starting MQTT secure (TLS) authenticated server')),
            infos.join('\n'),
        );

        assert.strictEqual(await connectOnce(port, 'DVES_TLS', 'secret', true), 0, 'the login over TLS must work');
        await delay(100);
        assert.ok(adapter.objects['sonoff.0.DVES_TLS'], 'the device must be created');
        assert.notStrictEqual(await connectOnce(port, 'DVES_TLS', 'wrong', true), 0, 'the password is still checked');

        await server.destroy();
    });

    for (const secure of [false, true]) {
        it(`closes the open connections when it is stopped${secure ? ' (TLS)' : ''}`, async () => {
            const port = await getFreePort();
            const adapter = createAdapter({ port, bind: '127.0.0.1', user: '', password: '', defaultQoS: 0 });
            const certificate = secure ? createCertificate() : undefined;
            const server = new MQTTServer(adapter, certificate);
            await delay(100);

            const connect = () =>
                certificate
                    ? tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca: certificate.cert })
                    : net.createConnection(port, '127.0.0.1');
            const device = connect();
            const client = mqttConnection(device);
            client.on('error', () => {});
            const connected = new Promise(resolve => client.on('connack', resolve));
            device.on(secure ? 'secureConnect' : 'connect', () =>
                client.connect({
                    protocolId: 'MQTT',
                    protocolVersion: 4,
                    clientId: 'DVES_1',
                    keepalive: 60,
                    clean: true,
                    will: { topic: 'tele/DVES_1/LWT', payload: 'Offline', qos: 0, retain: false },
                }),
            );
            await connected;
            client.publish({ topic: 'stat/DVES_1/POWER', payload: 'ON', qos: 0 });
            // it never sends CONNECT
            const silent = connect();
            silent.on('error', () => {});
            await delay(200);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive']?.val, true);

            const bothClosed = Promise.all([device, silent].map(s => new Promise(resolve => s.on('close', resolve))));
            const received = [];
            server.receivedTopic = packet => received.push(packet.topic);
            const start = Date.now();
            await server.destroy();
            assert.ok(Date.now() - start < 400, `it took ${Date.now() - start} ms`);
            await bothClosed;
            await delay(50);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive']?.val, false);
            assert.strictEqual(adapter.states['sonoff.0.info.connection']?.val, '');
            assert.deepStrictEqual(received, [], 'the last will is for a device which is gone');
        });
    }

    it('reports a device without TLS on the MQTTS port only once per hour', async () => {
        const port = await getFreePort();
        const adapter = createAdapter({ port, bind: '127.0.0.1', user: '', password: '', defaultQoS: 0 });
        const warnings = [];
        const debugs = [];
        adapter.log.warn = text => warnings.push(text);
        adapter.log.debug = text => debugs.push(text);
        const server = new MQTTServer(adapter, createCertificate());
        await delay(100);

        for (let i = 0; i < 3; i++) {
            assert.notStrictEqual(await connectOnce(port, 'plain', 'x', false), 0, 'plain MQTT must be refused');
        }
        await delay(100);
        const tlsWarnings = warnings.filter(text => text.startsWith('TLS connection from'));
        assert.strictEqual(tlsWarnings.length, 1, warnings.join('\n'));
        assert.match(tlsWarnings[0], /SetOption103 1/);
        assert.strictEqual(debugs.filter(text => text.startsWith('TLS connection from')).length, 2);
        assert.ok(!adapter.objects['sonoff.0.plain'], 'no device may be created');

        await server.destroy();
    });

    it('limits the time for the handshake and the login over TLS', async () => {
        const port = await getFreePort();
        const adapter = createAdapter({ port, bind: '127.0.0.1', user: 'user', password: 'secret', defaultQoS: 0 });
        const loginTimers = holdLoginTimers(adapter);
        const certificate = createCertificate();
        const server = new MQTTServer(adapter, certificate);
        await delay(100);
        const closed = [];
        const watch = (name, stream) => stream.on('close', () => closed.push(name)).on('error', () => {});

        const noHandshake = watch('no handshake', net.createConnection(port, '127.0.0.1'));
        const options = { port, host: '127.0.0.1', servername: 'localhost', ca: certificate.cert };
        const noLogin = watch('no login', tls.connect(options));
        const left = watch('left', tls.connect(options));
        const device = watch('device', tls.connect(options));
        const client = mqttConnection(device);
        client.connect({
            protocolId: 'MQTT',
            protocolVersion: 4,
            clientId: 'DVES_1',
            username: 'user',
            password: Buffer.from('secret'),
        });
        const [connack] = await once(client, 'connack');
        assert.strictEqual(connack.returnCode, 0);
        await delay(100);
        left.destroy();
        await delay(100);
        assert.strictEqual(loginTimers.size, 2, 'only the ones which are connected without a login');

        [...loginTimers].forEach(timer => timer.cb());
        await delay(100);
        assert.deepStrictEqual(closed.sort(), ['left', 'no handshake', 'no login']);
        assert.strictEqual(loginTimers.size, 0);

        [noHandshake, noLogin, device].forEach(stream => stream.destroy());
        await server.destroy();
    });

    it('warns about 100 addresses with TLS problems at most, and not about its own stop', async () => {
        const port = await getFreePort();
        const adapter = createAdapter({ port, bind: '127.0.0.1', user: '', password: '', defaultQoS: 0 });
        const warnings = [];
        adapter.log.warn = text => warnings.push(text);
        const certificate = createCertificate();
        const server = new MQTTServer(adapter, certificate);
        await delay(100);
        for (let i = 0; i < 150; i++) {
            const socket = { remoteAddress: `10.0.0.${i}`, destroy: () => {} };
            server.server.emit('tlsClientError', new Error('wrong version number'), socket);
        }
        assert.strictEqual(warnings.length, 101);
        assert.match(warnings[99], /^TLS connection from 10\.0\.0\.99 failed: wrong version number/);
        assert.match(warnings[100], /^More than 100 different clients could not log in\. .* from 10\.0\.0\.100 failed/);

        warnings.length = 0;
        server.repeatedWarnings = {};
        // reported again after a login, but not after a handshake without one
        const fail = () =>
            server.server.emit('tlsClientError', new Error('bad'), { remoteAddress: '127.0.0.1', destroy: () => {} });
        fail();
        const handshake = tls.connect({
            port,
            host: '127.0.0.1',
            servername: 'localhost',
            ca: certificate.cert,
        });
        await once(handshake, 'secureConnect');
        await delay(50);
        fail();
        assert.strictEqual(warnings.length, 1);
        assert.strictEqual(await connectOnce(port, 'DVES_1', '', true), 0);
        fail();
        assert.strictEqual(warnings.length, 2);
        handshake.destroy();

        warnings.length = 0;
        server.repeatedWarnings = {};
        const stream = net.createConnection(port, '127.0.0.1').on('error', () => {});
        await once(stream, 'connect');
        await delay(50);
        await server.destroy();
        await delay(50);
        assert.ok(stream.destroyed);
        assert.deepStrictEqual(warnings, []);
    });

    for (const secure of [false, true]) {
        const name = secure ? ' (TLS)' : '';
        const will = { topic: 'tele/DVES_1/LWT', payload: 'Offline', qos: 0, retain: false };

        /** Server with slow writes of the states, and a function to connect a device and wait for its login */
        async function createSlowServer() {
            const port = await getFreePort();
            const adapter = createAdapter({ port, bind: '127.0.0.1', user: '', password: '', defaultQoS: 0 });
            const write = adapter.setForeignStateAsync;
            adapter.setForeignStateAsync = async (...args) => {
                await delay(Math.random() * 20);
                return write(...args);
            };
            const certificate = secure ? createCertificate() : undefined;
            const server = new MQTTServer(adapter, certificate);
            await delay(100);
            const open = async () => {
                const stream = certificate
                    ? tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca: certificate.cert })
                    : net.createConnection(port, '127.0.0.1');
                stream.on('error', () => {});
                await once(stream, secure ? 'secureConnect' : 'connect');
                const client = mqttConnection(stream);
                client.on('error', () => {});
                return { stream, client };
            };
            const login = client =>
                client.connect({ protocolId: 'MQTT', protocolVersion: 4, clientId: 'DVES_1', keepalive: 60, will });
            const connect = async () => {
                const device = await open();
                login(device.client);
                await once(device.client, 'connack');
                return device;
            };
            return { adapter, server, open, login, connect };
        }

        // https://github.com/ioBroker/ioBroker.sonoff/issues/676
        it(`shows a device which reconnects at once again and again as connected${name}`, async () => {
            const { adapter, server, connect } = await createSlowServer();
            const value = id => adapter.states[`sonoff.0.${id}`]?.val;
            let device;
            for (let i = 0; i < 15; i++) {
                // every second time the new connection is there before the old one is closed
                const old = device;
                if (i % 2) {
                    old.stream.destroy();
                    await delay(i);
                }
                device = await connect();
                device.client.publish({ topic: 'tele/DVES_1/LWT', payload: 'Online', qos: 0 });
                device.client.publish({ topic: 'stat/DVES_1/POWER', payload: 'OFF', qos: 0 });
                old?.stream.destroy();
                await delay(i);
            }
            await delay(600);
            assert.deepStrictEqual(Object.keys(server.clients), ['DVES_1']);
            assert.strictEqual(value('DVES_1.alive'), true);
            assert.strictEqual(value('DVES_1.unreach'), false);
            assert.strictEqual(value('info.clients.DVES_1'), true);
            assert.strictEqual(value('info.connection'), 'DVES_1');
            const commands = [];
            device.client.on('publish', packet => commands.push(`${packet.topic}=${packet.payload}`));
            await server.onStateChange('sonoff.0.DVES_1.POWER', { val: true, ack: false });
            await delay(100);
            assert.deepStrictEqual(commands, ['cmnd/DVES_1/POWER=ON']);

            device.stream.destroy();
            await delay(300);
            assert.strictEqual(value('DVES_1.alive'), false);
            assert.strictEqual(value('DVES_1.unreach'), true);
            assert.strictEqual(value('info.connection'), '');
            await server.destroy();
        });

        it(`accepts no login while the instance stops${name}`, async () => {
            const { adapter, server, open, login, connect } = await createSlowServer();
            const device = await connect();
            device.client.publish({ topic: 'stat/DVES_1/POWER', payload: 'ON', qos: 0 });
            const waiting = await open();
            await delay(200);
            const codes = [];
            waiting.client.on('connack', packet => codes.push(packet.returnCode));

            // stop it in the middle of the login: the server has received it, but not processed it
            login(waiting.client);
            const stopped = server.destroy();
            await stopped;
            await delay(200);
            assert.deepStrictEqual(codes, []);
            assert.ok(device.stream.destroyed && waiting.stream.destroyed);
            assert.deepStrictEqual(Object.keys(server.clients), []);
            assert.strictEqual(server.pendingLogins.size, 0);
            assert.strictEqual(server.sockets.size, 0);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive'].val, false);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.unreach'].val, true);
            assert.strictEqual(adapter.states['sonoff.0.info.connection'].val, '');
        });
    }

    describe('with a password', () => {
        let adapter;
        let port;
        let server;
        const streams = [];
        // mocha does not report them, but they stop the adapter
        const rejections = [];
        const onRejection = err => rejections.push(err.message);

        beforeEach(async () => {
            process.on('unhandledRejection', onRejection);
            port = await getFreePort();
            adapter = createAdapter({
                port,
                bind: '127.0.0.1',
                user: 'user',
                password: 'secret',
                defaultQoS: 0,
                TELE_SENSOR: true,
            });
            server = new MQTTServer(adapter);
            await delay(100);
        });

        afterEach(async () => {
            streams.splice(0).forEach(stream => stream.destroy());
            await server.destroy();
            process.off('unhandledRejection', onRejection);
            assert.deepStrictEqual(rejections.splice(0), []);
        });

        /** Opens a connection and sends all packets at once, without waiting for an answer */
        async function open(...packets) {
            const stream = net.createConnection(port, '127.0.0.1');
            streams.push(stream);
            const client = mqttConnection(stream);
            const result = { client, closed: false, codes: [] };
            client.on('connack', packet => result.codes.push(packet.returnCode));
            client.on('close', () => (result.closed = true));
            client.on('error', () => {});
            await new Promise(resolve => stream.on('connect', resolve));
            for (const [cmd, packet] of packets) {
                client[cmd](packet);
            }
            await delay(150);
            return result;
        }

        const connect = (clientId, password) => [
            'connect',
            {
                protocolId: 'MQTT',
                protocolVersion: 4,
                clientId,
                username: 'user',
                password: Buffer.from(password),
                keepalive: 60,
                clean: true,
            },
        ];
        const publish = (topic, payload) => ['publish', { topic, payload, qos: 0, messageId: 1 }];
        const val = id => adapter.states[`sonoff.0.${id}`]?.val;

        it('ignores the messages of a refused client and leaves the real device alone', async () => {
            const device = await open(connect('DVES_1', 'secret'), publish('stat/DVES_1/POWER', 'ON'));
            assert.deepStrictEqual(device.codes, [0]);
            assert.strictEqual(val('DVES_1.POWER'), true);

            const refused = await open(connect('DVES_1', 'wrong'), publish('stat/DVES_1/POWER', 'OFF'));
            assert.deepStrictEqual(refused.codes, [4], 'the device must get the reason');
            assert.ok(refused.closed);
            assert.strictEqual(val('DVES_1.POWER'), true, 'the value of the real device must not change');
            assert.strictEqual(val('DVES_1.alive'), true);
            assert.ok(!device.closed, 'the real device must stay connected');

            device.client.publish(publish('stat/DVES_1/POWER', 'OFF')[1]);
            await delay(100);
            assert.strictEqual(val('DVES_1.POWER'), false, 'the real device must still be processed');

            // "DVES*1" has the same ID of the device in ioBroker
            const similar = await open(connect('DVES*1', 'wrong'));
            assert.deepStrictEqual(similar.codes, [4]);
            const commands = [];
            device.client.on('publish', packet => commands.push(`${packet.topic}=${packet.payload}`));
            await server.onStateChange('sonoff.0.DVES_1.POWER', { val: true, ack: false });
            await delay(100);
            assert.deepStrictEqual(commands, ['cmnd/DVES_1/POWER=ON'], 'the real device must still get its commands');
        });

        it('is not stopped by a packet without the required message ID', async () => {
            const exceptions = [];
            const listeners = process.listeners('uncaughtException');
            process.removeAllListeners('uncaughtException');
            process.on('uncaughtException', err => exceptions.push(err.message));

            const packets = {
                'PUBLISH with QoS 1': [0x32, 2, 0, 0],
                'PUBLISH with QoS 2': [0x34, 2, 0, 0],
                PUBREC: [0x50, 0],
                SUBSCRIBE: [0x82, 0],
                UNSUBSCRIBE: [0xa2, 0],
            };
            try {
                for (const [name, bytes] of Object.entries(packets)) {
                    const { client } = await open(connect('DVES_1', 'secret'));
                    client.stream.write(Buffer.from(bytes));
                    await delay(100);
                    assert.ok(client.stream.closed, name);
                }
            } finally {
                process.removeAllListeners('uncaughtException');
                listeners.forEach(listener => process.on('uncaughtException', listener));
            }
            assert.deepStrictEqual(exceptions, []);
        });

        it('closes a connection which does not start with CONNECT', async () => {
            const packets = [
                publish('stat/DVES_1/POWER', 'ON'),
                ['publish', { topic: 'stat/DVES_1/POWER', payload: 'ON', qos: 2, messageId: 1 }],
                ['puback', { messageId: 1 }],
                ['pubrec', { messageId: 1 }],
                ['pubrel', { messageId: 1 }],
                ['pubcomp', { messageId: 1 }],
                ['subscribe', { messageId: 1, subscriptions: [{ topic: '#', qos: 0 }] }],
                ['unsubscribe', { messageId: 1, unsubscriptions: ['#'] }],
                ['pingreq', {}],
                ['disconnect', {}],
            ];
            const clients = await Promise.all(packets.map(packet => open(packet)));
            clients.forEach((client, i) => assert.ok(client.closed, packets[i][0]));
            assert.deepStrictEqual(
                Object.keys(adapter.objects).filter(id => id.includes('POWER')),
                [],
            );
        });

        it('closes a connection after a second CONNECT and ignores the messages after it', async () => {
            const client = await open(
                connect('DVES_1', 'secret'),
                connect('DVES_2', 'wrong'),
                publish('stat/DVES_1/POWER', 'ON'),
            );
            assert.ok(client.closed);
            assert.strictEqual(val('DVES_1.alive'), false);
            assert.strictEqual(val('DVES_1.POWER'), undefined);
            assert.ok(!adapter.objects['sonoff.0.DVES_2']);
        });

        describe('limits before the login', () => {
            // the limits of server.ts
            const MAX_LOGIN_SIZE = 100_000;
            const MAX_PENDING_LOGINS = 500;
            const MAX_LOGIN_WARNINGS = 100;

            let warnings;
            let debugs;
            let loginTimers;

            beforeEach(() => {
                warnings = [];
                debugs = [];
                loginTimers = holdLoginTimers(adapter);
                adapter.log.warn = text => warnings.push(text);
                adapter.log.debug = text => debugs.push(text);
            });

            /** Opens a connection without the MQTT parser and sends the bytes one after the other */
            async function openRaw(...chunks) {
                const stream = net.createConnection(port, '127.0.0.1');
                streams.push(stream);
                const result = { stream, closed: false, received: Buffer.alloc(0) };
                stream.on('data', data => (result.received = Buffer.concat([result.received, data])));
                stream.on('close', () => (result.closed = true));
                stream.on('error', () => {});
                await new Promise(resolve => stream.on('connect', resolve));
                stream.setNoDelay(true);
                for (const chunk of chunks) {
                    stream.write(Buffer.from(chunk));
                    await delay(5);
                }
                await delay(50);
                return result;
            }

            const text = value => [Buffer.from([value.length >> 8, value.length & 0xff]), Buffer.from(value)];

            /** CONNECT whose content has exactly the given size, filled up with the topic and the payload of the will */
            function connectWithSize(size) {
                const start = [...text('MQTT'), Buffer.from([4, 0xc6, 0, 60]), ...text('DVES_1')];
                const end = [...text('user'), ...text('secret')];
                const rest = size - Buffer.concat([...start, ...end]).length - 4;
                const payload = 'x'.repeat(Math.min(rest - 20, 60_000));
                const content = [...start, ...text('t'.repeat(rest - payload.length)), ...text(payload), ...end];
                return Buffer.concat([Buffer.from([0x10, ...lengthBytes(size)]), ...content]);
            }

            /** Remaining length of an MQTT packet */
            const lengthBytes = size => (size < 128 ? [size] : [(size % 128) | 0x80, ...lengthBytes(size >> 7)]);

            it('closes a connection which does not log in within 30 seconds', async () => {
                const silent = await openRaw();
                const slow = await openRaw(connectWithSize(1000).subarray(0, 500));
                assert.strictEqual(loginTimers.size, 2);
                assert.ok(!silent.closed && !slow.closed);

                const device = await open(connect('DVES_1', 'secret'), publish('stat/DVES_1/POWER', 'ON'));
                assert.strictEqual(loginTimers.size, 2, 'a device which has logged in may stay connected');

                [...loginTimers].forEach(timer => timer.cb());
                await delay(50);
                assert.ok(silent.closed && slow.closed);
                assert.strictEqual(loginTimers.size, 0);
                assert.ok(!device.closed);
                assert.strictEqual(val('DVES_1.alive'), true);
            });

            it('forgets a connection which was closed or refused before the login', async () => {
                const closed = await openRaw();
                closed.stream.destroy();
                await open(connect('DVES_1', 'wrong'));
                await delay(50);
                assert.strictEqual(loginTimers.size, 0);
            });

            it('accepts a login of up to 100000 bytes, also in many parts', async () => {
                const accepted = await openRaw(connectWithSize(MAX_LOGIN_SIZE));
                assert.deepStrictEqual([...accepted.received], [0x20, 2, 0, 0]);
                accepted.stream.destroy();

                const small = connectWithSize(200);
                const parts = await openRaw(...[...small.subarray(0, 8)].map(byte => [byte]), small.subarray(8));
                // the server knows the session of the first connection
                assert.deepStrictEqual([...parts.received], [0x20, 2, 1, 0]);
            });

            it('closes a connection with a larger login or another first packet at once', async () => {
                const packets = {
                    'CONNECT with 100001 bytes': [0x10, 0xa1, 0x8d, 0x06],
                    'CONNECT with 256 MB': [0x10, 0xff, 0xff, 0xff, 0x7f],
                    'CONNECT with 2 MB': [0x10, 0x80, 0x80, 0x80, 0x01],
                    'CONNECT with a wrong length': [0x10, 0xff, 0xff, 0xff, 0xff],
                    'PUBLISH with 256 MB': [0x30, 0xff, 0xff, 0xff, 0x7f],
                    'TLS on the port without TLS': [0x16, 0x03, 0x01, 0x02, 0x00],
                    HTTP: Buffer.from('GET / HTTP/1.1'),
                };
                for (const [name, bytes] of Object.entries(packets)) {
                    const { closed, received } = await openRaw(bytes);
                    assert.ok(closed, name);
                    assert.strictEqual(received.length, 0, name);
                }
                assert.ok((await openRaw([0x10], [0xa1], [0x8d], [0x06])).closed, 'length in parts');
                // the login behind another packet is not processed either
                assert.ok((await openRaw(Buffer.concat([Buffer.from([0xc0, 0]), connectWithSize(200)]))).closed);
                assert.ok(!adapter.objects['sonoff.0.DVES_1']);
                assert.strictEqual(loginTimers.size, 0);
                assert.deepStrictEqual(warnings, []);
            });

            it('does not limit the messages after the login', async () => {
                const payload = Buffer.from(JSON.stringify({ Text: 'x'.repeat(2 * MAX_LOGIN_SIZE) }));
                const topic = Buffer.concat(text('tele/DVES_1/SENSOR'));
                const size = lengthBytes(topic.length + payload.length);
                const message = Buffer.concat([Buffer.from([0x30, ...size]), topic, payload]);
                const device = await openRaw(connectWithSize(200), message);
                await delay(100);
                assert.ok(!device.closed);
                assert.strictEqual(val('DVES_1.Text')?.length, 2 * MAX_LOGIN_SIZE);
            });

            it('closes a connection which sends its login in more than 1000 parts', async () => {
                // TCP could join the parts, so they are passed to the server directly
                const sendInParts = parts => {
                    const socket = emitConnection('10.0.0.1', parts);
                    // 3 bytes for the type and the length of the packet
                    connectWithSize(parts - 3).forEach(byte => socket.emit('data', Buffer.from([byte])));
                    return socket;
                };
                assert.ok(!sendInParts(1000).destroyed);
                assert.ok(sendInParts(1001).destroyed);
            });

            /** Passes a connection of the given address to the server which never sends or receives anything */
            function emitConnection(remoteAddress, remotePort) {
                const socket = new net.Socket();
                Object.defineProperties(socket, {
                    remoteAddress: { value: remoteAddress },
                    remotePort: { value: remotePort },
                });
                streams.push(socket);
                server.server.emit('connection', socket);
                return socket;
            }

            it('closes the oldest connection if too many wait for their login', async () => {
                const waiting = [];
                for (let i = 0; i < MAX_PENDING_LOGINS; i++) {
                    waiting.push(emitConnection('127.0.0.1', i));
                }
                assert.strictEqual(loginTimers.size, MAX_PENDING_LOGINS);
                assert.deepStrictEqual(warnings, []);

                const device = await open(connect('DVES_1', 'secret'));
                assert.deepStrictEqual(device.codes, [0], 'a new device must still get its connection');
                assert.ok(waiting[0].destroyed);
                assert.strictEqual(loginTimers.size, MAX_PENDING_LOGINS - 1);
                emitConnection('127.0.0.1', 1000);
                assert.ok(!waiting[1].destroyed);
                emitConnection('127.0.0.1', 1001);
                assert.ok(waiting[1].destroyed);
                assert.strictEqual(waiting.filter(socket => socket.destroyed).length, 2);
                assert.strictEqual(loginTimers.size, MAX_PENDING_LOGINS);
                assert.strictEqual(warnings.length, 1, warnings.join('\n'));
                assert.match(
                    warnings[0],
                    /^More than 500 connections wait for their login, 500 of them from 127\.0\.0\.1/,
                );
                assert.ok(!device.closed);
            });

            it('keeps a waiting device if another client opens too many connections', async () => {
                const first = emitConnection('10.0.0.2', 1);
                const flood = [];
                for (let i = 0; i < MAX_PENDING_LOGINS; i++) {
                    flood.push(emitConnection('10.0.0.1', i));
                }
                const second = emitConnection('10.0.0.3', 1);
                for (let i = 0; i < MAX_PENDING_LOGINS; i++) {
                    flood.push(emitConnection('10.0.0.1', MAX_PENDING_LOGINS + i));
                }
                assert.ok(!first.destroyed && !second.destroyed);
                assert.strictEqual(flood.filter(socket => socket.destroyed).length, MAX_PENDING_LOGINS + 2);
                assert.ok(!flood.at(-1).destroyed);
                assert.strictEqual(loginTimers.size, MAX_PENDING_LOGINS);
            });

            it('still reads the data of a client which is already gone', () => {
                // the address is not available anymore, the socket closes by itself
                const sockets = [emitConnection(undefined, undefined), emitConnection(undefined, undefined)];
                assert.ok(sockets.every(socket => !socket.destroyed));
                assert.strictEqual(loginTimers.size, 0);
            });

            it('does not lose a connection if a client uses its port again', async () => {
                const old = emitConnection('10.0.0.1', 1);
                const [oldTimer] = loginTimers;
                const current = emitConnection('10.0.0.1', 1);
                assert.ok(old.destroyed);
                assert.ok(!loginTimers.has(oldTimer));
                await delay(50);
                assert.strictEqual(loginTimers.size, 1);
                [...loginTimers][0].cb();
                assert.ok(current.destroyed);
            });

            it('warns about 100 clients at most and shortens long client IDs', async () => {
                await open(connect('x'.repeat(1000), 'wrong'));
                assert.strictEqual(warnings.length, 1);
                assert.ok(warnings[0].startsWith(`Client [${'x'.repeat(64)}...] has invalid password`), warnings[0]);

                for (let i = 1; i < MAX_LOGIN_WARNINGS + 20; i++) {
                    assert.strictEqual(await connectOnce(port, `random_${i}`, 'wrong'), 4);
                }
                assert.strictEqual(warnings.length, MAX_LOGIN_WARNINGS + 1);
                assert.match(
                    warnings.at(-1),
                    /^More than 100 different clients could not log in\. The last one: Client \[random_100\]/,
                );
                assert.strictEqual(Object.keys(server.repeatedWarnings).length, MAX_LOGIN_WARNINGS + 1);
                assert.ok(debugs.some(text => text.includes('Client [random_119] has invalid password')));

                // after one hour every client gets its own warning again
                Object.values(server.repeatedWarnings).forEach(warning => (warning.lastWarning -= 3_600_000));
                await connectOnce(port, 'random_200', 'wrong');
                assert.match(warnings.at(-1), /^Client \[random_200\]/);
            });

            it('closes the connections without a login when the instance stops', async () => {
                const waiting = await openRaw();
                await server.destroy();
                await delay(50);
                assert.ok(waiting.closed);
                assert.strictEqual(loginTimers.size, 0);
                server = new MQTTServer(adapter);
                await delay(100);
            });
        });

        it('treats a client ID like "constructor" as any other', async () => {
            const refused = await open(connect('constructor', 'wrong'));
            assert.deepStrictEqual(refused.codes, [4]);
            assert.ok(refused.closed);

            for (const id of ['constructor', '__proto__']) {
                const accepted = await open(connect(id, 'secret'), publish(`stat/${id}/POWER`, 'ON'));
                assert.deepStrictEqual(accepted.codes, [0]);
                assert.strictEqual(val(`${id}.POWER`), true);
            }
        });

        // https://github.com/ioBroker/ioBroker.sonoff/issues/676
        it('keeps a newly reconnected client when the old client closes during updateAlive', async () => {
            const first = await open(
                [
                    'connect',
                    {
                        protocolId: 'MQTT',
                        protocolVersion: 4,
                        clientId: 'DVES_RACE',
                        username: 'user',
                        password: Buffer.from('secret'),
                        keepalive: 60,
                        clean: true,
                        will: { topic: 'tele/DVES_RACE/LWT', payload: Buffer.from('Offline'), qos: 0, retain: false },
                    },
                ],
                publish('stat/DVES_RACE/POWER', 'OFF'),
            );
            assert.deepStrictEqual(first.codes, [0]);

            let resolveAlive;
            let markEntered;
            const entered = new Promise(done => (markEntered = done));
            const resume = new Promise(done => (resolveAlive = done));
            const originalSet = adapter.setForeignStateAsync;
            let paused = false;
            adapter.setForeignStateAsync = async (id, stateVal, ack) => {
                if (!paused && id === 'sonoff.0.DVES_RACE.alive' && stateVal === false) {
                    paused = true;
                    markEntered();
                    await resume;
                }
                return originalSet(id, stateVal, ack);
            };

            first.client.stream.destroy();
            await entered;

            const second = await open(connect('DVES_RACE', 'secret'), publish('stat/DVES_RACE/POWER', 'OFF'));
            assert.deepStrictEqual(second.codes, [0]);
            const oldLwtBefore = adapter.states['sonoff.0.DVES_RACE.LWT']?.val;

            resolveAlive();
            await delay(100);

            assert.ok(server.clients.DVES_RACE, 'new client must stay registered in server.clients');
            assert.strictEqual(adapter.states['sonoff.0.info.clients.DVES_RACE'].val, true);
            assert.strictEqual(adapter.states['sonoff.0.info.connection'].val, 'DVES_RACE');
            assert.strictEqual(val('DVES_RACE.alive'), true);
            assert.strictEqual(val('DVES_RACE.unreach'), false);
            assert.strictEqual(adapter.states['sonoff.0.DVES_RACE.LWT']?.val, oldLwtBefore);

            const commands = [];
            second.client.on('publish', packet => commands.push(`${packet.topic}=${packet.payload}`));
            await server.onStateChange('sonoff.0.DVES_RACE.POWER', { val: true, ack: false });
            await delay(100);
            assert.deepStrictEqual(commands, ['cmnd/DVES_RACE/POWER=ON']);
        });

        // https://github.com/ioBroker/ioBroker.sonoff/issues/676
        it('ignores packets from a client missing from server.clients', async () => {
            const device = await open(connect('DVES_GHOST', 'secret'), publish('stat/DVES_GHOST/POWER', 'OFF'));
            assert.deepStrictEqual(device.codes, [0]);
            assert.strictEqual(val('DVES_GHOST.POWER'), false);

            delete server.clients.DVES_GHOST;
            device.client.publish(publish('stat/DVES_GHOST/POWER', 'ON')[1]);
            await delay(100);
            assert.strictEqual(val('DVES_GHOST.POWER'), false);
        });

        it('does not take the last will of an OpenBeken device for a sign of life', async () => {
            const [cmd, options] = connect('obk1234', 'secret');
            const will = { topic: 'obk1234/connected', payload: Buffer.from('offline'), qos: 0, retain: false };
            const device = await open([cmd, { ...options, will }], publish('obk1234/led_enableAll/get', '1'));
            assert.strictEqual(val('obk1234.alive'), true);
            device.client.stream.destroy();
            await delay(150);
            assert.strictEqual(val('obk1234.alive'), false);
            assert.strictEqual(val('obk1234.unreach'), true);
        });
    });
});
