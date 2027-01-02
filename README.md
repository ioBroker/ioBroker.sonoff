![Logo](admin/sonoff.png)
# ioBroker Sonoff

![Number of Installations](https://iobroker.live/badges/sonoff-installed.svg)
![Number of Installations](https://iobroker.live/badges/sonoff-stable.svg)
[![NPM version](https://img.shields.io/npm/v/iobroker.sonoff.svg)](https://www.npmjs.com/package/iobroker.sonoff)

![Test and Release](https://github.com/ioBroker/ioBroker.sonoff/workflows/Test%20and%20Release/badge.svg)
[![Translation status](https://weblate.iobroker.net/widgets/adapters/-/sonoff/svg-badge.svg)](https://weblate.iobroker.net/engage/adapters/?utm_source=widget)
[![Downloads](https://img.shields.io/npm/dm/iobroker.sonoff.svg)](https://www.npmjs.com/package/iobroker.sonoff)

This adapter connects devices with [Tasmota](https://tasmota.github.io/docs/) or [OpenBeken](https://github.com/openshwprojects/OpenBK7231T_App) firmware to ioBroker via MQTT. It works for [Sonoff](https://sonoff.tech) devices and for devices of other brands. Tasmota or OpenBeken firmware is required, the original eWeLink firmware does not work. Devices with custom firmware can send single known values, see [Topics](#topics).

The adapter has a built-in MQTT server, so no other MQTT broker is needed. If you already have one, you can use the [bridge mode](#bridge-mode).

**This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers.** For more details and for information how to disable the error reporting see [Sentry-Plugin Documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry)! Sentry reporting is used starting with js-controller 3.0.

## Getting started
### 1. Set up the instance
1. Create an instance of the adapter in admin and open its settings.
2. Check the **Port** (default `1883`). Choose another one if the port is already used on this host, e.g. by the adapter `ioBroker.mqtt`.
3. Enter a **User** and a **Password**. The devices must use the same ones.
4. Save the settings and start the instance.

### 2. Connect the devices
**Automatically:** open the tab **Device manager** in the settings of the running instance and click **Search for devices**. Select the found Tasmota devices and confirm. The adapter enables MQTT on them and writes the server, port, user and password. The topics of the devices stay unchanged. See [Device manager](#device-manager) for details.

**OpenBeken by hand:** open **Config → Configure MQTT** on the web page of the device and enter **Host**, **Port**, **User** and **Password** of the instance. **Client Topic** must be unique, it is the name of the device in ioBroker. To get the relays and the power metering too, switch on the flag **[MQTT] Enable Tasmota TELE etc publishes (for ioBroker etc)** in **Config → Configure General/Flags**.

**Tasmota by hand:** open the web page of the device.

1. Check that **MQTT enable** is on in **Configuration → Other** (older versions: **Configure Other**).
2. Fill in **Configuration → MQTT** (older versions: **Configure MQTT**):

| Field | Value |
|---|---|
| Host | IP address of the ioBroker host, e.g. `192.168.1.10` |
| Port | Port of the instance, e.g. `1883` |
| Client | Keep the default. It must be unique for every device and not identical to the topic |
| User | User of the instance |
| Password | Password of the instance |
| Topic | Unique name of the device, preferably one word, e.g. `kitchen_lamp` |
| Full Topic | `%prefix%/%topic%/` (default) |

The same as one command for the console of the device (**Tools → Console**, older versions: **Consoles → Console** or **Console**):

```
Backlog SetOption3 1; MqttHost 192.168.1.10; MqttPort 1883; MqttUser myuser; MqttPassword mypassword; Topic kitchen_lamp; FullTopic %prefix%/%topic%/
```

`;` separates the commands, so the values must not contain it. More about the fields: [MQTT in the Tasmota documentation](https://tasmota.github.io/docs/MQTT/).

**Full Topic:** the built-in server supports only `%prefix%/%topic%/` completely. With other structures values are missing and commands can go to the wrong topic. If you need another structure, use the [bridge mode](#full-topic-structures).

### 3. Check the connection
The device appears in the objects under its MQTT client name, e.g. `sonoff.0.DVES_123456`, and `alive` is `true`. Write the state `POWER` (`POWER1`, `POWER2`, ... on devices with several relays) to switch it. The other states are created as soon as the device sends their values. Tasmota sends them every 5 minutes by default (`TelePeriod`).

## Settings
The settings for an external broker are described in [Bridge mode](#bridge-mode).

| Setting | Default | Meaning |
|---|---|---|
| IP | all IPv4 addresses | Address of the ioBroker host on which the built-in server listens |
| Port | `1883` | Port of the built-in server. Enter the same port in the devices |
| Client timeout | `300` | The built-in server closes a connection after this number of seconds without any data. Do not set it below 150, as a device without new values sends a sign of life only about every 30 seconds (Tasmota) or 100 seconds (OpenBeken) |
| Secure (MQTTS) | off | Encrypted connections, see [Encrypted connections (MQTTS)](#encrypted-connections-mqtts) |
| Credentials | Enter manually | Enter user and password here or select a [credential from the central storage](#configuration) |
| User, Password | empty | Login which the devices must use. Leave both empty to connect the devices without login |
| For tele/SENSOR, For tele/STATE, For tele/SWITCH | on | Create states for unknown values of these telegrams, see [Topics](#topics) |
| For tele/MARGINS, For stat/RESULT | off | The same for these telegrams. `stat/RESULT` contains the answers to commands, its new states are writable |
| Create object tree | off | See the warning in [Create object tree](#create-object-tree) before you change it |
| Additional topics | empty | Names of own topics which are stored too, see [Additional topics](#additional-topics) |
| Ignore warnings about old connections | off | Hides all warnings which start with `Old client ...`, see [Old client ... sends pingreq](#old-client--sends-pingreq) |
| Ignore 'not connected' messages | off | Hides the message `Client "..." not connected`, which is logged if a command is written for a device that is not connected |
| Check for firmware updates | on | Reads the latest Tasmota release once a day, see [Device manager](#device-manager) |
| Default QoS | `0` | Keep `0` with the built-in server. `1` and `2` are only for an external broker |
| Storage time of client sessions, Retransmit interval, Retransmit count | `1440`, `2000`, `10` | Have no effect on commands at the moment, keep the default values |

## Topics
The adapter knows about 380 values, e.g. `POWER1`, `Dimmer`, `Temperature` or `Voltage` ([list in the source code](https://github.com/ioBroker/ioBroker.sonoff/blob/master/src/lib/datapoints.ts)). Their states are always created with type, unit and role. The options in the last column decide whether states are created for all other values of a telegram. In bridge mode the topics must also be covered by **Topics to subscribe**.

| Topic | Content | Unknown values are created with |
|---|---|---|
| `tele/<topic>/STATE` | Relays, dimmer, color, Wi-Fi | **For tele/STATE** (on by default) |
| `tele/<topic>/SENSOR` | Sensors, power metering, counters | **For tele/SENSOR** (on by default) |
| `tele/<topic>/SWITCH` | Remote controls, see [Auto-creation of objects](#auto-creation-of-objects) | **For tele/SWITCH** (on by default) |
| `tele/<topic>/MARGINS` | Limits of the power monitoring | **For tele/MARGINS** (off by default) |
| `stat/<topic>/RESULT`, `tele/<topic>/RESULT` | Answers to commands, received IR and RF codes | **For stat/RESULT** (off by default) |
| `tele/<topic>/INFO1` to `INFO3`, `stat/<topic>/STATUS2`, `stat/<topic>/STATUS5` | Firmware and network, stored under `INFO` | not possible |
| `stat/<topic>/STATUS10`, `tele/<topic>/ENERGY`, `tele/<topic>/WAKEUP` | Sensors on request, power metering of old firmware, wake-up light | not possible |
| `tele/<topic>/LWT` | `Online` or `Offline`, see [Availability](#availability) | |
| Any other topic, e.g. `stat/<topic>/POWER1`, `<device>/led_dimmer/get` (OpenBeken) or `<device>/BME280/Temperature` (custom firmware) | One plain value. The last part of the topic must be a known name (before `/get` for `led_...`) and is the name of the state | **Additional topics** |

**Note**: The list of known values can be easily extended. Please send `Pull Requests` or *debug data* for unknown values to the developer (via issue).

## Problems and solutions
### The port is already in use
The log of ioBroker shows `Can not start Server Error: listen EADDRINUSE: address already in use ...`.

Another program uses the port, often `ioBroker.mqtt` as server with the same default port. With js-controller 8 the message can also name the instance. Choose another port in the settings and in the devices, e.g. `1884`. If the devices should stay connected to the other broker, use the [bridge mode](#bridge-mode).

### The device does not connect (rc -2, rc -4, rc 4, rc 5)
The console of the device shows `Connect failed to ..., rc ...`.

* `rc -2`: no network connection to the server. Check the address and the port in the device, the firewall and whether the instance is running. If ioBroker runs in Docker, check that the port is reachable from the network.
* `rc -4`: the server did not answer in time. Up to version 5.5.3 of the adapter this can also be a wrong user or password, see the next point.
* `rc 4` or `rc 5`: the server refused the user or the password, see the next point.
* All codes: [Return codes in the Tasmota documentation](https://tasmota.github.io/docs/MQTT/#return-codes-rc).

### Invalid password or username
The log of ioBroker shows `Client [DVES_123456] has invalid password or username`.

The user or the password in the device is not the same as in the settings of the instance. As long as the login fails, the warning is repeated only once per hour, the attempts in between are logged as debug.

### alive stays false
* Built-in server: the device is not connected to this instance. Check the points above and whether MQTT is enabled in the device.
* If you change the client name of a device, the built-in server creates a new device. The old one stays `false` and can be deleted.
* Bridge mode: the connection to the external broker is lost (`info.connection` is empty), no message of the device has arrived since the start of the instance, or the broker has reported the device as `Offline`. Check **Topics to subscribe** and see [Availability](#availability).

### Old client ... sends pingreq
The log of ioBroker shows `Old client DVES_123456 with secret ... sends pingreq. Ignore! Actual secret is ...`.

There is a newer connection with the same client name, so the older one is ignored. After a single reconnection this is harmless. If the warning comes again and again, two devices probably use the same client name. Give every device its own name (**Client** in the MQTT settings of the device).

### Values are missing
* Wait for the next telegram. Tasmota sends `STATE` and `SENSOR` every 5 minutes by default.
* The color states of a new LED device stay empty: restart the instance once, see [Flags for LED controllers](#flags-for-led-controllers).
* Check the options in [Topics](#topics). `STATE` and `SENSOR` are on by default.
* Check the **Full Topic** of the device, see [Connect the devices](#2-connect-the-devices).
* Set the log level of the instance to `debug`. Topics which are not processed are logged as `Client [...] ignores the unknown topic ...`. You can add them in [Additional topics](#additional-topics), except the telegrams of Tasmota like `STATE` or `STATUS8`.
* Rarely used states, e.g. `Heap` or `Backlog`, are shown in admin only in expert mode.

### TLS connection failed
The log of ioBroker shows `TLS connection from ... failed: ...`.

The device does not use TLS or does not accept the certificate. Check the port, `SetOption103` and `SetOption132` in the device, see [Encrypted connections (MQTTS)](#encrypted-connections-mqtts).

## Sending any command (`Backlog`)
Every device has the state `Backlog`. Its text is sent to `cmnd/<topic>/Backlog`, so it can be any Tasmota command, also commands without an own state, e.g. `POWER1 TOGGLE` or `POWER1 BLINK`. Several commands are separated by `;`: `POWER1 ON; Delay 100; POWER1 OFF`. The device card of the device manager shows it as a text field.

The `POWERx` states stay boolean (on/off), so that visualizations, scripts and histories keep working. Use `Backlog` for `TOGGLE` or `BLINK`.

## Encrypted connections (MQTTS)
With **Secure (MQTTS)** the built-in server accepts only TLS connections. Usually port `8883` is used for it, so set the port too. The certificates are selected from the certificates of ioBroker (admin: Settings → Certificates), empty fields use the self-signed default certificates of ioBroker. If the certificates cannot be read, the server is not started and the log tells why.

On the Tasmota side:

* TLS is only included in the `tasmota32` and `tasmota-zbbridge` builds. ESP8266 devices need an own build with `USE_MQTT_TLS`, see the [Tasmota TLS documentation](https://tasmota.github.io/docs/TLS/).
* `SetOption103 1` enables TLS, `MqttPort 8883` sets the port.
* `SetOption132 1` checks the fingerprint of the server instead of the built-in certificate authorities (Let's Encrypt, Amazon). It is required for self-signed certificates, e.g. the default ones of ioBroker. Tasmota learns the fingerprint on the first connection.
* The search for devices of the device manager writes `SetOption103 1; SetOption132 1` automatically, if the server (or in bridge mode the external broker, `mqtts://`) uses TLS.

A device without TLS on the MQTTS port is reported once per hour (`TLS connection from <address> failed`), the further attempts are logged as debug.

For the connection to an external broker see [Encrypted connections](#encrypted-connections) of the bridge mode.

## Bridge mode

By default the adapter runs a built-in TCP broker that Tasmota devices connect to directly. If you already run a dedicated MQTT broker (e.g. Mosquitto) you can use bridge mode instead: the adapter connects to your existing broker as a client.

### Configuration

In the adapter settings, activate **Use external MQTT broker** and set **External broker URL** to your broker address, e.g. `mqtt://192.168.1.10:1883` or just `192.168.1.10:1883`. Optionally set username and password. If the option is deactivated (or no URL is entered), the built-in broker is started as before.

**Credentials from the central storage:** instead of entering the user and password, you can select **Credentials: From the credential storage** - for the built-in server as well as for the external broker - and pick a credential of the form "Login & password" that is managed once in the system settings of admin (Settings → Credentials, admin 7.9.0 or newer). This is handy if the same MQTT login is used by several adapters or instances. The adapter reads the credential on start and restarts if it is changed. If the credential cannot be read, the MQTT server/connection is not started and an error is logged.

**Topics to subscribe** defines which topics the adapter listens to, by default `tele/#, stat/#, +/tele/+, +/stat/+`. Extend this list if your devices use other topics, e.g. OpenBeken devices, which publish to `<devicename>/...`, or a global prefix in the full topic (`myPrefix/tele/#`).

Optionally you can set the **Client ID** used at the broker (default `iobroker_sonoff_sonoff.<instance>`, e.g. `iobroker_sonoff_sonoff.0`), the **Keepalive** interval and **Clean session**. Deactivate the clean session if the broker should store the messages of the devices while the adapter is not running. Brokers usually do this only for messages with QoS 1 or 2, so **Default QoS** must be `1` or `2` too. Tasmota sends with QoS 0, its messages are not stored.

### Full topic structures

In bridge mode the usual Tasmota `FullTopic` settings are detected automatically per device, commands are sent back in the same structure. The built-in server supports only the first one completely.

| FullTopic | Example | Command |
|---|---|---|
| `%prefix%/%topic%/` (default) | `tele/lamp/STATE` | `cmnd/lamp/POWER` |
| `%topic%/%prefix%/` | `lamp/tele/STATE` | `lamp/cmnd/POWER` |
| `gateway/%prefix%/%topic%/` | `gateway/tele/lamp/STATE` | `gateway/cmnd/lamp/POWER` |
| `gateway/%topic%/%prefix%/` | `gateway/lamp/tele/STATE` | `gateway/lamp/cmnd/POWER` |

Nested topics like `tele/house/floor1/lamp/STATE` work as well. For nested topics and for the last line of the table only the [known values](#topics) and the [additional topics](#additional-topics) are stored, no states are created for other values.

A fixed prefix in front of the full topic (last two lines, e.g. for several gateways on one broker) is only recognized if the subscriptions cover it, so add e.g. `gateway/tele/#, gateway/stat/#` (third line) or `gateway/+/tele/+, gateway/+/stat/+` (last line) to **Topics to subscribe**. The same is true for the `%topic%/%prefix%/` structure, which is covered by `+/tele/+, +/stat/+` by default.

### Encrypted connections

Use `mqtts://broker:8883` (or `wss://`) as URL. For self-signed certificates deactivate **Check the certificate of the broker**, or enter the path to your **CA certificate**. If the broker requires client certificates, the paths to the **client certificate** and the **client key** can be entered too. The files are read from the file system of the ioBroker host.

### Device naming

In bridge mode the adapter cannot see the MQTT CONNECT packets of the devices (MQTT protocol limitation), so the name of a device is taken from its messages:

1. `MqttClient` from `stat/<topic>/STATUS6` - this is the MQTT client ID, so the devices get the same names as with the built-in broker. The adapter requests this information (`cmnd/<topic>/Status 6`) as soon as an unknown device appears.
2. `Hostname` from `tele/<topic>/STATE`, `tele/<topic>/INFO2` or `stat/<topic>/STATUS5`, if the device does not answer the status request.
3. The topic itself, if nothing arrives within 30 seconds (e.g. devices with custom firmware).

A Tasmota device which is switched off when the adapter starts is not created with its hostname or topic, its existing objects are kept. It is asked for its name as soon as it comes online. If **Clean session** is off and the broker also stores messages with QoS 0 (most brokers do not), old messages count as sent by the device.

A device is only renamed if the new name comes from the same or a better source, so the objects do not change back and forth. If a device is renamed in Tasmota, the adapter renames the corresponding ioBroker objects, but references in other adapters (history, VIS, ...) must be adjusted manually.

Because the external broker keeps running while the adapter restarts, the devices do not repeat their boot messages. To fill `INFO.Hostname`, `INFO.IPAddress` and `INFO.Version`, the adapter requests them (`cmnd/<topic>/Status 5` and `cmnd/<topic>/Status 2`) when a device is seen the first time. `Module` (from INFO1) cannot be requested and stays empty.

### Availability

With the built-in broker the `alive` state follows the TCP connection of the device. In bridge mode the last will topic (`tele/<topic>/LWT`) is used instead: `Online` sets `alive` to true, `Offline` to false.

If the connection to the external broker is lost, all devices get `alive` = false and `unreach` = true. After the reconnection they become alive again with their stored last will. Devices without a stored `LWT` message (e.g. OpenBeken) get their previous state back after 10 seconds. Commands written in the meantime are discarded and not sent later. If the network fails without closing the connection, this is noticed only after up to 1.5 times the **Keepalive** interval.

## Auto-creation of objects
The options in **Auto creation of states** decide which telegrams create states for values the adapter does not know, see the table in [Topics](#topics). `tele/SENSOR`, `tele/STATE` and `tele/SWITCH` are on by default, this is sufficient for most users.

**Remote controls:** the Berry script [Tasmota-eWeLinkRemote](https://github.com/Flobul/Tasmota-eWeLinkRemote) (eWeLink R5, S-MATE) sends every press as `tele/xxx/SWITCH = {"Button1":{"Action":"single"},"Signal":-61,"DeviceId":"5AC87680",...}`. It is stored in `Button1_Action` (`single`, `double` or `hold`) and `Signal`, `DeviceId`, `DeviceType`, `Sequence`, `Timestamp`. Every press is written, also the same action again. `DeviceId` is written before `ButtonX_Action`, so a script triggered by the button can read which remote was pressed.

### Additional topics
Values on unknown topics are ignored, unless the last part of the topic is listed in **Additional topics** (separated by commas, `*` as wildcard, case is ignored), e.g. `PIR*, Motion`. Enter only the last part, `PIR1` and not `stat/xxx/PIR1`:

* A plain value creates a read-only state with the name of the topic: `stat/xxx/PIR1 = ON` creates `PIR1`. The type is detected from the first value: a number (`1`, `25.4`), on/off (`ON`, `OFF`) or a text. An existing state keeps its type, values which do not fit (e.g. `TOGGLE` for on/off) are ignored.
* JSON is processed like `tele/xxx/SENSOR`, but under the name of the topic: `tele/xxx/Motion = {"State":"detected"}` creates `Motion_State` (`Motion.State` with `Create object tree`).
* The Tasmota telegrams (`STATE`, `SENSOR`, `RESULT`, `STATUSx`, ...) keep their own options, even with `*`.

With several remote controls, the Berry script can send every remote on a separate topic, e.g. `EweTopicMode 3 %prefix%/%topic%/Remote_%alias%` with the additional topic `Remote_*`. Then every remote gets its own states (`Remote_kitchen_Button1_Action`, ...).

### Create object tree
This option creates the states in a tree structure, e.g. `SENSOR.BME280.Temperature` instead of `BME280_Temperature`.

**Warning!** The option changes the IDs of most states. The old states are not deleted, but most of them are not updated anymore. You have to change the history settings, visualizations and scripts to the new IDs.
Store the object structure as a JSON file, so you can recreate your old structure.
If you do not need the old states anymore, it is best to stop the adapter, delete all objects under sonoff and start the adapter again.

An RF bridge sends `RfKey1` to `RfKey16` and `RfRaw` as a plain value and as a group. So the values of these groups are stored beside the value: `RESULT.RfKey1_Sync` and not `RESULT.RfKey1.Sync`. Existing states keep their IDs until you start `Delete and recreate all states of this device` in the device manager.

## Flags for LED controllers
Two switches are created together with the color states, as soon as the device sends `Color` for the first time:

* `modeLedExor` (default `false`): if it is `true`, switching on the white LEDs (`WW_POWER`, `CW_POWER`) switches off the color LEDs, and switching on the color LEDs (`RGB_POWER`) switches off the white LEDs.
* `modeReadColors` (default `true`): the colors reported by the device are written into `Color`, `Red`, `Green`, `Blue`, `WW`, `CW`, `RGB_POWER`, `WW_POWER` and `CW_POWER`. If it is `false`, the reported colors are ignored.

The adapter reads each switch only once per device. Restart the instance after you have changed one of them. Restart it also once after a new LED device has sent its first colors, until then the reported colors are ignored. With [Create object tree](#create-object-tree) the switches have no effect and the reported colors are not stored.

## Roles of the objects since 5.0
Since version 5.0 the objects get roles which the type-detector recognizes correctly, so that adapters like Alexa (iot), Matter, Material or devices find the right devices: a relay as light or socket, a light with its color, dimmer and effect, a temperature sensor and so on. Before, e.g. `Wifi_Channel` or `MqttPort` were detected as dimmer and `POWER` of an RGB light was replaced by `WW_POWER`.

**The behavior of the existing objects can change:**

* The roles of the existing objects are updated as soon as the device sends the value again. Only the roles which the older versions set are changed, a role changed by you (e.g. `switch.light` on `POWER`) is kept. The ID, the name, the history settings and the value stay as they are.
* Visualizations, scripts or aliases which select the states by their role can find other states now.
* `Switch1`...`Switch28` are the inputs of the device and so read-only now.
* The most important changes:
  * network and firmware information: `info.ip`, `info.name`, `info.firmware`, `info.hardware`, ...
  * diagnostic values (`Heap`, `LoadAvg`, `Wifi_Channel`, `HTTP_API`, ...): `info.status`, `UptimeSec`: `value.interval`, `Wifi_Signal`: `value.rssi`
  * `POWER`, `POWER1`... with `switch.power`: `switch`
  * `RGB_POWER`, `WW_POWER`, `CW_POWER`: `switch.mode.color`, `switch.mode.white`, `switch.mode.coldwhite`, `Fade`, `modeLedExor`, `modeReadColors`: `switch.setting`, `Scheme`: `level.effect`, `CT`: `level.color.temperature`
  * energy counters (changed after 5.5.4): `Total`, `Total_in`: `value.energy.consumed`, `Today`, `Yesterday`, `TodaySumImport`: `value.energy`, `Total_out`, `TodaySumExport`, `ExportActive`: `value.energy.produced`
  * `Vcc`: `value.voltage.vcc`, `DewPoint`: `value.temperature.dewpoint`
  * automatically created states: texts `text`, writable numbers `state` (before `level`)

A device with several relays (`POWER1`, `POWER2`, ...) in one channel is still detected only as one device, as the type-detector finds every device type only once per channel.

## Device manager
The devices are shown in the device manager of the admin with their relays, dimmers, colors, shutters and settings, which can be controlled directly there.

**Firmware update:** if "Check for firmware updates" is enabled (default), the adapter reads the latest Tasmota release from GitHub once a day. A Tasmota device with an older firmware shows the update indicator and the action "Update firmware". It sends `Upgrade 1` to the device, which downloads the firmware from its own OTA URL (by default the official release of its build variant, e.g. `tasmota` or `tasmota32`) and restarts. The dialog waits until the device reports the new version, at most 5 minutes. Development builds are not offered to be "updated" to the release they are based on.

**Search for devices:** the action "Search for devices" of the instance asks every address of the local networks (the /24 network of each own address) via the web interface of Tasmota for its status - the official Tasmota builds do not announce themselves by mDNS. The found devices are listed with their current MQTT settings, the ones already connected with this instance separately. For the selected devices the adapter enables MQTT and writes the MQTT server, port, user and password (`Backlog SetOption3 1; MqttHost ...; MqttPort ...; MqttUser ...; MqttPassword ...`). The settings are prefilled with the own address and the port and credentials of the built-in server, in bridge mode with the external broker. The devices restart and appear in the list as soon as they are connected. Devices with a web password require it in the form. If ioBroker runs in a Docker container without host network, only the network of the container is searched.

The device card shows the connection and the Wi-Fi signal (`Wifi_Signal` in dBm) live.

## Comparison of ioBroker adapters using MQTT protocol
If only Tasmota or OpenBeken devices should be connected, use `ioBroker.sonoff`.
For other cases, compare the options:

| Feature | ioBroker.sonoff | [ioBroker.mqtt](https://github.com/ioBroker/ioBroker.mqtt/) (in broker mode) | [ioBroker.mqtt](https://github.com/ioBroker/ioBroker.mqtt/) (in client mode) | [ioBroker.mqtt-client](https://github.com/iobroker-community-adapters/ioBroker.mqtt-client) |
|---|---|---|---|---|
| Has a built-in MQTT broker | yes | yes | no | no |
| Relays messages to other MQTT subscribers | no (in bridge mode the external broker does it) | yes | not applicable | not applicable |
| External MQTT broker | optional (bridge mode) | unsupported | required | required |
| Tasmota MQTT messages to ioBroker objects | one state per value with type, unit and role | 1:1 processing of all messages | 1:1 processing of subscribed messages | 1:1 processing of subscribed messages |
| Other MQTT messages to ioBroker objects | only OpenBeken, known names and [additional topics](#additional-topics) | 1:1 processing of all messages | 1:1 processing of subscribed messages | 1:1 processing of subscribed messages |
| Publish ioBroker values as MQTT messages | only commands to the devices | configured subtrees | configured subtrees | individually configured values |

<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->
## Changelog
### **WORK IN PROGRESS**
* (@Apollon77) Revised all texts and the translations
* (@Schimi1983) Fixed: with `Create object tree`, an RF bridge got states below other states, e.g. `RESULT.RfKey1.Sync` below `RESULT.RfKey1`, or the value of `RESULT.RfKey1` was not stored. New states get the ID `RESULT.RfKey1_Sync`, existing ones keep their ID until you start `Delete and recreate all states of this device` in the device manager
* (@Schimi1983) Bridge mode, changed: commands written while the connection to the external broker is lost are discarded. Until now all of them were sent as soon as the broker was back
* (@Schimi1983) Bridge mode: all devices get `alive` = false if the connection to the external broker is lost, and a repeated connection error is logged only once
* (@Schimi1983) Bridge mode, fixed: the adapter did not connect again if the broker had refused the connection once, e.g. while the broker was starting
* (@Schimi1983) Bridge mode, fixed: a Tasmota device which was switched off when the adapter started was created a second time with its topic or hostname as name (#653). If the second one has the topic as name, it is merged into the first one when the device answers. If it has the hostname as name, delete it manually

### 5.6.0 (2027-01-02)
* (@Voodoo2man) Create missing parent folders for nested device states and the client list, also in existing installations.
* (@GermanBluefox) Redundant pair of js-controller: supports the mode `warm`. The instance already runs on the second host and takes over within a few seconds, only the master has the connection to the devices or to the broker
* (@GermanBluefox) The instance was killed after a second when it was stopped with connected devices: the open connections are closed now
* (@reloxx13) Fixed: a device that reconnected while its previous connection was closing could remain missing from `info.connection` and stop receiving commands until it reconnected again (#676)
* (@GermanBluefox) Fixed: `alive` and `unreach` could stay wrong after a fast reconnect, and `alive` of an OpenBeken device stayed `true` after its connection was closed (built-in MQTT server)
* (@Schimi1983) Added limits for the built-in MQTT server: a connection must log in within 30 seconds with a login packet of at most 100 KB, and only 500 connections may wait for their login at the same time
* (@Schimi1983) At most 100 clients with a failed login and 100 addresses with a failed TLS connection get their own warning per hour, all others share one. Very long client IDs are shortened in it
* (@Schimi1983) Energy counters in kWh have the current roles: `Total`, `Total_in`: `value.energy.consumed`, `Today`, `Yesterday`, `TodaySumImport`: `value.energy`, `Total_out`, `TodaySumExport`, `ExportActive`: `value.energy.produced`. `Power` of an installation older than 3.3 gets `value.power`. So the type-detector takes `Total` and not `Yesterday` as the consumption of a socket and finds its power. The roles of existing states are updated, a role or unit changed by you is kept. Scripts, visualizations and aliases which select these states by their role must be adjusted
* (@Schimi1983) With `Create object tree`, existing devices only get the new folder `INFO`. Folders above existing states, e.g. `STATE`, would remove enabled tiles in ioBroker.devices. `Delete and recreate all data points` in the device manager creates all folders
* (@Schimi1983) With `Create object tree`, `Wifi.Channel`, `Wifi.LinkCount` and `Wifi.AP` get the role `info.status` as without it, and `Wifi.Channel` is read-only. So other adapters do not take them for the brightness of a dimmer
* (@Schimi1983) README: added the first steps, a table of the settings, a table of the topics and solutions for common problems, corrected the default values of `modeLedExor` and `modeReadColors`
* (@Schimi1983) Configuration page: port and IP of the built-in server have their own heading, added help texts, a warning before "Create object tree" is changed and a check of "Additional topics", corrected the translations
* (@GermanBluefox) Updated packages (`@iobroker/adapter-core` 4.0)
* (@GermanBluefox) Adapter requires node.js >= 22.22.2 now

### 5.5.4 (2026-12-27)
* (@Schimi1983) Improved the login check of the built-in MQTT server and the handling of unexpected packets
* (@Schimi1983) Fixed: a device with a wrong user or password gets the return code 4

### 5.5.3 (2026-12-27)
* (@Schimi1983) Fixed: a failed write or a value name with a dot at the end (e.g. `Zaehler Nr.` of a smart meter) stopped the processing of the values of all devices or the adapter
* (@Schimi1983) Fixed: a relay of a device with several relays (`POWER1`, `POWER2`, ...) jumped back to its older states for a moment if it was switched several times in quick succession, in rare cases a value was not stored or a button press was stored twice

### 5.5.2 (2026-12-27)
* (@GermanBluefox) A state stays visible without expert mode if `common.expert` is set to `false` in its object, e.g. for `Backlog` (#670)

### 5.5.1 (2026-12-27)
* (@GermanBluefox) Only rarely used states (e.g. `Heap`, `LoadAvg`, `Wifi_BSSId`, `INFO.SDK`, `Backlog`) are hidden without expert mode. All others, like every relay, sensor and energy value, `alive`, `INFO.IPAddress` or `info.connection`, are visible again, also in existing installations (#670)

Older changes can be found in [CHANGELOG_OLD.md](CHANGELOG_OLD.md)

## License

The MIT License (MIT)

Copyright (c) 2017-2027, bluefox <dogafox@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
