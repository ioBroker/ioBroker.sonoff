/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
// creates the self-signed certificate like js-controller does for the default certificates of ioBroker
const forge = require('node-forge');
// not the "mqtt" package: "./lib/mqttMock" replaces it with a fake client for the bridge tests
const mqttConnection = require('mqtt-connection');
const { createAdapter, delay } = require('./lib/mqttMock');
const MQTTServer = require('../build/lib/server').default;
const MQTTBase = require('../build/lib/mqttBase').default;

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
 * password, -1 = the connection was closed without an answer (the server closes the socket right after
 * refusing, so the CONNACK does not always arrive)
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
            assert.notStrictEqual(await connectOnce(port, 'speedy', 'wrong'), 0, 'the connection must be refused');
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
});
