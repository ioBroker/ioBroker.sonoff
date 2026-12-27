/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const assert = require('node:assert');
const { ExpertFlags, expertChanges, groupObjects, isRarelyUsed, usedStateIds } = require('../build/lib/expertFlags');

const NS = 'sonoff.0';
const POW = `${NS}.Sonoff_POW`;

function channel(objects, id) {
    objects[id] = { _id: id, type: 'channel', common: { name: id }, native: {} };
}

function state(objects, id, role, type, common = {}) {
    objects[id] = {
        _id: id,
        type: 'state',
        common: { name: id.split('.').pop(), role, type, read: true, write: false, ...common },
        native: {},
    };
}

/** a Sonoff POW as the adapter creates it, and the info channel of the instance */
function installation() {
    const objects = {};
    channel(objects, POW);
    state(objects, `${POW}.alive`, 'indicator.reachable', 'boolean');
    state(objects, `${POW}.POWER`, 'switch', 'boolean', { write: true });
    state(objects, `${POW}.ENERGY_Power`, 'value.power', 'number', { unit: 'W' });
    state(objects, `${POW}.ENERGY_Voltage`, 'value.voltage', 'number', { unit: 'V' });
    state(objects, `${POW}.ENERGY_Factor`, 'value', 'number');
    state(objects, `${POW}.Wifi_SSId`, 'text', 'string');
    state(objects, `${POW}.Wifi_BSSId`, 'text', 'string');
    state(objects, `${POW}.Heap`, 'info.status', 'number', { unit: 'kB' });
    // no object for INFO: the state belongs to the channel
    state(objects, `${POW}.INFO.Module`, 'info.model', 'string');
    state(objects, `${POW}.INFO.SDK`, 'info.firmware', 'string');

    channel(objects, `${NS}.info`);
    state(objects, `${NS}.info.connection`, 'info.status', 'string');
    return objects;
}

/** the IDs that need a change to the given value, relative to `top` */
function changed(objects, top, expert) {
    return expertChanges(objects)
        .filter(change => change.expert === expert)
        .map(change => change.id.substring(top.length + 1))
        .sort();
}

/** an adapter with the given objects, which records what is written */
function createAdapter(objects) {
    const written = [];
    const timers = [];
    const adapter = {
        namespace: NS,
        log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
        written,
        timers,
        setTimeout: (cb, ms) => {
            const timer = { cb, ms, cleared: false };
            timers.push(timer);
            return timer;
        },
        clearTimeout: timer => (timer.cleared = true),
        getAdapterObjectsAsync: async () => JSON.parse(JSON.stringify(objects)),
        getForeignObjectAsync: async id => JSON.parse(JSON.stringify(objects[id] || null)),
        extendForeignObjectAsync: async (id, part) => {
            written.push({ id, expert: part.common.expert });
            Object.assign(objects[id].common, part.common);
        },
        setForeignObjectAsync: async (id, obj) => {
            written.push({ id, expert: obj.common.expert });
            objects[id] = obj;
        },
    };
    return adapter;
}

