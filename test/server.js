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
    });
});
