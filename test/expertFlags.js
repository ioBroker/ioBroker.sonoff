/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const assert = require('node:assert');
const { ExpertFlags, expertChanges, groupObjects, usedStateIds } = require('../build/lib/expertFlags');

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
    // no object for INFO: the state belongs to the channel
    state(objects, `${POW}.INFO.Module`, 'info.model', 'string');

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

    it('hides the states the type-detector does not use', () => {
        const groups = groupObjects(installation(), NS);
        assert.deepStrictEqual(changed(groups.get(POW), POW, true), [
            'ENERGY_Factor',
            'INFO.Module',
            'Wifi_SSId',
            'alive',
        ]);
        const used = usedStateIds(groups.get(POW));
        assert.ok(used.has(`${POW}.POWER`));
        assert.ok(used.has(`${POW}.ENERGY_Power`));
    });

    it('does not count the type "info", which takes every state', () => {
        const groups = groupObjects(installation(), NS);
        assert.deepStrictEqual(changed(groups.get(`${NS}.info`), `${NS}.info`, true), ['connection']);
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
        group[`${POW}.alive`].common.expert = true;
        assert.deepStrictEqual(changed(group, POW, false), ['POWER']);
        assert.ok(!changed(group, POW, true).includes('alive'));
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
                { id: `${POW}.ENERGY_Factor`, expert: true },
                { id: `${POW}.INFO.Module`, expert: true },
                { id: `${POW}.POWER`, expert: undefined },
                { id: `${POW}.Wifi_SSId`, expert: true },
                { id: `${POW}.alive`, expert: true },
                { id: `${NS}.info.connection`, expert: true },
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
        flags.onObjectChange(`${POW}.alive`, objects[`${POW}.alive`]);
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
