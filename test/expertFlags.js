/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const assert = require('node:assert');
const { showHiddenStates } = require('../build/lib/expertFlags');
const { setup } = require('./lib/mqttMock');

const NS = 'sonoff.0';

function state(id, common = {}) {
    return {
        _id: `${NS}.${id}`,
        type: 'state',
        common: { name: id, role: 'state', type: 'string', read: true, write: false, ...common },
        native: { topic: id },
    };
}

/** an adapter with the given states, which records what is written */
function createAdapter(states) {
    const objects = new Map(states.map(obj => [obj._id, structuredClone(obj)]));
    const written = [];
    const logs = { info: [], warn: [] };
    return {
        namespace: NS,
        objects,
        written,
        logs,
        log: { info: text => logs.info.push(text), warn: text => logs.warn.push(text) },
        getForeignObjectAsync: async id => structuredClone(objects.get(id) || null),
        setForeignObjectAsync: async (id, obj) => {
            if (id.endsWith('.Vcc')) {
                throw new Error('no permission');
            }
            written.push(obj);
            objects.set(id, obj);
        },
    };
}

const running = () => false;

describe('Expert flag of the states', () => {
    it('shows the states hidden by version 5.5.0, except the internal ones', async () => {
        const custom = { 'history.0': { enabled: true } };
        const states = [
            state('DVES_1.POWER'),
            state('DVES_1.POWER1', { expert: true, custom }),
            state('DVES_1.INFO.Hostname', { expert: true }),
            state('info.clients.DVES_1', { expert: true }),
            state('info.connection', { expert: true }),
            state('info.deviceManager', { expert: true }),
        ];
        const adapter = createAdapter(states);

        await showHiddenStates(adapter, states, running);
        // only the flag is gone, and only the hidden states are written
        assert.deepStrictEqual(adapter.written, [
            state('DVES_1.POWER1', { custom }),
            state('DVES_1.INFO.Hostname'),
            state('info.clients.DVES_1'),
        ]);
        assert.strictEqual(adapter.logs.info.length, 1);
        assert.match(adapter.logs.info[0], /^3 state\(s\)/);

        // the next start has nothing to do
        await showHiddenStates(adapter, [...adapter.objects.values()], running);
        assert.strictEqual(adapter.written.length, 3);
        assert.strictEqual(adapter.logs.info.length, 1);
    });

    it('keeps what the user changes in the meantime', async () => {
        const states = ['Time', 'Uptime', 'Sleep'].map(name => state(`DVES_1.${name}`, { expert: true }));
        const adapter = createAdapter(states);
        adapter.objects.get(states[0]._id).common.name = 'Mine';
        delete adapter.objects.get(states[1]._id).common.expert;
        adapter.objects.delete(states[2]._id);

        await showHiddenStates(adapter, states, running);
        assert.deepStrictEqual(adapter.written, [state('DVES_1.Time', { name: 'Mine' })]);
    });

    it('goes on if a state cannot be written', async () => {
        const states = [state('DVES_1.Vcc', { expert: true }), state('DVES_1.alive', { expert: true })];
        const adapter = createAdapter(states);

        await showHiddenStates(adapter, states, running);
        assert.deepStrictEqual(adapter.written, [state('DVES_1.alive')]);
        assert.strictEqual(adapter.logs.warn.length, 1);
    });

    it('ends when the adapter is stopped', async () => {
        const states = ['Time', 'Uptime', 'Sleep'].map(name => state(`DVES_1.${name}`, { expert: true }));
        const adapter = createAdapter(states);

        await showHiddenStates(adapter, states, () => adapter.written.length > 0);
        assert.strictEqual(adapter.written.length, 1);
    });

    for (const OBJ_TREE of [false, true]) {
        it(`creates the states of a device without the flag (OBJ_TREE: ${OBJ_TREE})`, async () => {
            const { adapter, bridge, send } = setup({ OBJ_TREE });
            await send('stat/cs720/STATUS6', '{"StatusMQT":{"MqttClient":"cs720"}}');
            await send('stat/cs720/POWER', 'ON');
            await send(
                'tele/cs720/INFO2',
                '{"Info2":{"WebServerMode":"Admin","Hostname":"cs720","IPAddress":"192.0.2.9"}}',
            );
            await send(
                'tele/cs720/STATE',
                '{"Uptime":"0T01:00:00","Vcc":3.4,"LoadAvg":19,"POWER":"ON","Wifi":{"AP":1,"SSId":"net","RSSI":80}}',
            );

            const states = Object.values(adapter.objects).filter(obj => obj.type === 'state');
            for (const name of ['alive', 'unreach', 'Backlog', 'Hostname', 'POWER', 'LoadAvg', 'SSId']) {
                assert.ok(
                    states.some(obj => obj._id.startsWith(`${NS}.cs720.`) && obj._id.endsWith(name)),
                    name,
                );
            }
            assert.deepStrictEqual(
                states.filter(obj => 'expert' in obj.common),
                [],
            );

            await bridge.destroy();
        });
    }
});
