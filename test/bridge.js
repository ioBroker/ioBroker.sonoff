/* jshint -W097 */
/* jshint strict: true */
/* jslint node: true */
/* jslint esversion: 6 */
'use strict';

const assert = require('node:assert');
const { ChannelDetector } = require('@iobroker/type-detector');
const { setup, delay } = require('./lib/mqttMock');

describe('MQTT bridge (external broker)', function () {
    this.timeout(10000);

    it('subscribes to the configured topics', async () => {
        const { client, bridge } = setup();
        assert.deepStrictEqual(client.subscriptions, ['tele/#', 'stat/#', '+/tele/+', '+/stat/+', '+/led_+/get']);
        await bridge.destroy();
    });

    it('uses the configured connection options', async () => {
        const { client, bridge } = setup({
            externalBrokerClientId: 'my_client',
            externalBrokerKeepalive: '30',
            externalBrokerCleanSession: false,
        });
        assert.strictEqual(client.url, 'mqtt://localhost:1883');
        assert.strictEqual(client.options.clientId, 'my_client');
        assert.strictEqual(client.options.keepalive, 30);
        assert.strictEqual(client.options.clean, false);
        // otherwise the client would not subscribe with a resumed session, and no stored last will would arrive
        assert.strictEqual(client.options.resubscribe, false);
        assert.strictEqual(client.options.reconnectOnConnackError, true);
        assert.strictEqual(client.options.rejectUnauthorized, undefined, 'no TLS options without an encrypted URL');
        await bridge.destroy();
    });

    it('adds the TLS options for encrypted connections', async () => {
        const { client, bridge } = setup({
            externalBrokerUrl: 'mqtts://broker:8883',
            externalBrokerRejectUnauthorized: false,
        });
        assert.strictEqual(client.url, 'mqtts://broker:8883');
        assert.strictEqual(client.options.rejectUnauthorized, false);
        await bridge.destroy();
    });

    it('buffers messages of unknown devices and names them by their MQTT client ID', async () => {
        const { adapter, bridge, client, send } = setup();

        await send('tele/kitchen/SENSOR', '{"Time":"2026-08-11T10:00:00","AM2301":{"Temperature":21.5}}');
        assert.ok(
            client.published.find(p => p.topic === 'cmnd/kitchen/Status' && p.payload === '6'),
            'the device must be asked for its name',
        );
        assert.deepStrictEqual(Object.keys(adapter.objects), [], 'no device may be created before the name is known');

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        assert.ok(adapter.objects['sonoff.0.DVES_123456'], 'device object must exist');
        assert.ok(adapter.objects['sonoff.0.DVES_123456.alive'], 'alive object must exist');
        assert.strictEqual(
            adapter.states['sonoff.0.DVES_123456.AM2301_Temperature']?.val,
            21.5,
            'the buffered message must be processed',
        );

        await bridge.destroy();
    });

    it('processes repeated messages which contain the hostname', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('tele/kitchen/STATE', '{"Time":"2026-08-11T10:05:00","Hostname":"tasmota-kitchen","POWER":"ON"}');
        await send('tele/kitchen/STATE', '{"Time":"2026-08-11T10:10:00","Hostname":"tasmota-kitchen","POWER":"OFF"}');

        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.POWER']?.val, false, 'the second STATE must be stored');
        assert.ok(
            !adapter.objects['sonoff.0.tasmota-kitchen'],
            'the hostname must not rename a device which is named by its MQTT client ID',
        );

        await bridge.destroy();
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/653
    it('does not rename a device by its hostname after a restart', async () => {
        const { adapter, bridge, client, send } = setup();
        // created before the restart with the MQTT client ID, which is equal to the topic
        adapter.objects['sonoff.0.Steckdose_LTE-Modem'] = {
            _id: 'sonoff.0.Steckdose_LTE-Modem',
            type: 'channel',
            common: { name: 'Steckdose_LTE-Modem' },
            native: {},
        };
        const infos = [];
        adapter.log.info = text => infos.push(text);

        await send(
            'tele/Steckdose_LTE-Modem/STATE',
            '{"Time":"2026-12-14T03:23:58","Hostname":"Steckdose-LTE-Modem-3475","POWER":"ON"}',
        );
        assert.ok(
            client.published.find(p => p.topic === 'cmnd/Steckdose_LTE-Modem/Status' && p.payload === '6'),
            'the device must be asked for its MQTT client ID',
        );
        assert.ok(!adapter.objects['sonoff.0.Steckdose-LTE-Modem-3475'], 'the hostname must not be used yet');

        await send('stat/Steckdose_LTE-Modem/STATUS6', '{"StatusMQT":{"MqttClient":"Steckdose_LTE-Modem"}}');
        assert.ok(!adapter.objects['sonoff.0.Steckdose-LTE-Modem-3475'], 'the device must not be renamed');
        assert.strictEqual(adapter.states['sonoff.0.Steckdose_LTE-Modem.POWER']?.val, true);
        assert.ok(!infos.find(text => text.startsWith('Renaming device')), infos.join('\n'));

        await send(
            'tele/Steckdose_LTE-Modem/STATE',
            '{"Time":"2026-12-14T03:28:58","Hostname":"Steckdose-LTE-Modem-3475","POWER":"OFF"}',
        );
        assert.ok(!adapter.objects['sonoff.0.Steckdose-LTE-Modem-3475'], 'the device must not be renamed later');

        await bridge.destroy();
    });

    it('ignores the hostname from stat/RESULT and unresolved templates', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"kitchen"}}');
        await send('stat/kitchen/RESULT', '{"Hostname":"%s-%04d"}');
        await send('stat/kitchen/RESULT', '{"Hostname":"tasmota-kitchen"}');
        assert.ok(adapter.objects['sonoff.0.kitchen'], 'the device must keep its name');
        assert.ok(!adapter.objects['sonoff.0.%s-%04d'] && !adapter.objects['sonoff.0._s-_04d']);
        assert.ok(!adapter.objects['sonoff.0.tasmota-kitchen']);

        await bridge.destroy();
    });

    it('uses the hostname if the device does not send its MQTT client ID', async () => {
        const { adapter, bridge, send } = setup();

        await send('tele/kitchen/STATE', '{"Time":"2026-12-14T10:00:00","Hostname":"tasmota-kitchen","POWER":"ON"}');
        assert.ok(!adapter.objects['sonoff.0.tasmota-kitchen'], 'nothing may be created before the timeout');

        // do not wait 30 seconds for the timer
        await bridge.fallbackToTopicPrefix('kitchen');
        await delay(50);
        assert.strictEqual(adapter.states['sonoff.0.tasmota-kitchen.POWER']?.val, true);

        await bridge.destroy();
    });

    it('requests and stores the device information', async () => {
        const { adapter, bridge, client, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        assert.ok(client.published.find(p => p.topic === 'cmnd/kitchen/Status' && p.payload === '5'));
        assert.ok(client.published.find(p => p.topic === 'cmnd/kitchen/Status' && p.payload === '2'));

        await send('stat/kitchen/STATUS5', '{"StatusNET":{"Hostname":"tasmota-kitchen","IPAddress":"192.168.1.55"}}');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.INFO.IPAddress']?.val, '192.168.1.55');

        await bridge.destroy();
    });

    // https://github.com/ioBroker/ioBroker.sonoff/pull/513
    it('stores the network and firmware information of a device', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send(
            'stat/kitchen/STATUS5',
            '{"StatusNET":{"Hostname":"tasmota-1234","IPAddress":"192.168.1.55","Gateway":"192.168.1.1","Subnetmask":"255.255.255.0","DNSServer1":"192.168.1.1","Mac":"AB:CD:EF:01:23:45","Webserver":2,"HTTP_API":1,"WifiConfig":4,"WifiPower":17}}',
        );
        await send(
            'stat/kitchen/STATUS2',
            '{"StatusFWR":{"Version":"14.2.0(tasmota)","BuildDateTime":"2026-01-01T10:00:00","Core":"2_7_4_9","SDK":"2.2.2","CpuFrequency":80,"Hardware":"ESP8266EX"}}',
        );

        const states = adapter.states;
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.Mac']?.val, 'AB:CD:EF:01:23:45');
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.IPAddress']?.val, '192.168.1.55');
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.Gateway']?.val, '192.168.1.1');
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.Subnetmask']?.val, '255.255.255.0');
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.WifiPower']?.val, 17);
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.Version']?.val, '14.2.0(tasmota)');
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.Hardware']?.val, 'ESP8266EX');
        assert.strictEqual(states['sonoff.0.DVES_123456.INFO.CpuFrequency']?.val, 80);

        const mac = adapter.objects['sonoff.0.DVES_123456.INFO.Mac'];
        assert.strictEqual(mac?.common.type, 'string');
        assert.strictEqual(mac?.common.role, 'info.mac');

        await bridge.destroy();
    });

    it('gives the diagnostic values roles which the type-detector does not take for a device', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send(
            'tele/kitchen/STATE',
            '{"Time":"2021-05-02T18:08:19","Uptime":"0T03:15:43","UptimeSec":11743,"Heap":26,"SleepMode":"Dynamic","Sleep":50,"LoadAvg":19,"MqttCount":11,"POWER":"ON","Fade":"OFF","Wifi":{"AP":1,"SSId":"Skynet","BSSId":"3C:A6:2F:23:6A:94","Channel":6,"RSSI":52,"Signal":-74,"LinkCount":1,"Downtime":"0T00:00:07"}}',
        );
        await send('stat/kitchen/RESULT', '{"GPIO1":17,"FriendlyName1":"Kitchen"}');

        const common = id => adapter.objects[`sonoff.0.DVES_123456.${id}`]?.common;
        // "Wifi.Channel" was a writable level and so detected as a dimmer
        assert.strictEqual(common('Wifi_Channel')?.role, 'info.status');
        assert.strictEqual(common('Wifi_Channel')?.write, false);
        assert.strictEqual(common('Wifi_Signal')?.role, 'value.rssi');
        assert.strictEqual(common('Wifi_Signal')?.unit, 'dBm');
        assert.strictEqual(common('Wifi_SSId')?.role, 'text');
        assert.strictEqual(common('Heap')?.role, 'info.status');
        assert.strictEqual(common('UptimeSec')?.role, 'value.interval');
        assert.strictEqual(common('Fade')?.role, 'switch.setting');
        assert.strictEqual(common('POWER')?.role, 'switch');
        // answers to commands stay writable, but are neither a level nor a switch
        assert.strictEqual(common('GPIO1')?.role, 'state');
        assert.strictEqual(common('GPIO1')?.write, true);
        assert.strictEqual(common('FriendlyName1')?.role, 'text');
        assert.strictEqual(common('FriendlyName1')?.write, true);

        await bridge.destroy();
    });

    it('updates the roles of the older versions, but keeps the roles changed by the user', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        const create = (id, common) =>
            (adapter.objects[`sonoff.0.DVES_123456.${id}`] = {
                _id: `sonoff.0.DVES_123456.${id}`,
                type: 'state',
                common: { name: id, read: true, ...common },
                native: {},
            });
        create('Hostname', { type: 'string', role: 'state', write: false });
        create('Wifi_Channel', { type: 'number', role: 'level', write: true });
        create('Heap', { type: 'number', role: 'value', write: false });
        create('POWER', { type: 'boolean', role: 'switch.light', write: true });
        create('POWER1', { type: 'boolean', role: 'switch.power', write: true });

        await send(
            'tele/kitchen/STATE',
            '{"Time":"2021-05-02T18:08:19","Hostname":"tasmota-kitchen","Heap":26,"POWER":"ON","POWER1":"OFF","Wifi":{"Channel":6}}',
        );

        const common = id => adapter.objects[`sonoff.0.DVES_123456.${id}`]?.common;
        assert.strictEqual(common('Hostname')?.role, 'info.name');
        assert.strictEqual(common('Wifi_Channel')?.role, 'info.status');
        assert.strictEqual(common('Wifi_Channel')?.write, false);
        assert.strictEqual(common('Heap')?.role, 'info.status');
        assert.strictEqual(common('Heap')?.unit, 'kB');
        assert.strictEqual(common('POWER')?.role, 'switch.light', 'the role set by the user must be kept');
        // "switch.power" is detected neither as light nor as socket
        assert.strictEqual(common('POWER1')?.role, 'switch');

        await bridge.destroy();
    });

    for (const OBJ_TREE of [false, true]) {
        const energy = OBJ_TREE ? 'SENSOR.ENERGY.' : 'ENERGY_';
        const gas = OBJ_TREE ? 'SENSOR.Gas.' : 'Gas_';

        it(`updates the roles of the energy counters (OBJ_TREE: ${OBJ_TREE})`, async () => {
            const { adapter, bridge, send } = setup({ OBJ_TREE });
            await send('stat/plug/STATUS6', '{"StatusMQT":{"MqttClient":"plug"}}');
            // [name, role of an older version, role after the update]
            const counters = [
                [`${energy}Total`, 'value.power.consumption', 'value.energy.consumed'],
                [`${energy}Today`, 'value.energy.consumed', 'value.energy'],
                [`${energy}Yesterday`, 'value.mine', 'value.mine'],
                [`${energy}ExportActive`, 'value.power.produced', 'value.energy.produced'],
                [`${energy}TodaySumExport`, 'value.power.produced', 'value.energy.produced'],
                // up to version 3.2, the type-detector did not find it as the power
                [`${energy}Power`, 'value.power.consumption', 'value.power'],
                [`${gas}Total_in`, 'value.power.consumption', 'value.energy.consumed'],
                // up to version 3.1
                [`${gas}Total_out`, 'value.power.consumption', 'value.energy.produced'],
            ];
            for (const [name, role] of counters) {
                const id = `sonoff.0.plug.${name}`;
                const unit = name.startsWith(gas) ? 'm³' : name.endsWith('Power') ? 'W' : 'kWh';
                adapter.objects[id] = {
                    _id: id,
                    type: 'state',
                    common: { name: id, type: 'number', role, read: true, write: false, unit },
                    native: {},
                };
            }

            await send('stat/plug/POWER', 'ON');
            await send(
                'tele/plug/SENSOR',
                '{"ENERGY":{"Total":3.1,"Yesterday":1.2,"Today":0.5,"Power":10,"ExportActive":1,"TodaySumExport":0.1},"Gas":{"Total_in":100.5,"Total_out":1}}',
            );

            for (const [name, , role] of counters) {
                assert.strictEqual(adapter.objects[`sonoff.0.plug.${name}`].common.role, role, name);
            }
            // the unit set by the user is kept
            assert.strictEqual(adapter.objects[`sonoff.0.plug.${gas}Total_in`].common.unit, 'm³');
            assert.strictEqual(adapter.objects[`sonoff.0.plug.${energy}Total`].common.unit, 'kWh');

            await bridge.destroy();
        });
    }

    it('finds the total counter and the power of a plug of an older version', async () => {
        const { adapter, bridge, send } = setup();
        await send('stat/plug/STATUS6', '{"StatusMQT":{"MqttClient":"plug"}}');
        // plug of an older version
        for (const name of ['Power', 'Today', 'Total', 'Yesterday']) {
            const id = `sonoff.0.plug.ENERGY_${name}`;
            // Today and Yesterday have another role since version 5.0
            const role = name.endsWith('day') ? 'value.energy.consumed' : 'value.power.consumption';
            const common = { name, type: 'number', role, read: true, write: false };
            adapter.objects[id] = { _id: id, type: 'state', common, native: {} };
        }
        await send('stat/plug/POWER', 'ON');
        await send('tele/plug/SENSOR', '{"ENERGY":{"Total":3.1,"Yesterday":1.2,"Today":0.5,"Power":10}}');

        const controls = new ChannelDetector().detect({ objects: adapter.objects, id: 'sonoff.0.plug' });
        const socket = controls.find(control => control.type === 'socket');
        const getId = name => socket.states.find(state => state.name === name).id;
        assert.strictEqual(getId('CONSUMPTION'), 'sonoff.0.plug.ENERGY_Total');
        assert.strictEqual(getId('ELECTRIC_POWER'), 'sonoff.0.plug.ENERGY_Power');

        await bridge.destroy();
    });

    it('links the device with its alive state, so admin shows the connection', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        assert.deepStrictEqual(adapter.objects['sonoff.0.DVES_123456'].common.statusStates, {
            onlineId: 'sonoff.0.DVES_123456.alive',
        });
        await bridge.destroy();

        // a device created by an older version gets the link too, its name is kept
        const second = setup();
        second.adapter.objects['sonoff.0.DVES_123456'] = {
            _id: 'sonoff.0.DVES_123456',
            type: 'channel',
            common: { name: 'Kitchen light' },
            native: { clientId: 'DVES_123456' },
        };
        await second.send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        const common = second.adapter.objects['sonoff.0.DVES_123456'].common;
        assert.deepStrictEqual(common.statusStates, { onlineId: 'sonoff.0.DVES_123456.alive' });
        assert.strictEqual(common.name, 'Kitchen light');
        await second.bridge.destroy();
    });

    it('nests the on-demand STATUS10 sensor data the same way as regular SENSOR telemetry', async () => {
        const { adapter, bridge, send } = setup({ OBJ_TREE: true });

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send(
            'stat/kitchen/STATUS10',
            '{"StatusSNS":{"Time":"2026-08-26T06:53:23","ENERGY":{"Total":83.441,"Today":0,"Power":0,"Voltage":234,"Current":0}}}',
        );

        const states = adapter.states;
        assert.strictEqual(states['sonoff.0.DVES_123456.SENSOR.ENERGY.Power']?.val, 0);
        assert.strictEqual(states['sonoff.0.DVES_123456.SENSOR.ENERGY.Voltage']?.val, 234);
        assert.ok(
            !adapter.objects['sonoff.0.DVES_123456.ENERGY.Power'],
            'STATUS10 must not create a second, non-nested copy of the reading',
        );

        await bridge.destroy();
    });

    // The RF bridge sends a value and a group with the same name, a state must not have children
    const RF_GROUP = ['tele/rf/RESULT', '{"RfRaw":{"Data":"AA B1 04 55"}}'];
    const RF_KEY_GROUP = ['stat/rf/RESULT', '{"RfKey1":{"Sync":14700,"Low":460,"High":1390,"Data":"D0E014"}}'];
    const RF_VALUES = [
        ['stat/rf/RESULT', '{"RfRaw":"ON"}'],
        ['stat/rf/RESULT', '{"RfKey1":"Learned sent"}'],
    ];
    for (const OBJ_TREE of [false, true]) {
        for (const valueFirst of [false, true]) {
            it(`stores the keys of an RF bridge (OBJ_TREE: ${OBJ_TREE}, value first: ${valueFirst})`, async () => {
                const { adapter, bridge, client, send } = setup({ OBJ_TREE });
                const warnings = [];
                adapter.log.warn = text => warnings.push(text);
                const groups = [RF_GROUP, RF_KEY_GROUP];
                await send('stat/rf/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
                for (const message of valueFirst ? [...RF_VALUES, ...groups] : [...groups, ...RF_VALUES]) {
                    await send(...message);
                }

                const prefix = `sonoff.0.DVES_123456.${OBJ_TREE ? 'RESULT.' : ''}`;
                const values = Object.fromEntries(
                    Object.keys(adapter.states)
                        .filter(id => id.startsWith(`${prefix}Rf`))
                        .map(id => [id.slice(prefix.length), adapter.states[id].val]),
                );
                assert.deepStrictEqual(values, {
                    RfRaw: 'ON',
                    RfRaw_Data: 'AA B1 04 55',
                    RfKey1: 'Learned sent',
                    RfKey1_Sync: 14700,
                    RfKey1_Low: 460,
                    RfKey1_High: 1390,
                    RfKey1_Data: 'D0E014',
                });
                for (const name of Object.keys(values)) {
                    assert.strictEqual(adapter.objects[prefix + name]?.type, 'state', name);
                    assert.strictEqual(adapter.objects[prefix + name]._id, prefix + name);
                }
                assert.ok(!Object.keys(adapter.objects).some(id => /\.Rf(Key1|Raw)\./.test(id)));
                assert.deepStrictEqual(warnings, []);

                // the command still has the name of the key
                client.published.length = 0;
                await bridge.onStateChange(`${prefix}RfKey1`, { val: '1', ack: false });
                await delay(50);
                assert.deepStrictEqual(client.published, [{ topic: 'cmnd/rf/RfKey1', payload: '1' }]);

                await bridge.destroy();
            });
        }
    }

    it('keeps the existing states of an RF key below the key', async () => {
        const { adapter, bridge, send } = setup({ OBJ_TREE: true });
        const key = 'sonoff.0.DVES_123456.RESULT.RfKey1';
        for (const name of ['Sync', 'Low', 'High', 'Data']) {
            const id = `${key}.${name}`;
            const type = name === 'Data' ? 'string' : 'number';
            adapter.objects[id] = { _id: id, type: 'state', common: { name, type, role: 'state' }, native: {} };
        }
        await send('stat/rf/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send(...RF_KEY_GROUP);
        await send(...RF_VALUES[1]);

        assert.strictEqual(adapter.states[`${key}.Sync`]?.val, 14700);
        assert.strictEqual(adapter.states[`${key}.Data`]?.val, 'D0E014');
        assert.strictEqual(adapter.states[key]?.val, 'Learned sent');
        assert.ok(!Object.keys(adapter.objects).some(id => id.startsWith(`${key}_`)));
        await bridge.destroy();
    });

    it('sets alive and its inverse unreach from the last will topic', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        // the role the type-detector takes as the reachability of a device (UNREACH)
        assert.strictEqual(
            adapter.objects['sonoff.0.DVES_123456.unreach']?.common.role,
            'indicator.maintenance.unreach',
        );
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.unreach']?.val, false);

        await send('tele/kitchen/LWT', 'Offline');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.alive']?.val, false);
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.unreach']?.val, true);

        await send('tele/kitchen/LWT', 'Online');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.alive']?.val, true);
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.unreach']?.val, false);

        await bridge.destroy();
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.alive']?.val, false);
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.unreach']?.val, true);
    });

    it('maps commands to cmnd, also for nested full topics', async () => {
        const { bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/POWER', 'ON');
        assert.strictEqual(bridge.clients.DVES_123456?._map?.POWER, 'cmnd/kitchen/POWER');

        await send('stat/house/floor1/lamp/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_ABCDEF"}}');
        await send('stat/house/floor1/lamp/POWER', 'ON');
        assert.strictEqual(bridge.clients.DVES_ABCDEF?._map?.POWER, 'cmnd/house/floor1/lamp/POWER');

        await bridge.destroy();
    });

    // With "Create object tree" on, a multi-relay data point lives one level deeper
    // ("STATE.POWER1" instead of bare "POWER1"). Writing to it must still resolve to the right
    // device - the channel is always "<namespace>.<instance>.<deviceId>", regardless of nesting.
    it('writes a nested data point (Create object tree on) to the right device', async () => {
        const { adapter, bridge, client, send } = setup({ OBJ_TREE: true });

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER1":"ON","POWER2":"OFF"}');
        assert.ok(adapter.objects['sonoff.0.DVES_123456.STATE.POWER1'], 'the data point must be nested');

        client.published.length = 0;
        await bridge.onStateChange('sonoff.0.DVES_123456.STATE.POWER1', { val: false, ack: false });
        await delay(50);
        assert.deepStrictEqual(client.published, [{ topic: 'cmnd/kitchen/POWER1', payload: 'OFF' }]);

        await bridge.destroy();
    });

    // A dot in the MQTT client ID is kept in the device channel ID ("sonoff.0.home.kitchen"), so the
    // channel is not just the first segment after the namespace - neither for bare nor nested states
    it('writes to a device whose MQTT client ID contains a dot', async () => {
        const { adapter, bridge, client, send } = setup({ OBJ_TREE: true });

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"home.kitchen"}}');
        await send('stat/kitchen/POWER', 'ON');
        await send('tele/kitchen/STATE', '{"Time":"2026-08-26T12:00:00","POWER1":"ON"}');
        assert.ok(adapter.objects['sonoff.0.home.kitchen.POWER'], 'the device channel must keep the dot');
        assert.ok(adapter.objects['sonoff.0.home.kitchen.STATE.POWER1'], 'the data point must be nested');

        client.published.length = 0;
        await bridge.onStateChange('sonoff.0.home.kitchen.POWER', { val: false, ack: false });
        await delay(50);
        await bridge.onStateChange('sonoff.0.home.kitchen.STATE.POWER1', { val: false, ack: false });
        await delay(50);
        assert.deepStrictEqual(client.published, [
            { topic: 'cmnd/kitchen/POWER', payload: 'OFF' },
            { topic: 'cmnd/kitchen/POWER1', payload: 'OFF' },
        ]);

        await bridge.destroy();
    });

    // Some (German) firmware builds send "AN"/"AUS" instead of "ON"/"OFF"
    it('understands the ON/OFF texts of a German firmware', async () => {
        const { adapter, bridge, client, send } = setup();

        await send('stat/Terrasse/STATUS6', '{"StatusMQT":{"MqttClient":"Terrasse"}}');
        for (const index of [1, 2]) {
            assert.ok(
                client.published.find(p => p.topic === `cmnd/Terrasse/StateText${index}` && p.payload === ''),
                `the device must be asked for StateText${index}`,
            );
        }

        await send('tele/Terrasse/STATE', '{"Time":"2026-10-23T19:08:27","POWER1":"AUS","POWER2":"AN"}');
        assert.strictEqual(adapter.states['sonoff.0.Terrasse.POWER1']?.val, false);
        assert.strictEqual(adapter.states['sonoff.0.Terrasse.POWER2']?.val, true);

        await send('stat/Terrasse/POWER1', 'AN');
        assert.strictEqual(adapter.states['sonoff.0.Terrasse.POWER1']?.val, true);

        // own texts of the device are learned from the answers to StateText1 and StateText2
        await send('stat/Terrasse/RESULT', '{"StateText1":"Zu"}');
        await send('stat/Terrasse/RESULT', '{"StateText2":"Offen"}');
        assert.ok(!adapter.objects['sonoff.0.Terrasse.StateText1'], 'the answer must not create a data point');
        await send('stat/Terrasse/POWER1', 'ZU');
        assert.strictEqual(adapter.states['sonoff.0.Terrasse.POWER1']?.val, false);
        await send('stat/Terrasse/POWER1', 'Offen');
        assert.strictEqual(adapter.states['sonoff.0.Terrasse.POWER1']?.val, true);

        await bridge.destroy();
    });

    it('supports the device-first full topic (%topic%/%prefix%/)', async () => {
        const { adapter, bridge, client, send } = setup();

        await send('lamp/tele/STATE', '{"Time":"2026-08-11T10:00:00","POWER":"ON"}');
        assert.ok(
            client.published.find(p => p.topic === 'lamp/cmnd/Status' && p.payload === '6'),
            'the status request must use the structure of the device',
        );

        await send('lamp/stat/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_AAAAAA"}}');
        assert.ok(adapter.objects['sonoff.0.DVES_AAAAAA'], 'the device must be created');
        assert.strictEqual(
            adapter.states['sonoff.0.DVES_AAAAAA.POWER']?.val,
            true,
            'the buffered STATE must be processed like a standard topic',
        );

        await send('lamp/stat/POWER', 'ON');
        assert.strictEqual(bridge.clients.DVES_AAAAAA?._map?.POWER, 'cmnd/lamp/POWER');

        // a command must be published in the structure of the device
        client.published.length = 0;
        await bridge.onStateChange('sonoff.0.DVES_AAAAAA.POWER', { val: false, ack: false });
        await delay(50);
        assert.deepStrictEqual(client.published, [{ topic: 'lamp/cmnd/POWER', payload: 'OFF' }]);

        await bridge.destroy();
    });

    it('supports a fix prefix in front of the full topic', async () => {
        const { adapter, bridge, client, send } = setup();

        await send('gateway/tele/lamp/STATE', '{"Time":"2026-08-11T10:00:00","POWER":"ON"}');
        assert.ok(
            client.published.find(p => p.topic === 'gateway/cmnd/lamp/Status' && p.payload === '6'),
            'the status request must keep the prefix',
        );

        await send('gateway/stat/lamp/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_BBBBBB"}}');
        assert.ok(adapter.objects['sonoff.0.DVES_BBBBBB'], 'the device must be created');
        assert.strictEqual(adapter.states['sonoff.0.DVES_BBBBBB.POWER']?.val, true);

        client.published.length = 0;
        await bridge.onStateChange('sonoff.0.DVES_BBBBBB.POWER', { val: false, ack: false });
        await delay(50);
        assert.deepStrictEqual(client.published, [{ topic: 'gateway/cmnd/lamp/POWER', payload: 'OFF' }]);

        await bridge.destroy();
    });

    it('does not mix up the structures of different devices', async () => {
        const { bridge, client, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"standard_device"}}');
        await send('stat/kitchen/POWER', 'ON');
        await send('lamp/stat/STATUS6', '{"StatusMQT":{"MqttClient":"first_device"}}');
        await send('lamp/stat/POWER', 'ON');

        client.published.length = 0;
        await bridge.onStateChange('sonoff.0.standard_device.POWER', { val: true, ack: false });
        await bridge.onStateChange('sonoff.0.first_device.POWER', { val: true, ack: false });
        await delay(50);

        assert.deepStrictEqual(client.published, [
            { topic: 'cmnd/kitchen/POWER', payload: 'ON' },
            { topic: 'lamp/cmnd/POWER', payload: 'ON' },
        ]);

        await bridge.destroy();
    });

    it('supports devices without tasmota topics (OpenBeken)', async () => {
        const { adapter, bridge, client, send } = setup();

        await send('obk8D34A2/led_dimmer/get', '42');
        assert.ok(adapter.objects['sonoff.0.obk8D34A2'], 'the device must be created immediately');
        assert.strictEqual(adapter.states['sonoff.0.obk8D34A2.led_dimmer']?.val, 42);
        assert.ok(
            !client.published.find(p => p.topic.startsWith('cmnd/obk8D34A2/')),
            'no tasmota status commands may be sent to such devices',
        );

        await bridge.destroy();
    });

    it('moves the folders if the MQTT client ID of a device changes', async () => {
        for (const OBJ_TREE of [false, true]) {
            const { adapter, bridge, send } = setup({ OBJ_TREE });
            const { objects } = adapter;
            const folders = prefix =>
                Object.keys(objects)
                    .filter(id => id.startsWith(prefix) && objects[id].type === 'folder')
                    .map(id => id.slice(prefix.length))
                    .sort();
            await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
            await send('tele/kitchen/INFO1', '{"Info1":{"Module":"Sonoff POW","Version":"16.1.0"}}');
            await send('tele/kitchen/STATE', '{"POWER":"ON","Wifi":{"AP":1,"RSSI":58}}');
            const before = folders('sonoff.0.DVES_123456.');
            assert.deepStrictEqual(before, OBJ_TREE ? ['INFO', 'INFO.Info1', 'STATE', 'STATE.Wifi'] : ['INFO']);
            objects['sonoff.0.DVES_123456.INFO'].common.name = 'My name';
            await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"new_name"}}');

            assert.ok(!Object.keys(objects).some(id => id.startsWith('sonoff.0.DVES_123456')), 'nothing must be left');
            assert.deepStrictEqual(folders('sonoff.0.new_name.'), before);
            assert.strictEqual(objects['sonoff.0.new_name.INFO'].common.name, 'My name');
            await bridge.destroy();
        }
    });

    it('renames the objects if the MQTT client ID of a device changes', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/STATUS5', '{"StatusNET":{"IPAddress":"192.168.1.55"}}');
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"kitchen_new"}}');

        assert.ok(adapter.objects['sonoff.0.kitchen_new'], 'the device must exist with the new name');
        assert.ok(!adapter.objects['sonoff.0.DVES_123456'], 'the old objects must be deleted');
        assert.strictEqual(
            adapter.states['sonoff.0.kitchen_new.INFO.IPAddress']?.val,
            '192.168.1.55',
            'the states must be moved too',
        );

        await bridge.destroy();
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/489
    it('keeps the complete name of a data point in a group', async () => {
        const { adapter, bridge, send } = setup();

        await send('stat/meter/STATUS6', '{"StatusMQT":{"MqttClient":"meter"}}');
        await send(
            'tele/meter/SENSOR',
            '{"Time":"2026-08-11T10:00:00","SML":{"Total_in":1234.5,"Total_out":11.1,"Volt":230},"VEML6075":{"UvIndex":2.5}}',
        );

        assert.ok(
            adapter.states['sonoff.0.meter.SML_Total_in'],
            `SML_Total_in is missing: ${Object.keys(adapter.states).join(', ')}`,
        );
        assert.strictEqual(adapter.states['sonoff.0.meter.SML_Total_in'].val, 1234.5);
        assert.strictEqual(adapter.states['sonoff.0.meter.SML_Total_out']?.val, 11.1);
        assert.ok(!adapter.states['sonoff.0.meter.SML_in'], 'the name must not be stripped to "in"');

        // the path must still be removed if the key of the data point starts with it
        assert.strictEqual(adapter.states['sonoff.0.meter.VEML6075_UvIndex']?.val, 2.5);

        await bridge.destroy();
    });

    it('uses the topic as name if the device does not answer', async () => {
        const { adapter, bridge, send } = setup();

        await send('tele/silent/SENSOR', '{"Time":"2026-08-11T10:00:00","Analog0":298}');
        assert.ok(!adapter.objects['sonoff.0.silent'], 'nothing may be created before the timeout');

        // do not wait 30 seconds for the timer
        await bridge.fallbackToTopicPrefix('silent');
        await delay(50);

        assert.ok(adapter.objects['sonoff.0.silent'], 'the device must be created with the topic as name');
        assert.strictEqual(adapter.states['sonoff.0.silent.Analog0']?.val, 298);

        await bridge.destroy();
    });

    describe('connection to the broker is lost', () => {
        it('sets all devices to unreachable and back by their last will', async () => {
            const { adapter, bridge, client, send } = setup();
            const warnings = [];
            adapter.log.warn = text => warnings.push(text);
            await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_2"}}');
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive']?.val, true);

            // the client reports every unsuccessful attempt as "close"
            client.emit('close');
            client.emit('close');
            await bridge.queue;
            for (const id of ['DVES_1', 'DVES_2']) {
                assert.strictEqual(adapter.states[`sonoff.0.${id}.alive`]?.val, false);
                assert.strictEqual(adapter.states[`sonoff.0.${id}.unreach`]?.val, true);
            }
            assert.strictEqual(adapter.states['sonoff.0.info.connection']?.val, '');
            assert.strictEqual(warnings.length, 1, warnings.join('\n'));

            // the broker sends the stored messages after the subscription
            client.emit('connect');
            await send('tele/kitchen/LWT', 'Online', true);
            await send('tele/garage/LWT', 'Offline', true);
            await send('stat/garage/POWER', 'ON', true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive']?.val, true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.unreach']?.val, false);
            assert.strictEqual(
                adapter.states['sonoff.0.DVES_2.alive']?.val,
                false,
                'a stored message must not make an offline device alive',
            );
            assert.strictEqual(adapter.states['sonoff.0.DVES_2.POWER']?.val, true, 'but its value is used');

            await send('tele/garage/STATE', '{"POWER":"OFF"}');
            assert.strictEqual(adapter.states['sonoff.0.DVES_2.alive']?.val, true, 'the device sends again');

            await bridge.destroy();
            client.emit('close');
            assert.strictEqual(warnings.length, 1, 'the stop of the adapter is not a lost connection');
        });

        it('keeps the devices unreachable if a message arrives while the adapter stops', async () => {
            const { adapter, bridge, client, send } = setup();
            await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive']?.val, true);

            const write = adapter.setForeignStateAsync;
            let sent = false;
            adapter.setForeignStateAsync = async (id, val, ack) => {
                await write(id, val, ack);
                if (id === 'sonoff.0.DVES_1.alive' && !adapter.states[id].val && !sent) {
                    sent = true;
                    client.emit('message', 'tele/kitchen/STATE', Buffer.from('{"POWER":"ON"}'), { qos: 0 });
                }
            };
            await bridge.destroy();
            await bridge.queue;
            assert.ok(sent);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive']?.val, false);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.unreach']?.val, true);
        });

        it('discards the commands instead of sending them later', async () => {
            const { adapter, bridge, client, send } = setup();
            const infos = [];
            await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            await send('tele/kitchen/STATE', '{"POWER":"OFF"}');
            adapter.log.info = text => infos.push(text);
            client.published.length = 0;
            const write = async (id, val) => {
                await adapter.setForeignStateAsync(id, val, false);
                await bridge.onStateChange(id, { val, ack: false });
            };

            client.emit('close');
            await bridge.queue;
            await write('sonoff.0.DVES_1.POWER', true);
            await write('sonoff.0.DVES_1.Backlog', 'POWER TOGGLE');
            assert.strictEqual(bridge.sendCommand('DVES_1', 'Upgrade', '1'), false);
            assert.strictEqual(
                adapter.states['sonoff.0.DVES_1.Backlog'].ack,
                false,
                'a command which was not sent must not be confirmed',
            );
            assert.deepStrictEqual(infos, [
                'Not connected to the external MQTT broker, command is discarded: sonoff.0.DVES_1.POWER',
                'Not connected to the external MQTT broker, command is discarded: sonoff.0.DVES_1.Backlog',
            ]);
            bridge.config.ignoreNotConnectedWarnings = true;
            await write('sonoff.0.DVES_1.POWER', false);
            assert.strictEqual(infos.length, 2, 'the message can be switched off');

            client.emit('connect');
            await delay(50);
            assert.deepStrictEqual(client.published, [], 'nothing may be sent later');

            await write('sonoff.0.DVES_1.POWER', true);
            await delay(50);
            assert.deepStrictEqual(client.published, [{ topic: 'cmnd/kitchen/POWER', payload: 'ON' }]);

            await bridge.destroy();
        });

        it('removes the commands which were not confirmed by the broker (QoS 1 and 2)', async () => {
            const { bridge, client } = setup({ defaultQoS: 1 });

            client.outgoing = { 17: { cb: () => {} }, 18: { cb: () => {} } };
            client.emit('close');
            assert.deepStrictEqual(client.outgoing, {}, 'the client would send them with the next connection');

            await bridge.destroy();
        });

        it('does not send anything for messages which are processed after the loss', async () => {
            const { bridge, client } = setup();
            const receive = (topic, payload) =>
                client.emit('message', topic, Buffer.from(payload), { qos: 0, retain: false });

            receive('tele/kitchen/STATE', '{"POWER":"ON"}');
            receive('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_2"}}');
            client.emit('close');
            await bridge.queue;
            await delay(50);
            assert.deepStrictEqual(client.published, []);

            await bridge.destroy();
        });

        it('restores the state of devices without a stored last will', async () => {
            const { adapter, bridge, client, send } = setup();
            const alive = id => adapter.states[`sonoff.0.${id}.alive`]?.val;
            // OpenBeken, was online
            await send('obk/led_enableAll/get', '1');
            // Tasmota, was online and is switched off during the outage
            await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            // was already offline before the outage, the broker has lost its stored messages
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_2"}}');
            await send('tele/garage/LWT', 'Offline');
            assert.deepStrictEqual([alive('obk'), alive('DVES_1'), alive('DVES_2')], [true, true, false]);

            client.emit('close');
            await bridge.queue;
            assert.deepStrictEqual([alive('obk'), alive('DVES_1'), alive('DVES_2')], [false, false, false]);

            const timers = [];
            const { setTimeout: originalSetTimeout } = adapter;
            adapter.setTimeout = (cb, ms) => timers.push({ cb, ms });
            client.emit('connect');
            adapter.setTimeout = originalSetTimeout;
            assert.deepStrictEqual(
                timers.map(timer => timer.ms),
                [10_000],
            );
            await send('tele/kitchen/LWT', 'Offline', true);
            assert.deepStrictEqual([alive('obk'), alive('DVES_1'), alive('DVES_2')], [false, false, false]);

            timers[0].cb();
            await bridge.queue;
            assert.deepStrictEqual([alive('obk'), alive('DVES_1'), alive('DVES_2')], [true, false, false]);

            await bridge.destroy();
        });

        it('never reports an offline device as alive, whatever order the stored messages have', async () => {
            const { adapter, bridge, client, send } = setup();
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_2"}}');
            await send('tele/garage/LWT', 'Offline');
            const written = [];
            const { setForeignStateAsync } = adapter;
            adapter.setForeignStateAsync = (id, val, ack) => {
                if (id === 'sonoff.0.DVES_2.alive') {
                    written.push(val && typeof val === 'object' ? val.val : val);
                }
                return setForeignStateAsync(id, val, ack);
            };

            client.emit('close');
            await bridge.queue;
            client.emit('connect');
            await send('tele/garage/SENSOR', '{"ENERGY":{"Power":5}}', true);
            await send('tele/garage/LWT', 'Offline', true);
            await bridge.restoreAlive();
            assert.ok(!written.includes(true), JSON.stringify(written));
            assert.strictEqual(adapter.states['sonoff.0.DVES_2.ENERGY_Power']?.val, 5, 'the value is stored');

            await bridge.destroy();
        });

        it('does not take a stored value as a sign of life of a device which was switched off meanwhile', async () => {
            const { adapter, bridge, client, send } = setup();
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_2"}}');
            assert.strictEqual(adapter.states['sonoff.0.DVES_2.alive']?.val, true);

            client.emit('close');
            await bridge.queue;
            client.emit('connect');
            // the stored value comes before the stored last will
            await send('tele/garage/SENSOR', '{"ENERGY":{"Power":5}}', true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_2.ENERGY_Power']?.val, 5, 'the value is stored');
            assert.strictEqual(adapter.states['sonoff.0.DVES_2.alive']?.val, false);
            await send('tele/garage/LWT', 'Offline', true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_2.alive']?.val, false);

            await bridge.destroy();
        });

        it('logs a repeated error only once till the connection is established', async () => {
            const { adapter, bridge, client } = setup();
            const errors = [];
            adapter.log.error = text => errors.push(text);

            client.emit('close');
            client.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:1883'));
            client.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:1883'));
            client.emit('error', Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' }));
            assert.strictEqual(errors.length, 2, errors.join('\n'));
            assert.ok(errors[1].startsWith('External MQTT broker error: ECONNREFUSED'), errors[1]);

            client.emit('connect');
            client.emit('close');
            client.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:1883'));
            assert.strictEqual(errors.length, 3, 'a new outage must be reported again');

            await bridge.destroy();
        });

        it('asks an unknown device for its name again', async () => {
            const { adapter, bridge, client, send } = setup();
            const questions = () => client.published.filter(p => p.topic === 'cmnd/kitchen/Status').length;

            await send('tele/kitchen/STATE', '{"POWER":"ON"}');
            assert.strictEqual(questions(), 1);
            client.emit('close');
            await bridge.queue;
            assert.deepStrictEqual(bridge.pendingTimers, {}, 'the device may not be created without its answer');

            client.emit('connect');
            await send('tele/kitchen/STATE', '{"POWER":"ON"}');
            assert.strictEqual(questions(), 2);
            await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.POWER']?.val, true);

            await bridge.destroy();
        });
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/653
    describe('device is switched off when the adapter starts', () => {
        /** The objects of the previous start, the user has changed the names */
        const createKnownDevice = (adapter, id) => {
            const add = (suffix, type, common) =>
                (adapter.objects[`sonoff.0.${id}${suffix}`] = {
                    _id: `sonoff.0.${id}${suffix}`,
                    type,
                    common: { name: `My ${suffix || 'device'}`, ...common },
                    native: {},
                });
            add('', 'channel');
            add('.alive', 'state', { type: 'boolean', role: 'indicator.reachable' });
            add('.unreach', 'state', { type: 'boolean', role: 'indicator.maintenance.unreach' });
            add('.Backlog', 'state', { type: 'string', role: 'text' });
            add('.POWER', 'state', { type: 'boolean', role: 'switch' });
            // written by main.ts on start
            adapter.states[`sonoff.0.${id}.alive`] = { val: false, ack: true, ts: 1 };
            adapter.states[`sonoff.0.${id}.unreach`] = { val: true, ack: true, ts: 1 };
        };
        const getChannels = adapter =>
            Object.values(adapter.objects)
                .filter(obj => obj.type === 'channel')
                .map(obj => obj._id);

        it('does not create it a second time and names it by its MQTT client ID when it comes online', async () => {
            const { adapter, bridge, client, send } = setup();
            createKnownDevice(adapter, 'DVES_1');

            await send('stat/garage/POWER', 'OFF', true);
            await send('tele/garage/LWT', 'Offline', true);
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive'].val, false);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.unreach'].val, true);

            client.published.length = 0;
            await send('tele/garage/LWT', 'Online');
            assert.deepStrictEqual(client.published, [{ topic: 'cmnd/garage/Status', payload: '6' }]);
            await send('tele/garage/INFO2', '{"Info2":{"Hostname":"tasmota-1"}}');
            await send('tele/garage/STATE', '{"POWER":"ON","Hostname":"tasmota-1"}');
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');

            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.POWER']?.val, true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive'].val, true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.unreach'].val, false);
            assert.strictEqual(adapter.objects['sonoff.0.DVES_1.alive'].common.name, 'My .alive');

            await bridge.destroy();
        });

        it('asks again if the device comes online before the timeout', async () => {
            const { bridge, client, send } = setup();

            await send('tele/garage/LWT', 'Offline', true);
            const timer = bridge.pendingTimers.garage;
            assert.ok(timer);
            client.published.length = 0;
            await send('tele/garage/LWT', 'Online');
            assert.deepStrictEqual(client.published, [{ topic: 'cmnd/garage/Status', payload: '6' }]);
            assert.notStrictEqual(bridge.pendingTimers.garage, timer, 'the time to answer must start again');

            await bridge.destroy();
        });

        it('asks again with every kind of message, but not because of a command of another client', async () => {
            const { bridge, client, send } = setup({ externalBrokerTopics: '#' });

            await send('tele/garage/LWT', 'Offline', true);
            client.published.length = 0;
            await send('cmnd/garage/POWER', 'ON');
            assert.deepStrictEqual(client.published, []);
            await send('tele/garage/STATE', '{"POWER":"ON"}');
            assert.deepStrictEqual(client.published, [{ topic: 'cmnd/garage/Status', payload: '6' }]);

            await bridge.destroy();
        });

        it('asks a second time after 5 seconds and uses the topic after 30 seconds', async () => {
            const { adapter, bridge, client, send } = setup();
            const timers = [];
            adapter.setTimeout = (cb, ms) => timers.push({ cb, ms });
            adapter.clearTimeout = () => {};
            const questions = () => client.published.filter(p => p.topic === 'cmnd/garage/Status').length;

            await send('tele/garage/STATE', '{"POWER":"ON"}');
            assert.strictEqual(questions(), 1);
            timers[0].cb();
            assert.strictEqual(questions(), 2, 'the device may not have subscribed to its commands before');
            timers[1].cb();
            await bridge.queue;
            assert.deepStrictEqual(
                timers.map(timer => timer.ms),
                [5_000, 25_000],
            );
            assert.ok(adapter.objects['sonoff.0.garage']);

            await bridge.destroy();
        });

        it('does not create a sleeping device a second time, whose stored last will is "Online"', async () => {
            const { adapter, bridge, client, send } = setup();
            createKnownDevice(adapter, 'DVES_1');

            // Tasmota disconnects properly before the deep sleep, so the broker does not send the last will
            await send('tele/garage/LWT', 'Online', true);
            await send('tele/garage/SENSOR', '{"AM2301":{"Temperature":21.5}}', true);
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);

            client.published.length = 0;
            await send('tele/garage/SENSOR', '{"AM2301":{"Temperature":22.5}}');
            assert.deepStrictEqual(client.published, [{ topic: 'cmnd/garage/Status', payload: '6' }]);
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.AM2301_Temperature']?.val, 22.5);

            await bridge.destroy();
        });

        it('takes a message as sent by the device, if the broker sets the retain flag for all messages', async () => {
            const { adapter, bridge, client, send } = setup();
            createKnownDevice(adapter, 'DVES_1');

            await send('tele/garage/LWT', 'Offline', true);
            await bridge.fallbackToTopicPrefix('garage');
            // the stored messages arrive only directly after the subscription
            bridge.connectedAt -= 10_000;
            client.published.length = 0;
            await send('tele/garage/STATE', '{"POWER":"ON"}', true);
            assert.deepStrictEqual(client.published, [{ topic: 'cmnd/garage/Status', payload: '6' }]);
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}', true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive'].val, true);

            await bridge.destroy();
        });

        it('does not take the last will "Offline" as sent by the device', async () => {
            const { adapter, bridge, send } = setup();
            createKnownDevice(adapter, 'DVES_1');

            // the device has lost its power shortly before, so the broker notices it only after the start
            await send('tele/garage/LWT', 'Online', true);
            await send('tele/garage/LWT', 'Offline');
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);

            await bridge.destroy();
        });

        it('does not create a removed device if its stored messages are deleted at the broker', async () => {
            const { adapter, bridge, client, send } = setup();

            await send('tele/old/LWT', 'Offline', true);
            await send('stat/old/POWER', 'ON', true);
            client.published.length = 0;
            // the broker passes on the deletion without the retain flag
            await send('tele/old/LWT', '');
            await send('stat/old/POWER', '');
            assert.deepStrictEqual(client.published, []);
            await bridge.fallbackToTopicPrefix('old');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), []);

            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            await send('tele/garage/LWT', 'Offline');
            await send('tele/garage/LWT', '');
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive'].val, false, 'a known device stays offline');

            await bridge.destroy();
        });

        it('ignores the commands of other clients to a group topic', async () => {
            const { adapter, bridge, client, send } = setup({ externalBrokerTopics: '#' });

            await send('cmnd/tasmotas/POWER', 'ON');
            assert.deepStrictEqual(client.published, [], 'the whole group would answer');
            assert.deepStrictEqual(bridge.pendingMessages, {});
            await bridge.fallbackToTopicPrefix('tasmotas');
            assert.deepStrictEqual(getChannels(adapter), []);

            await bridge.destroy();
        });

        it('still creates a battery device which sends its values, but does not answer', async () => {
            const { adapter, bridge, send } = setup();

            await send('tele/sensor/LWT', 'Online');
            await send('tele/sensor/SENSOR', '{"AM2301":{"Temperature":21.5}}');
            await send('tele/sensor/LWT', 'Offline');
            await bridge.fallbackToTopicPrefix('sensor');
            await delay(50);
            assert.strictEqual(adapter.states['sonoff.0.sensor.AM2301_Temperature']?.val, 21.5);
            assert.strictEqual(adapter.states['sonoff.0.sensor.alive']?.val, false);
            assert.strictEqual(adapter.states['sonoff.0.sensor.unreach']?.val, true, 'the device sleeps again');

            await bridge.destroy();
        });

        it('uses the existing objects of a device which is named by its topic', async () => {
            const { adapter, bridge, send } = setup();
            createKnownDevice(adapter, 'garage');

            await send('tele/garage/LWT', 'Offline', true);
            await send('stat/garage/POWER', 'ON', true);
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.garage']);
            assert.strictEqual(adapter.states['sonoff.0.garage.POWER']?.val, true);
            assert.strictEqual(adapter.states['sonoff.0.garage.alive'].val, false);
            assert.strictEqual(adapter.states['sonoff.0.garage.unreach'].val, true);

            await bridge.destroy();
        });

        it('uses the existing objects of a device which is named by its hostname', async () => {
            const { adapter, bridge, send } = setup();
            createKnownDevice(adapter, 'tasmota-1');

            await send('tele/garage/LWT', 'Offline', true);
            await send('tele/garage/STATE', '{"POWER":"ON","Hostname":"tasmota-1"}', true);
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.tasmota-1']);
            assert.strictEqual(adapter.states['sonoff.0.tasmota-1.POWER']?.val, true);
            assert.strictEqual(adapter.states['sonoff.0.tasmota-1.alive'].val, false);

            await bridge.destroy();
        });

        it('does not ask a device for its name after a restart, if the name is known', async () => {
            const { bridge, client, send } = setup();

            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            client.published.length = 0;
            await send('tele/garage/INFO1', '{"Info1":{"Module":"Sonoff Basic","Version":"15.0.1"}}');
            assert.deepStrictEqual(
                client.published.map(p => p.payload),
                ['5', '2'],
            );

            await bridge.destroy();
        });

        it('takes over a command as confirmed when the device is renamed, so it is not sent later', async () => {
            const { adapter, bridge, client, send } = setup();
            await send('tele/garage/STATE', '{"POWER":"ON"}');
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            await send('tele/garage/LWT', 'Offline');

            client.emit('close');
            await bridge.queue;
            await adapter.setForeignStateAsync('sonoff.0.garage.POWER', false, false);
            client.emit('connect');
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.POWER'].val, false);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.POWER'].ack, true);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.alive'].val, true, 'the device has answered');
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.unreach'].val, false);

            await bridge.destroy();
        });

        it('keeps the name which the user has given to a device with a preliminary name', async () => {
            const { adapter, bridge, send } = setup();
            await send('tele/garage/STATE', '{"POWER":"ON"}');
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            Object.assign(adapter.objects['sonoff.0.garage'].common, { name: 'Garage lamp', color: '#ff0000' });
            adapter.objects['sonoff.0.garage.POWER'].common.name = 'My light';

            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);
            const { common } = adapter.objects['sonoff.0.DVES_1'];
            assert.strictEqual(common.name, 'Garage lamp');
            assert.strictEqual(common.color, '#ff0000');
            assert.strictEqual(common.statusStates.onlineId, 'sonoff.0.DVES_1.alive');
            assert.strictEqual(adapter.objects['sonoff.0.DVES_1.POWER'].common.name, 'My light');

            // only the icon is changed: the name follows the device
            await send('tele/lamp/STATE', '{"POWER":"ON"}');
            await bridge.fallbackToTopicPrefix('lamp');
            await delay(50);
            adapter.objects['sonoff.0.lamp'].common.icon = 'lamp.svg';
            await send('stat/lamp/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_2"}}');
            await delay(50);
            assert.strictEqual(adapter.objects['sonoff.0.lamp'], undefined);
            assert.strictEqual(adapter.objects['sonoff.0.DVES_2'].common.name, 'DVES_2');
            assert.strictEqual(adapter.objects['sonoff.0.DVES_2'].common.icon, 'lamp.svg');

            await bridge.destroy();
        });

        it('moves a device with a preliminary name into its existing objects without changing them', async () => {
            const { adapter, bridge, client, send } = setup();
            createKnownDevice(adapter, 'DVES_1');

            // created by the older version with the topic as name
            await send('tele/garage/STATE', '{"POWER":"ON"}');
            await bridge.fallbackToTopicPrefix('garage');
            await delay(50);
            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1', 'sonoff.0.garage']);

            // the device is restarted, so it is asked for its MQTT client ID again
            client.published.length = 0;
            await send('tele/garage/INFO1', '{"Info1":{"Module":"Sonoff Basic","Version":"15.0.1"}}');
            assert.ok(client.published.find(p => p.topic === 'cmnd/garage/Status' && p.payload === '6'));
            await send('stat/garage/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_1"}}');

            assert.deepStrictEqual(getChannels(adapter), ['sonoff.0.DVES_1']);
            assert.strictEqual(adapter.states['sonoff.0.DVES_1.POWER']?.val, true, 'the value must be taken over');
            for (const suffix of ['', '.alive', '.unreach', '.Backlog', '.POWER']) {
                assert.strictEqual(
                    adapter.objects[`sonoff.0.DVES_1${suffix}`].common.name,
                    `My ${suffix || 'device'}`,
                    'the name of the user must be kept',
                );
            }

            await bridge.destroy();
        });
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/586
    it('escapes control characters of a corrupted payload in the log', async () => {
        const { adapter, bridge, send } = setup();
        const warnings = [];
        adapter.log.warn = text => warnings.push(text);

        await send('stat/meter/STATUS6', '{"StatusMQT":{"MqttClient":"meter"}}');
        await send('tele/meter/SENSOR', '{"Time":"2026-06-23T10:36:54","ENERGY":{"To\u0000\u0002\u0019tele/x"}}');

        assert.strictEqual(warnings.length, 1, warnings.join('\n'));
        assert.match(warnings[0], /^Client \[meter\] cannot parse data "SENSOR": _/);
        assert.ok(warnings[0].includes('"To\\x00\\x02\\x19tele/x"'), warnings[0]);
        // eslint-disable-next-line no-control-regex
        assert.ok(!/[\u0000-\u001f\u007f]/.test(warnings[0]), 'no control character may be written to the log');

        await bridge.destroy();
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/515
    const REMOTE_PRESS =
        '{"Button1":{"Action":"hold"},"Signal":-61,"DeviceId":"5AC87680","DeviceType":"R5","Sequence":19,"Timestamp":1770919852}';

    it('stores the presses of a remote control (tele/SWITCH)', async () => {
        const { adapter, bridge, send } = setup();
        const written = [];
        const setForeignStateAsync = adapter.setForeignStateAsync;
        adapter.setForeignStateAsync = (id, val, ack) => {
            written.push(id);
            return setForeignStateAsync(id, val, ack);
        };

        await send('stat/remote/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_B58068"}}');
        await send('tele/remote/SWITCH', REMOTE_PRESS);

        const states = adapter.states;
        const objects = adapter.objects;
        const device = 'sonoff.0.DVES_B58068';
        assert.strictEqual(states[`${device}.Button1_Action`]?.val, 'hold');
        assert.strictEqual(states[`${device}.DeviceId`]?.val, '5AC87680');
        assert.strictEqual(states[`${device}.DeviceType`]?.val, 'R5');
        assert.strictEqual(states[`${device}.Signal`]?.val, -61);
        assert.strictEqual(objects[`${device}.Signal`].common.role, 'value.rssi');
        assert.strictEqual(objects[`${device}.Signal`].common.unit, 'dBm');
        assert.strictEqual(objects[`${device}.Signal`].common.write, false);
        assert.strictEqual(states[`${device}.Sequence`]?.val, 19);
        assert.ok(
            written.indexOf(`${device}.DeviceId`) < written.indexOf(`${device}.Button1_Action`),
            'the remote must be known when a script is triggered by the button',
        );

        // the same action again must trigger again
        written.length = 0;
        await send('tele/remote/SWITCH', REMOTE_PRESS.replace('"Sequence":19', '"Sequence":20'));
        assert.ok(written.includes(`${device}.Button1_Action`), 'a repeated press must be written again');

        await bridge.destroy();
    });

    it('stores the presses of a remote control in the object tree and without auto creation', async () => {
        let { adapter, bridge, send } = setup({ OBJ_TREE: true });
        await send('stat/remote/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_B58068"}}');
        await send('tele/remote/SWITCH', REMOTE_PRESS.replace('Button1', 'Button3'));
        assert.strictEqual(adapter.states['sonoff.0.DVES_B58068.SWITCH.Button3_Action']?.val, 'hold');
        assert.strictEqual(adapter.states['sonoff.0.DVES_B58068.SWITCH.DeviceId']?.val, '5AC87680');
        await bridge.destroy();

        ({ adapter, bridge, send } = setup({ TELE_SWITCH: false }));
        await send('stat/remote/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_B58068"}}');
        await send('tele/remote/SWITCH', REMOTE_PRESS);
        assert.strictEqual(adapter.states['sonoff.0.DVES_B58068.Button1_Action']?.val, 'hold', 'known data point');
        assert.ok(!adapter.objects['sonoff.0.DVES_B58068.DeviceId'], 'no auto creation if disabled');
        await bridge.destroy();
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/281
    it('stores the plain values of additional topics', async () => {
        const { adapter, bridge, send } = setup({ customTopics: 'PIR*, motion' });
        const device = 'sonoff.0.DVES_123456';

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/PIR1', 'ON');
        assert.strictEqual(adapter.states[`${device}.PIR1`]?.val, true);
        assert.deepStrictEqual(adapter.objects[`${device}.PIR1`].common, {
            name: 'DVES_123456 PIR1',
            type: 'boolean',
            role: 'indicator',
            read: true,
            write: false,
        });
        await send('stat/kitchen/PIR1', 'OFF');
        assert.strictEqual(adapter.states[`${device}.PIR1`]?.val, false);
        await send('stat/kitchen/PIR1', 'TOGGLE');
        assert.strictEqual(adapter.states[`${device}.PIR1`]?.val, false, 'a text does not fit a boolean');

        await send('tele/kitchen/Motion', '1');
        assert.strictEqual(adapter.states[`${device}.Motion`]?.val, 1);
        assert.strictEqual(adapter.objects[`${device}.Motion`].common.type, 'number');

        await send('tele/kitchen/Other', 'ON');
        assert.ok(!adapter.objects[`${device}.Other`], 'only the configured topics');

        await bridge.destroy();
    });

    it('keeps the type of an existing state of an additional topic', async () => {
        const { adapter, bridge, send } = setup({ customTopics: 'PIR1' });
        adapter.objects['sonoff.0.DVES_123456.PIR1'] = {
            _id: 'sonoff.0.DVES_123456.PIR1',
            type: 'state',
            common: { name: 'PIR1', type: 'string', role: 'text', read: true, write: false },
            native: {},
        };

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('stat/kitchen/PIR1', 'ON');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.PIR1']?.val, 'ON');
        assert.strictEqual(adapter.objects['sonoff.0.DVES_123456.PIR1'].common.type, 'string');

        await bridge.destroy();
    });

    it('stores the JSON of additional topics under the name of the topic', async () => {
        let { adapter, bridge, send } = setup({ customTopics: 'Motion' });
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('tele/kitchen/Motion', '{"State":"detected","Count":3}');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.Motion_State']?.val, 'detected');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.Motion_Count']?.val, 3);
        await bridge.destroy();

        ({ adapter, bridge, send } = setup({ customTopics: 'Motion', OBJ_TREE: true }));
        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('tele/kitchen/Motion', '{"State":"detected","Count":3}');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.Motion.State']?.val, 'detected');
        await bridge.destroy();
    });

    it('does not change the processing of the Tasmota telegrams with the wildcard "*"', async () => {
        const { adapter, bridge, send } = setup({ customTopics: '*', TELE_SENSOR: false });

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        await send('tele/kitchen/SENSOR', '{"Time":"2026-11-10T10:00:00","MyCounter":5}');
        assert.ok(!adapter.objects['sonoff.0.DVES_123456.MyCounter'], 'TELE_SENSOR is off');
        await send('stat/kitchen/Brightness', '42');
        assert.strictEqual(adapter.states['sonoff.0.DVES_123456.Brightness']?.val, 42);

        await bridge.destroy();
    });

    // several remote controls, each on its own topic (EweTopicMode 3 %prefix%/%topic%/Remote_%alias%)
    it('stores every remote control of an additional topic separately', async () => {
        const { adapter, bridge, send } = setup({ customTopics: 'Remote_*' });

        await send('stat/remote/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_B58068"}}');
        await send('tele/remote/Remote_kitchen', REMOTE_PRESS);
        await send('tele/remote/Remote_hall', REMOTE_PRESS.replace('"single"', '"double"').replace('hold', 'single'));

        const states = adapter.states;
        assert.strictEqual(states['sonoff.0.DVES_B58068.Remote_kitchen_Button1_Action']?.val, 'hold');
        assert.strictEqual(states['sonoff.0.DVES_B58068.Remote_kitchen_DeviceId']?.val, '5AC87680');
        assert.strictEqual(states['sonoff.0.DVES_B58068.Remote_hall_Button1_Action']?.val, 'single');
        assert.strictEqual(adapter.objects['sonoff.0.DVES_B58068.Remote_hall_Signal'].common.write, false);

        await bridge.destroy();
    });

    // https://github.com/ioBroker/ioBroker.sonoff/issues/277
    it('sends the text of "Backlog" as Tasmota commands', async () => {
        const { adapter, bridge, client, send } = setup();

        await send('stat/kitchen/STATUS6', '{"StatusMQT":{"MqttClient":"DVES_123456"}}');
        const obj = adapter.objects['sonoff.0.DVES_123456.Backlog'];
        assert.ok(obj, 'every device must have the Backlog state');
        assert.strictEqual(obj.common.type, 'string');
        assert.strictEqual(obj.common.write, true);

        client.published.length = 0;
        await bridge.onStateChange('sonoff.0.DVES_123456.Backlog', {
            val: ' POWER1 TOGGLE; Delay 10; POWER1 TOGGLE ',
            ack: false,
        });
        await delay(50);
        assert.deepStrictEqual(client.published, [
            { topic: 'cmnd/kitchen/Backlog', payload: 'POWER1 TOGGLE; Delay 10; POWER1 TOGGLE' },
        ]);
        assert.deepStrictEqual(
            {
                val: adapter.states['sonoff.0.DVES_123456.Backlog']?.val,
                ack: adapter.states['sonoff.0.DVES_123456.Backlog']?.ack,
            },
            { val: 'POWER1 TOGGLE; Delay 10; POWER1 TOGGLE', ack: true },
        );

        client.published.length = 0;
        await bridge.onStateChange('sonoff.0.DVES_123456.Backlog', { val: '', ack: false });
        await delay(50);
        assert.deepStrictEqual(client.published, [], 'nothing to send');

        await bridge.destroy();
    });

    it('compiles the additional topics with wildcards', () => {
        const { compileTopicPatterns, detectValueType } = require('../build/lib/mqttBase');
        assert.strictEqual(compileTopicPatterns(''), null);
        assert.strictEqual(compileTopicPatterns(' , '), null);
        const re = compileTopicPatterns('PIR*, Motion;a.b');
        assert.ok(re.test('PIR1') && re.test('pir2') && re.test('Motion') && re.test('a.b'));
        assert.ok(!re.test('XPIR1') && !re.test('Motions') && !re.test('axb'));

        assert.strictEqual(detectValueType('-12.5'), 'number');
        assert.strictEqual(detectValueType('0'), 'number');
        assert.strictEqual(detectValueType('OFF'), 'boolean');
        assert.strictEqual(detectValueType('AUS'), 'boolean');
        assert.strictEqual(detectValueType('detected'), 'string');
    });

    it('normalizes decimal and hex colors to hex (#649)', () => {
        const { normalizeColor } = require('../build/lib/mqttBase');
        assert.strictEqual(normalizeColor('255,0,0'), 'ff0000');
        assert.strictEqual(normalizeColor('#255,0,0'), 'ff0000');
        assert.strictEqual(normalizeColor('0,3,0'), '000300');
        assert.strictEqual(normalizeColor('255,0,0,10,20'), 'ff00000a14');
        // hex values keep their case, Tasmota reports "FF0000"
        assert.strictEqual(normalizeColor('#FF0000'), 'FF0000');
        assert.strictEqual(normalizeColor('FF00000000'), 'FF00000000');
        assert.strictEqual(normalizeColor('ff000000'), 'ff000000');
        assert.strictEqual(normalizeColor('300,0,0'), 'ff0000');
        assert.strictEqual(normalizeColor('invalid'), 'invalid');
        assert.strictEqual(normalizeColor('#invalid'), 'invalid');
    });
});
