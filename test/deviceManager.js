/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const assert = require('node:assert');
require('./lib/adapterCoreMock');
const { setup, delay } = require('./lib/mqttMock');
const { ACTIONS } = require('@iobroker/dm-utils');
const SonoffDeviceManagement = require('../build/lib/deviceManager').default;

const DEVICE = 'sonoff.0.DVES_123456';

/** Feeds one Tasmota device into the adapter and returns its device manager entry */
async function loadDevice(configOverrides, messages) {
    const { adapter, bridge, send } = setup(configOverrides);

    // STATUS6 carries the MQTT client ID, that is what the device channel is named after
    await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
    for (const [topic, payload] of messages) {
        await send(topic, payload);
    }

    const dm = new SonoffDeviceManagement(adapter);
    const devices = [];
    await dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });

    return { adapter, bridge, dm, devices, send };
}

/** Reduces the controls to what they mean, so two runs can be compared */
const shape = controls =>
    controls
        .map(control => `${control.type} ${control.id} -> ${control.stateId || ''}`)
        .sort()
        .join('\n');

describe('Device manager', function () {
    this.timeout(10000);

    // The controls of a device are found by data point name. "Create object tree" only moves those
    // data points into a folder per topic group, it does not change which of them a device has
    it('builds the same controls with and without "Create object tree"', async () => {
        const messages = [
            ['stat/kitchen/RESULT', '{"Dimmer":50,"CT":300,"Color":"FF0000","Shutter1":{"Position":30}}'],
            ['tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER1":"ON","Wifi":{"RSSI":70}}'],
        ];

        const flat = await loadDevice({ OBJ_TREE: false }, messages);
        const tree = await loadDevice({ OBJ_TREE: true }, messages);

        const flatControls = flat.devices[0].controls;
        assert.strictEqual(shape(flatControls).length > 0, true, 'the flat device must have controls');

        // Same controls, but pointing at the nested state IDs
        assert.deepStrictEqual(
            tree.devices[0].controls.map(c => `${c.type} ${c.id}`).sort(),
            flatControls.map(c => `${c.type} ${c.id}`).sort(),
        );

        const byId = controls => Object.fromEntries(controls.map(c => [c.id, c]));
        const treeById = byId(tree.devices[0].controls);
        assert.strictEqual(treeById.Dimmer.type, 'slider');
        assert.strictEqual(treeById.Dimmer.stateId, 'DVES_123456.RESULT.Dimmer');
        assert.strictEqual(byId(flatControls).Dimmer.stateId, 'DVES_123456.Dimmer');
        assert.strictEqual(treeById.CT.type, 'slider');
        assert.strictEqual(treeById.Color.type, 'color');
        assert.strictEqual(treeById.Shutter1_Position.type, 'slider');
        assert.strictEqual(treeById.POWER1.type, 'switch');

        await flat.bridge.destroy();
        await tree.bridge.destroy();
    });

    it('puts a device in the same group with and without "Create object tree"', async () => {
        const messages = [['stat/kitchen/RESULT', '{"Dimmer":50}']];

        const flat = await loadDevice({ OBJ_TREE: false }, messages);
        const tree = await loadDevice({ OBJ_TREE: true }, messages);

        assert.strictEqual(flat.devices[0].group.key, 'light');
        assert.strictEqual(tree.devices[0].group.key, 'light');

        await flat.bridge.destroy();
        await tree.bridge.destroy();
    });

    // Tasmota reports a reading with the name of the sensor in front of it, e.g. "AM2301_Temperature",
    // so the plain data point name is never the whole state ID
    it('recognizes a sensor device by the readings its sensor reports', async () => {
        const messages = [
            ['tele/kitchen/SENSOR', '{"Time":"2026-08-26T12:00:00","AM2301":{"Temperature":21.6,"Humidity":54.7}}'],
        ];

        const flat = await loadDevice({ OBJ_TREE: false }, messages);
        const tree = await loadDevice({ OBJ_TREE: true }, messages);

        assert.strictEqual(flat.devices[0].group.key, 'sensor');
        assert.strictEqual(tree.devices[0].group.key, 'sensor');

        await flat.bridge.destroy();
        await tree.bridge.destroy();
    });

    it('shows a power reading only once, even if it exists nested and bare', async () => {
        const { adapter, bridge, dm } = await loadDevice({ OBJ_TREE: true }, [
            ['tele/kitchen/SENSOR', '{"Time":"2026-08-26T12:00:00","ENERGY":{"Power":12,"Voltage":231}}'],
        ]);

        // A leftover from before "Create object tree" was switched on
        adapter.objects[`${DEVICE}.ENERGY.Power`] = {
            _id: `${DEVICE}.ENERGY.Power`,
            type: 'state',
            common: { type: 'number', role: 'value', read: true, write: false, name: 'Power' },
            native: {},
        };
        adapter.states[`${DEVICE}.ENERGY.Power`] = { val: 99, ack: true, ts: 42 };
        dm.onObjectChange(`${DEVICE}.ENERGY.Power`, adapter.objects[`${DEVICE}.ENERGY.Power`]);
        dm.onStateChange(`${DEVICE}.ENERGY.Power`, adapter.states[`${DEVICE}.ENERGY.Power`]);

        const details = await dm.getDeviceDetails(DEVICE);
        const powerItems = Object.keys(details.schema.items).filter(key => key.startsWith('energy_'));
        assert.deepStrictEqual(powerItems.sort(), ['energy_SENSOR_ENERGY_Power', 'energy_SENSOR_ENERGY_Voltage']);

        await bridge.destroy();
    });

    // The device manager rates the signal in dBm, Tasmota's "RSSI" is the link quality in percent
    it('binds the connection and the signal in dBm to their states', async () => {
        const { bridge, devices } = await loadDevice({}, [
            ['tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","Wifi":{"RSSI":52,"Signal":-74}}'],
        ]);
        assert.deepStrictEqual(devices[0].status, {
            connection: { stateId: `${DEVICE}.alive`, mapping: { true: 'connected', false: 'disconnected' } },
            rssi: { stateId: `${DEVICE}.Wifi_Signal` },
            battery: undefined,
        });
        assert.deepStrictEqual(devices[0].backgroundColor, {
            stateId: `${DEVICE}.alive`,
            mapping: { false: '#f44336' },
        });

        // an older Tasmota without "Signal" shows no signal instead of a wrong one
        const old = await loadDevice({}, [['tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","Wifi":{"RSSI":52}}']]);
        assert.strictEqual(old.devices[0].status.rssi, undefined);

        await bridge.destroy();
        await old.bridge.destroy();
    });

    it('offers the firmware update only for an older Tasmota version', async () => {
        const firmware = version => [
            ['stat/kitchen/STATUS2', `{"StatusFWR":{"Version":"${version}","Hardware":"ESP8266EX"}}`],
            ['tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER":"ON"}'],
        ];

        const old = await loadDevice({}, firmware('14.2.0(tasmota)'));
        old.dm.setLatestFirmware('15.0.1');
        const devices = [];
        await old.dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });
        assert.deepStrictEqual(devices[0].update, {
            available: true,
            version: '14.2.0(tasmota)',
            newVersion: '15.0.1',
        });
        assert.ok(devices[0].actions.find(action => action.id === ACTIONS.UPDATE));

        const current = await loadDevice({}, firmware('15.0.1(tasmota)'));
        current.dm.setLatestFirmware('15.0.1');
        devices.length = 0;
        await current.dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });
        assert.strictEqual(devices[0].update.available, false);
        assert.ok(!devices[0].actions.find(action => action.id === ACTIONS.UPDATE));

        await old.bridge.destroy();
        await current.bridge.destroy();
    });

    it('updates the firmware and waits for the new version', async () => {
        const { adapter, bridge, client, send } = setup();
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/STATUS2', '{"StatusFWR":{"Version":"14.2.0(tasmota)"}}');

        const dm = new SonoffDeviceManagement(adapter);
        dm.setLatestFirmware('15.0.1');
        const devices = [];
        await dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });
        const update = devices[0].actions.find(action => action.id === ACTIONS.UPDATE);

        const messages = [];
        const context = {
            showMessage: async text => messages.push(text.en),
            openProgress: async () => ({ update: async () => {}, close: async () => {} }),
        };
        client.published.length = 0;
        const running = update.handler(DEVICE, context);
        await delay(100);
        assert.deepStrictEqual(client.published, [{ topic: 'cmnd/kitchen/Upgrade', payload: '1' }]);

        // After the restart the device reports the new version
        await send('stat/kitchen/STATUS2', '{"StatusFWR":{"Version":"15.0.1(tasmota)"}}');
        dm.onStateChange(`${DEVICE}.INFO.Version`, adapter.states[`${DEVICE}.INFO.Version`]);

        assert.deepStrictEqual(await running, { refresh: 'devices' });
        assert.deepStrictEqual(messages, ['The firmware was updated to 15.0.1(tasmota)']);
        // sent with setImmediate
        await delay(10);
        // The command must not stay on the broker, otherwise a client which republishes it (e.g. the
        // ioBroker MQTT adapter after its restart) starts the update again
        assert.deepStrictEqual(client.published.slice(-1), [
            { topic: 'cmnd/kitchen/Upgrade', payload: '', retain: true },
        ]);

        await bridge.destroy();
    });

    it('removes the update command at the end if the connection to the broker was lost', async () => {
        const { adapter, bridge, client, send } = setup();
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/STATUS2', '{"StatusFWR":{"Version":"14.2.0(tasmota)"}}');

        const dm = new SonoffDeviceManagement(adapter);
        dm.setLatestFirmware('15.0.1');
        const devices = [];
        await dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });
        const update = devices[0].actions.find(action => action.id === ACTIONS.UPDATE);
        const context = {
            showMessage: async () => {},
            openProgress: async () => ({ update: async () => {}, close: async () => {} }),
        };
        const running = update.handler(DEVICE, context);
        await delay(100);

        client.published.length = 0;
        client.emit('close');
        await bridge.queue;
        dm.onStateChange(`${DEVICE}.alive`, adapter.states[`${DEVICE}.alive`]);
        assert.strictEqual(adapter.states[`${DEVICE}.alive`].val, false);
        // the progress is checked every 2 seconds
        await delay(2500);
        assert.deepStrictEqual(client.published, []);

        client.emit('connect');
        await send('stat/kitchen/STATUS2', '{"StatusFWR":{"Version":"15.0.1(tasmota)"}}');
        dm.onStateChange(`${DEVICE}.INFO.Version`, adapter.states[`${DEVICE}.INFO.Version`]);
        await running;
        await delay(10);
        assert.deepStrictEqual(client.published, [{ topic: 'cmnd/kitchen/Upgrade', payload: '', retain: true }]);

        await bridge.destroy();
    });

    it('removes the update command only once with the built-in server, which has no connection to a broker', async () => {
        const { adapter, bridge, send } = setup();
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/STATUS2', '{"StatusFWR":{"Version":"14.2.0(tasmota)"}}');

        const dm = new SonoffDeviceManagement(adapter);
        dm.setLatestFirmware('15.0.1');
        const devices = [];
        await dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });
        const update = devices[0].actions.find(action => action.id === ACTIONS.UPDATE);

        const payloads = [];
        adapter.config.useExternalBroker = false;
        // the device restarts, so the built-in server does not know it at the moment
        adapter.server = { sendCommand: (id, command, payload) => payloads.push(payload) && payload === '1' };
        const running = update.handler(DEVICE, {
            showMessage: async () => {},
            openProgress: async () => ({ update: async () => {}, close: async () => {} }),
        });
        await send('tele/kitchen/LWT', 'Offline');
        dm.onStateChange(`${DEVICE}.alive`, adapter.states[`${DEVICE}.alive`]);
        // the progress is checked every 2 seconds
        await delay(2500);
        assert.deepStrictEqual(payloads, ['1', '']);

        await send('stat/kitchen/STATUS2', '{"StatusFWR":{"Version":"15.0.1(tasmota)"}}');
        dm.onStateChange(`${DEVICE}.INFO.Version`, adapter.states[`${DEVICE}.INFO.Version`]);
        await running;
        assert.deepStrictEqual(payloads, ['1', '']);

        await bridge.destroy();
    });

    // After the update the device only sends INFO1, which is "INFO.Info1.Version" with "Create object tree".
    // That must finish the update, and "INFO.Version" (STATUS2) has to be requested again
    it('detects the new version from INFO1 with "Create object tree"', async () => {
        const { adapter, bridge, client, send } = setup({ OBJ_TREE: true });
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/STATUS2', '{"StatusFWR":{"Version":"14.2.0(tasmota)"}}');
        await send('tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER":"ON"}');

        const dm = new SonoffDeviceManagement(adapter);
        dm.setLatestFirmware('15.0.1');
        const devices = [];
        await dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });
        const update = devices[0].actions.find(action => action.id === ACTIONS.UPDATE);

        const messages = [];
        const context = {
            showMessage: async text => messages.push(text.en),
            openProgress: async () => ({ update: async () => {}, close: async () => {} }),
        };
        const running = update.handler(DEVICE, context);
        await delay(100);

        client.published.length = 0;
        await send('tele/kitchen/INFO1', '{"Info1":{"Module":"Generic","Version":"15.0.1(tasmota)"}}');
        const info1Id = `${DEVICE}.INFO.Info1.Version`;
        assert.strictEqual(adapter.states[info1Id]?.val, '15.0.1(tasmota)');
        dm.onStateChange(info1Id, adapter.states[info1Id]);

        assert.ok(client.published.some(p => p.topic === 'cmnd/kitchen/Status' && p.payload === '2'));
        assert.ok(client.published.some(p => p.topic === 'cmnd/kitchen/Status' && p.payload === '5'));

        assert.deepStrictEqual(await running, { refresh: 'devices' });
        assert.deepStrictEqual(messages, ['The firmware was updated to 15.0.1(tasmota)']);

        await bridge.destroy();
    });

    // The server/bridge creates every object only once per adapter run, so deleting the data points
    // is only half the job - the cache has to be dropped as well, see MQTTBase.forgetObjects
    it('recreates the deleted data points without a restart of the adapter', async () => {
        const telemetry = ['tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER1":"ON"}'];
        const { adapter, bridge, dm, send } = await loadDevice({ OBJ_TREE: false }, [telemetry]);

        assert.ok(adapter.objects[`${DEVICE}.POWER1`], 'the data point must exist before the reset');

        await dm.handleRecreateDevice(DEVICE, {});

        assert.ok(!adapter.objects[`${DEVICE}.POWER1`], 'the data point must be deleted');
        assert.ok(adapter.objects[DEVICE], 'the device itself (and its name) must be kept');
        assert.ok(adapter.objects[`${DEVICE}.alive`], 'alive is written by the adapter, not by the device');

        await send(...telemetry);

        assert.ok(adapter.objects[`${DEVICE}.POWER1`], 'the data point must be recreated by the next message');
        assert.strictEqual(adapter.states[`${DEVICE}.POWER1`].val, true);

        await bridge.destroy();
    });

    // The folder of a group must not stay, else the plain value with the same name cannot be stored
    it('deletes the folder of an RF key too, so its states get their current IDs', async () => {
        const key = `${DEVICE}.RESULT.RfKey1`;
        const group = ['stat/kitchen/RESULT', '{"RfKey1":{"Sync":14700,"Low":460,"High":1390,"Data":"D0E014"}}'];
        const value = ['stat/kitchen/RESULT', '{"RfKey1":"Learned sent"}'];
        const { adapter, bridge, send } = setup({ OBJ_TREE: true });
        for (const id of [`${DEVICE}.RESULT`, key]) {
            adapter.objects[id] = { _id: id, type: 'folder', common: { name: '' }, native: {} };
        }
        for (const name of ['Sync', 'Low', 'High', 'Data']) {
            const id = `${key}.${name}`;
            const type = name === 'Data' ? 'string' : 'number';
            adapter.objects[id] = { _id: id, type: 'state', common: { name, type, role: 'state' }, native: {} };
        }
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send(...group);
        await send(...value);
        assert.strictEqual(adapter.states[key], undefined, 'the ID is used by the folder');

        const dm = new SonoffDeviceManagement(adapter);
        await dm.loadDevices({ addDevice: () => {}, setTotalDevices: () => {} });
        await dm.handleRecreateDevice(DEVICE, {});
        assert.deepStrictEqual(
            Object.keys(adapter.objects).filter(id => adapter.objects[id].type === 'folder'),
            [`${DEVICE}.RESULT`],
        );

        await send(...group);
        await send(...value);
        assert.strictEqual(adapter.objects[`${DEVICE}.RESULT`]?.type, 'folder');
        assert.strictEqual(adapter.objects[key]?.type, 'state');
        assert.strictEqual(adapter.states[key]?.val, 'Learned sent');
        assert.strictEqual(adapter.states[`${key}_Sync`]?.val, 14700);
        assert.ok(!Object.keys(adapter.objects).some(id => id.startsWith(`${key}.`)));

        await bridge.destroy();
    });

    // A data point without "common" can be left behind by a much older adapter version or a manual
    // edit. It must not take down the whole device list - only the device manager entry is affected.
    it('still lists devices when one data point object has no "common"', async () => {
        const { adapter, bridge, send } = setup({ OBJ_TREE: false });

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER1":"ON"}');

        adapter.objects[`${DEVICE}.LegacyLeftover`] = {
            _id: `${DEVICE}.LegacyLeftover`,
            type: 'state',
            native: {},
        };

        const dm = new SonoffDeviceManagement(adapter);
        const devices = [];
        await dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });

        assert.strictEqual(devices.length, 1, 'the device must still be reported');

        await bridge.destroy();
    });

    // A leftover from before "Create object tree" was toggled (e.g. a nested "RESULT.POWER" next to
    // the current bare "POWER") flattens to the same control ID (see `flatName`). Only one control per
    // ID may be built, or the Device Manager rejects the whole device as a duplicate.
    it('builds only one control when a data point exists both bare and nested', async () => {
        const { adapter, bridge, send } = setup({ OBJ_TREE: false });

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER":"ON"}');

        adapter.objects[`${DEVICE}.RESULT.POWER`] = {
            _id: `${DEVICE}.RESULT.POWER`,
            type: 'state',
            common: { type: 'boolean', write: true, role: 'switch' },
            native: {},
        };
        adapter.states[`${DEVICE}.RESULT.POWER`] = { val: true, ts: 1, ack: true };

        const dm = new SonoffDeviceManagement(adapter);
        const devices = [];
        await dm.loadDevices({ addDevice: device => devices.push(device), setTotalDevices: () => {} });

        assert.strictEqual(devices.length, 1, 'the device must still be reported');
        const powerControls = devices[0].controls.filter(c => c.id === 'POWER');
        assert.strictEqual(powerControls.length, 1, 'only one "POWER" control may exist');
        assert.strictEqual(powerControls[0].stateId, `DVES_123456.POWER`, 'the freshest copy must win');

        await bridge.destroy();
    });

    // With "Create object tree" on, a relay is stored twice by design: nested from the telemetry
    // ("STATE.POWER") and bare from its own "stat/.../POWER" topic, kept in sync by the adapter. The
    // duplicate control ID of exactly this setup hid every device of the adapter.
    // https://github.com/ioBroker/ioBroker.sonoff/issues/604
    it('builds only one power switch when "Create object tree" stores POWER twice', async () => {
        const { adapter, bridge, dm, devices } = await loadDevice({ OBJ_TREE: true }, [
            ['stat/kitchen/POWER', 'ON'],
            ['tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER":"ON"}'],
        ]);
        assert.ok(adapter.objects[`${DEVICE}.POWER`], 'the bare copy must exist');
        assert.ok(adapter.objects[`${DEVICE}.STATE.POWER`], 'the nested copy must exist');

        assert.strictEqual(devices.length, 1, 'the device must be reported');
        assert.strictEqual(devices[0].controls.filter(c => c.id === 'POWER').length, 1);

        // The copy that was updated last wins, even if its value did not change
        const powerStateId = async () => {
            const reloaded = [];
            await dm.loadDevices({ addDevice: device => reloaded.push(device), setTotalDevices: () => {} });
            return reloaded[0].controls.find(c => c.id === 'POWER').stateId;
        };
        dm.onStateChange(`${DEVICE}.POWER`, { val: true, ack: true, ts: 50 });
        dm.onStateChange(`${DEVICE}.STATE.POWER`, { val: true, ack: true, ts: 100 });
        assert.strictEqual(await powerStateId(), 'DVES_123456.STATE.POWER');
        dm.onStateChange(`${DEVICE}.POWER`, { val: true, ack: true, ts: 150 });
        assert.strictEqual(await powerStateId(), 'DVES_123456.POWER');

        await bridge.destroy();
    });
});