describe('Expert flag of the states', () => {
    it('groups every device and the objects at the top of the instance', () => {
        const objects = installation();
        objects[`${NS}.ble`] = { _id: `${NS}.ble`, type: 'folder', common: { name: 'ble' }, native: {} };
        objects[`${NS}.ble.AA`] = { _id: `${NS}.ble.AA`, type: 'device', common: { name: 'AA' }, native: {} };
        state(objects, `${NS}.ble.AA.temperature`, 'value.temperature', 'number');
        state(objects, 'sonoff.1.info.connection', 'info.status', 'string');

        const groups = groupObjects(objects, NS);
        assert.deepStrictEqual([...groups.keys()].sort(), [`${NS}.ble`, `${NS}.ble.AA`, POW, `${NS}.info`].sort());
        assert.deepStrictEqual(Object.keys(groups.get(`${NS}.ble.AA`)).sort(), [
            `${NS}.ble.AA`,
            `${NS}.ble.AA.temperature`,
        ]);
    });

    it('hides only the rarely used states', () => {
        const groups = groupObjects(installation(), NS);
        assert.deepStrictEqual(changed(groups.get(POW), POW, true), ['Heap', 'INFO.SDK', 'Wifi_BSSId']);
        const used = usedStateIds(groups.get(POW));
        assert.ok(used.has(`${POW}.POWER`));
        assert.ok(used.has(`${POW}.ENERGY_Power`));
    });

    it('does not hide a rarely used state the type-detector uses', () => {
        const objects = {};
        channel(objects, POW);
        state(objects, `${POW}.Heap`, 'value.temperature', 'number', { unit: '°C' });
        assert.ok(usedStateIds(objects).has(`${POW}.Heap`));
        assert.deepStrictEqual(expertChanges(objects), []);
    });

    it('shows every relay and sensor, although the type-detector uses only one per channel (#670)', () => {
        const objects = {};
        channel(objects, POW);
        for (let i = 1; i <= 4; i++) {
            state(objects, `${POW}.POWER${i}`, 'switch', 'boolean', { write: true });
            state(objects, `${POW}.DS18B20-${i}_Temperature`, 'value.temperature', 'number', { unit: '°C' });
        }
        // as version 5.5.0 left them
        const used = usedStateIds(objects);
        const states = Object.keys(objects).filter(id => objects[id].type === 'state' && !used.has(id));
        assert.ok(states.length > 0);
        states.forEach(id => (objects[id].common.expert = true));

        assert.deepStrictEqual(
            expertChanges(objects).sort((a, b) => (a.id < b.id ? -1 : 1)),
            states.sort().map(id => ({ id, expert: false })),
        );
    });

    it('knows the rarely used states with and without the object tree', () => {
        const rare = [
            'Heap',
            'STATE.Heap',
            'Time',
            'STATE.Time',
            'SENSOR.Time',
            'ENERGY.Time',
            'Wifi_Channel',
            'STATE.Wifi.Channel',
            'INFO.Core',
            'INFO.Info1_Core',
            'INFO.Info1.Core',
            'INFO.DNSServer1',
            'Backlog',
            'MqttPassword',
            'RESULT.MqttPassword',
            'Password1',
            'SetOption3',
            'RESULT.GPIO1',
        ];
        const visible = [
            'POWER',
            'POWER2',
            'STATE.POWER2',
            'alive',
            'unreach',
            'Uptime',
            'Vcc',
            'Wifi_RSSI',
            'Wifi_Signal',
            'Wifi_SSId',
            'STATE.Wifi.SSId',
            'INFO.Version',
            'INFO.Info1_Version',
            'INFO.Info2.IPAddress',
            'INFO.Hostname',
            'INFO.Mac',
            'INFO.RestartReason',
            'ENERGY_Total',
            'SENSOR.ENERGY.Today',
            'Channel_0',
            'Switch1',
            'Timer1_Time',
            'RESULT.Timer1_Mode',
            'PMS5003_PM2.5',
            'modeReadColors',
        ];
        assert.deepStrictEqual(
            rare.filter(id => !isRarelyUsed(`${POW}.${id}`)),
            [],
        );
        assert.deepStrictEqual(
            visible.filter(id => isRarelyUsed(`${POW}.${id}`)),
            [],
        );
        assert.strictEqual(isRarelyUsed(`${NS}.info.connection`), false);
        // created and hidden by dm-utils
        assert.strictEqual(isRarelyUsed(`${NS}.info.deviceManager`), true);
        // a device with the name of a rarely used state
        assert.strictEqual(isRarelyUsed(`${NS}.info.clients.Heap`), false);
    });

    it('does not count the type "info", which takes every state', () => {
        const groups = groupObjects(installation(), NS);
        assert.deepStrictEqual([...usedStateIds(groups.get(`${NS}.info`))], []);
    });

    it('detects the states directly in a device on their own', () => {
        const objects = {};
        objects[`${NS}.ble`] = { _id: `${NS}.ble`, type: 'folder', common: { name: 'ble' }, native: {} };
        objects[`${NS}.ble.AA`] = { _id: `${NS}.ble.AA`, type: 'device', common: { name: 'AA' }, native: {} };
        state(objects, `${NS}.ble.AA.temperature`, 'value.temperature', 'number', { unit: '°C' });
        state(objects, `${NS}.ble.AA.pid`, 'value', 'number');

        const group = groupObjects(objects, NS).get(`${NS}.ble.AA`);
        assert.deepStrictEqual([...usedStateIds(group)], [`${NS}.ble.AA.temperature`]);
    });

    it('shows a state again that the type-detector uses, and leaves right flags alone', () => {
        const group = groupObjects(installation(), NS).get(POW);
        group[`${POW}.POWER`].common.expert = true;
        group[`${POW}.Heap`].common.expert = true;
        assert.deepStrictEqual(changed(group, POW, false), ['POWER']);
        assert.ok(!changed(group, POW, true).includes('Heap'));
    });

    it('keeps the flag the user has set to false', async () => {
        const objects = installation();
        objects[`${POW}.Heap`].common.expert = false;
        objects[`${POW}.POWER`].common.expert = false;
        const adapter = createAdapter(objects);
        await new ExpertFlags(adapter).check();

        const ids = adapter.written.map(({ id }) => id);
        assert.ok(ids.includes(`${POW}.Wifi_BSSId`));
        assert.ok(!ids.includes(`${POW}.Heap`));
        assert.ok(!ids.includes(`${POW}.POWER`));
        assert.strictEqual(objects[`${POW}.Heap`].common.expert, false);
        assert.strictEqual(objects[`${POW}.POWER`].common.expert, false);
    });

    it('writes only the wrong flags, and removes the flag of a used state', async () => {
        const objects = installation();
        objects[`${POW}.POWER`].common.expert = true;
        const adapter = createAdapter(objects);
        const flags = new ExpertFlags(adapter);

        await flags.check();
        assert.deepStrictEqual(
            adapter.written.sort((a, b) => (a.id < b.id ? -1 : 1)),
            [
                { id: `${POW}.Heap`, expert: true },
                { id: `${POW}.INFO.SDK`, expert: true },
                { id: `${POW}.POWER`, expert: undefined },
                { id: `${POW}.Wifi_BSSId`, expert: true },
            ],
        );
        assert.strictEqual('expert' in objects[`${POW}.POWER`].common, false);

        adapter.written.length = 0;
        await flags.check();
        assert.deepStrictEqual(adapter.written, []);
    });

    it('checks again only for changes the type-detector looks at', async () => {
        const objects = installation();
        const adapter = createAdapter(objects);
        const flags = new ExpertFlags(adapter);
        await flags.check();

        // the expert flag written by the check, a new name: nothing to check
        flags.onObjectChange(`${POW}.Heap`, objects[`${POW}.Heap`]);
        flags.onObjectChange(`${POW}.POWER`, {
            ...objects[`${POW}.POWER`],
            common: { ...objects[`${POW}.POWER`].common, name: 'x' },
        });
        // objects of another instance
        flags.onObjectChange('sonoff.1.Dev.POWER', { type: 'state', common: { role: 'switch' } });
        assert.strictEqual(adapter.timers.length, 0);

        // a new state, a changed role and a deleted state are checked once, a few seconds later
        flags.onObjectChange(`${POW}.ENERGY_Today`, { type: 'state', common: { role: 'value.energy.consumed' } });
        flags.onObjectChange(`${POW}.Wifi_SSId`, { ...objects[`${POW}.Wifi_SSId`], common: { role: 'value' } });
        flags.onObjectChange(`${POW}.ENERGY_Factor`, null);
        assert.strictEqual(adapter.timers.length, 1);
        assert.ok(adapter.timers[0].ms > 0);
    });

    it('stops checking on unload', async () => {
        const adapter = createAdapter(installation());
        const flags = new ExpertFlags(adapter);
        flags.schedule();
        flags.stop();
        assert.strictEqual(adapter.timers[0].cleared, true);
        flags.schedule();
        assert.strictEqual(adapter.timers.length, 1);
    });
});
