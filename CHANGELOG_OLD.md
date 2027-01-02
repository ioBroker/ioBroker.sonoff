# Older changes
## 5.5.0 (2026-12-19)
* (@GermanBluefox) Decimal `Color` values (OpenBeken, Tasmota SetOption17) are accepted; `Hue`/`Saturation` are sent as `HSBColor1`/`HSBColor2` and do not change the brightness anymore (#649)
* (@GermanBluefox) Fixed OpenBeken: writing led_* states now sends cmnd/<device>/led_xxx instead of setting channel 0 (#648)
* (@GermanBluefox) Fixed: commands of OpenBeken devices without mapping were sent to `cmnd/connected/...` instead of `cmnd/<device>/...` (#647)
* (@Gaspode69) Prevented overlapping client-list updates from reporting connected devices as unreachable after many devices reconnect at once
* (@GermanBluefox) Every state the type-detector does not use for a device (e.g. `alive`, `Backlog`, `Wifi_SSId`, `INFO.*`, `info.connection`) gets `common.expert`, so admin shows it only in expert mode. The states of existing installations are updated at start, new and changed ones as they come
* (@GermanBluefox) Added state `unreach` to every device, the inverse of `alive`, so that visualizations and voice assistants show when a device is not reachable
* (@GermanBluefox) Bridge mode: devices are no longer renamed by hostname after restart or by stat/RESULT (#653)

## 5.4.0 (2026-11-10)
* (@GermanBluefox) The built-in MQTT server supports encrypted connections (MQTTS) with the certificates of ioBroker, new option "Secure (MQTTS)". The search for devices enables TLS on the devices then (#529)

## 5.3.0 (2026-11-10)
* (@GermanBluefox) Presses of remote controls (`tele/<topic>/SWITCH`, e.g. eWeLink R5 with the Berry script Tasmota-eWeLinkRemote) are stored, new option "For tele/SWITCH" (#515)
* (@GermanBluefox) New option "Additional topics": values of own topics like `stat/<topic>/PIR1` are stored, also with wildcards (`PIR*`) (#281)
* (@GermanBluefox) Every device has the state `Backlog` to send any Tasmota command, e.g. `POWER1 TOGGLE` (#277)

## 5.2.2 (2026-11-10)
* (@patricknitsch) The firmware update dialog of the device manager recognizes the new version also with "Create object tree" ("INFO.Info1.Version"), before it waited till the timeout
* (@patricknitsch) The firmware update from the device manager clears the "Upgrade" command afterwards, so a restart of the external broker (e.g. the ioBroker MQTT adapter) does not start the update again
* (@patricknitsch) Bridge mode: "INFO.Version" and the IP address are requested again after a device restarted (e.g. after a firmware update)
* (@GermanBluefox) A device with a wrong MQTT password is reported only once per hour instead of on every connection attempt, the other attempts are logged as debug (#548)
* (@GermanBluefox) Control characters (e.g. 0x00) of a corrupted payload are escaped in the warning "cannot parse data", so they do not corrupt the log file (#586)
* (@GermanBluefox) The timers use the adapter functions, so they are cleared when the adapter stops

## 5.2.1 (2026-10-23)
* (@GermanBluefox) Firmware with other texts for ON/OFF (e.g. "AN"/"AUS" of a German build) is supported: the texts of every device are requested and recognized automatically

## 5.2.0 (2026-10-22)
* (@GermanBluefox) The MQTT login of the built-in server and of the external broker can be taken from the central credential storage of admin (Settings → Credentials), admin 7.9.0+ is required (#629)

## 5.1.1 (2026-10-13)
* (@GermanBluefox) Admin 7.6.20+ is required. Added missing translations. The tests run on Windows and macOS too

## 5.1.0 (2026-10-13)
* (@GermanBluefox) Device manager: firmware update of Tasmota devices. The latest release is read from GitHub once a day (option "Check for firmware updates"), devices with an older firmware show the update indicator. The update is started with `Upgrade 1`, so the device downloads the firmware from its own OTA URL
* (@GermanBluefox) Device manager: search for Tasmota devices in the network and connect them with ioBroker (enables MQTT and writes server, port, user and password)
* (@GermanBluefox) Device manager: the connection state and the Wi-Fi signal are updated live, the signal is shown in dBm (`Wifi_Signal`) instead of the link quality in percent. Toggles like `Fade` are switches instead of buttons
* (@GermanBluefox) The devices are linked with their `alive` state (`common.statusStates`), so admin shows in the object tree whether a device is connected
* (@GermanBluefox) The port of the built-in MQTT server is reported to js-controller 8 as a used resource (`common.declareUsedResources`), so admin shows which ports are occupied. In bridge mode no port is reported. If the port is already used, the log names the instance that occupies it

## 5.0.0 (2026-10-13)
* (@GermanBluefox) Breaking change: the roles of the objects change, see [Roles of the objects since 5.0](#roles-of-the-objects-since-50)
* (@GermanBluefox) Better roles for the type-detector: diagnostic values (e.g. `Wifi_Channel`, `Heap`, `MqttPort`) are not detected as dimmer, blind or window anymore, `POWER` is the switch of RGB lights and `switch.power` of the relays is migrated to `switch`, `Scheme` is the light effect. The roles of the existing objects are updated, roles changed by the user are kept
* (@GermanBluefox) `Switch1`...`Switch28` (inputs of the device) are read-only sensors now

## 4.2.1 (2026-09-14)
* (@patricknitsch) Fixed Device Manager showing no devices at all if a data point exists twice, e.g. `POWER` and `STATE.POWER` (#604)
* (@patricknitsch) Fixed writing to nested data points, e.g. `STATE.POWER1` with "Create object tree" enabled
* (@GermanBluefox) Fixed writing to devices whose MQTT client ID contains a dot

## 4.2.0 (2026-09-07)
* (@patricknitsch) Added Device Manager for existing devices

## 4.0.0 (2026-08-13)
* (ioBroker-Bot) Adapter requires js-controller >= 6.0.11 now.
* (stony2k) Added bridge mode to connect to an external MQTT broker instead of running a built-in broker
* (stony2k) Fixed the alive state object not being created (warning "has no existing object")
* (@GermanBluefox/GreatSUN) Fixed the names of data points inside a group: since 3.3.0 e.g. `SML_Total_in` was created as `SML_in` (#489)
* (@GermanBluefox/baetzst) The MAC address and the other network and firmware information of a device are stored as data points (`INFO.Mac`, `INFO.Gateway`, `INFO.Hardware`, ...) (#513)
* (@GermanBluefox) Server mode: the adapter requests `Status 5` and `Status 2` from a device with its first message, so the INFO states are filled even if the device did not reboot
* (@GermanBluefox) The states which were created with a shortened name by 3.3.x are listed in the log on start, so they can be deleted (#489)
* (@GermanBluefox) Bridge mode: the topics to subscribe are configurable now, and nested full topics as well as OpenBeken topics are supported
* (@GermanBluefox) Bridge mode: devices are named after their MQTT client ID like with the built-in broker and are no longer renamed by less reliable sources
* (@GermanBluefox) Bridge mode: the `alive` state is set from the last will topic (LWT), so devices are recognized as offline
* (@GermanBluefox) Commands for auto-created states are sent to `cmnd/...` again, also for nested full topics
* (@GermanBluefox) `info.connection` contains the list of the connected clients again (server mode), in bridge mode the URL of the broker
* (@GermanBluefox/patricknitsch) Bridge mode: support for the full topic structure `%topic%/%prefix%/` (device first), detected automatically per device
* (@GermanBluefox/patricknitsch) Bridge mode: encrypted connections with CA/client certificates and optional certificate check, configurable client ID, keepalive and clean session
* (@GermanBluefox/patricknitsch) Bridge mode: a fix prefix in front of the full topic (e.g. `gateway/tele/device/STATE`) is recognized and used for the commands
* (@Apollon77/@copilot) Added support for OpenBeken LED datapoints (led_enableAll, led_dimmer, led_temperature, led_basecolor_rgb, led_finalcolor_rgbcw, led_basecolor_rgbcw, led_hue, led_saturation) - enables control of OpenBeken LED devices with automatic topic mapping for /get and /set suffixes
* (@Apollon77/@copilot) Added PulseTime1-PulseTime16 datapoint support - users can now read and set PulseTime values directly from ioBroker to control relay auto-off timers
* (@GermanBluefox) Breaking: a minimal supported Node.js version is now 22

## 3.3.0 (2025-09-20)
* (@Apollon77/@copilot) **IMPORTANT**: Commands now correctly use `cmnd/` prefix instead of `tele/` prefix
* (@Apollon77/@copilot) Added configuration for advanced MQTT settings
* (@Apollon77/@copilot) Fixed shutter command mapping to use the correct Tasmota format - Transforms Shutter1_Position to ShutterPosition1 for proper device control
* (@Apollon77/@copilot) Fixed IRHVAC Power, Light and Mode fields showing NULL instead of actual string values
* (@Apollon77/@copilot) Added Zigbee device control support for Tasmota coordinators - users can now control Zigbee devices (Power/Dimmer) through ioBroker states via automatic ZbSend command generation
* (@Apollon77/@copilot) Added support for Tasmota tele/MARGINS messages enabling integration of PowerLow, PowerHigh, and PowerDelta limits
* (@Apollon77/@copilot) Fixed POW R2 energy datapoints not being created by enabling TELE_STATE by default
* (@Apollon77/@copilot) Fixed pressure and temperature unit display to respect PressureUnit and TempUnit from Tasmota MQTT messages
* (@Apollon77/@copilot) Added support for decoupled button actions in Tasmota devices - creates Button1-Button8 datapoints for button events
* (@Apollon77/@copilot) Fixed RESULT message processing bug where tele/*/RESULT messages were incorrectly processed as WAKEUP instead of RESULT
* (@Apollon77/@copilot) Fixed the deprecated value.power.consumption role for ENERGY_Power datapoint to improve device detection
* (@Apollon77/@copilot) Added support for SHUTTER5-SHUTTER16 datapoints for ESP32 shutter32 devices
* (@Apollon77/@copilot) Updated admin UI responsive design to use ioBroker standard values for mobile compatibility
* (@Apollon77/@copilot) Added support for Sonoff B1 (RGB LED) and Sonoff SC (Environmental Sensor) devices with proper value ranges
* (@Apollon77/@copilot) Added meaningful state labels for Scheme datapoint (color animation schemes)
* (@Apollon77/@copilot) Added a configuration option to suppress "not connected" warnings for temporarily offline devices
* (@Apollon77/@copilot) Added Switch5-Switch28 datapoint definitions for consistent boolean mapping
* (@Apollon77/@copilot) Fixed a write flag for all Switch datapoints to enable proper control from ioBroker

## 3.2.1 (2024-10-07)

* (bluefox) Sanitize the IDs of the clients

## 3.2.0 (2024-08-28)
* (bluefox) Added information about connected clients in the server mode

[Older changelogs can be found there](CHANGELOG_OLD.md)

## 3.1.2 (2024-08-17)
* (mattreim) updated packages

## 3.1.1 (2024-08-09)
* (mattreim) updated packages

## 3.1.0 (2024-05-25)
* Important: Node.js 18.x and js-controller 5.0.19+ are necessary at minimum
* (mattreim) upgraded states for Tasmota 13.4.0.3 20240402
* (mattreim) enhanced some log messages
* (mattreim) Added PWM Items
* (Apollon77) Fixed QoS handling to prevent invalid resubmissions
* (Apollon77) Prevent creation of storeMap property in common and cleanup

## 3.0.3 (2023-09-25)
* (bluefox/Bettman66) Added migration of password on JSON Config

## 2.5.7 (2023-07-07)
* (mcm1957) Disabled the logging of username and password during connection errors
* (bluefox) added json config

## 2.5.3 (2023-03-30)
* (GreatSUN) Implemented potential `.STATE.POWER` update

## 2.5.1 (2022-04-23)
* (Apollon77) Fixed the crash case reported by Sentry

## 2.5.0 (2022-03-21)
* (GreatSUN) Implement writing of NSPanel Widget changes
* (Apollon77) Fixed the crash case reported by Sentry

## 2.4.7 (2021-11-14)
* (Apollon77) Fix crash case (Sentry IOBROKER-SONOFF-1S)

## 2.4.6 (2021-11-13)
* (Apollon77) Fix some crash cases reported by Sentry (IOBROKER-SONOFF-B, IOBROKER-SONOFF-R, IOBROKER-SONOFF-4, IOBROKER-SONOFF-1, IOBROKER-SONOFF-13, IOBROKER-SONOFF-1J, IOBROKER-SONOFF-16, IOBROKER-SONOFF-3, IOBROKER-SONOFF-H)
* (Apollon77) Adjust Uptime to mixed because it seems that it can be number or string

## 2.4.5 (2021-07-21)
* (Apollon77) Fix some crash cases reported by Sentry

## 2.4.4 (2021-07-19)
* (bluefox) Added UvaIntensity and UvbIntensity

## 2.4.3 (2021-07-18)
* (bluefox) Better type detection for non-described states

## 2.4.2 (2021-07-17)
* (bluefox) Optimize for js-controller 3.3

## 2.4.1 (2021-07-17)
* (Apollon77/bluefox) Optimize for js-controller 3.3
* (Apollon77) Add Sentry for error reporting with js-controller 3.x+

## 2.4.0 (2021-02-04)
* (anwa) add several data points
* (anwa) Fix translation for 'ignorePings'
* (anwa) Fixed the wrong unit for humidity
* (anwa) Config option to create a complete object tree instead of a flat structure
* (anwa) Change Action type to string
* (Apollon77) js-controller 2.0 is required at least

## 2.3.3 (2019-11-27)
* (bluefox) Error with the empty packet was caught

## 2.3.2 (2019-10-23)
* (bluefox) Fixed the password input in the configuration
* (bluefox) Allowed setting the IP interface for server
* (bluefox) Fixed tests for js-controller 2.0
* (bluefox) Fixed the monitoring of the client connection
* (bluefox) Changed "indicator.connected" to "indicator.reachable" for clients
* (bluefox) Supported `{POWERn: "true"}`
* (bluefox) Correct processing of `{temp: nan}`

## 2.2.3 (2019-01-10)
* (simatec) Support for compact mode

## 2.2.2 (2018-06-22)
* (bluefox) Configuration was fixed

## 2.2.1 (2018-06-20)
* (bluefox) '-' in names was allowed again

## 2.2.0 (2018-05-22)
* (gemu2015) auto generate objects, support for arrays (channel), led-controllers improved

## 2.1.3 (2018-05-08)
* (bluefox) Added HC-SR04 Ultrasonic Sensor

## 2.1.2 (2018-04-23)
* (bluefox) Added support of UvLight, Longitude and Latitude

## 2.1.1 (2018-04-13)
* (bluefox) Support of the particle concentration sensor

## 2.1.0 (2018-03-30)
* (gemu2015) Support of the devices control (many thanks :)
* (gemu2015) Support of many new values
* (modmax) Update alive status of the clients
* (modmax) Added POWER5-8 and Switch3-4

## 2.0.2 (2018-03-19)
* (modmax) Fixing reconnection of clients
* (bluefox) Add SeaPressure

## 2.0.1 (2018-03-17)
* (bluefox) Replace stream handler
* (bluefox) Add timeout for clients
* (bluefox) Add Light/Noise/AirQuality
* (bluefox) Do not send pingresp for invalid clients

## 1.0.3 (2018-03-03)
* (bluefox) Add Analog0/1/2/3 sensor

## 1.0.2 (2018-02-17)
* (Apollon77) Add Illuminance sensor

## 1.0.1 (2018-02-05)
* (bluefox) Ready for admin3
* (bluefox) Added CO2 sensor

## 1.0.0 (2017-11-27)
* (AlZiBa) typo @ alive
* (AlZiBa) add Today's power consumption for Sonoff POW
* (AlZiBa) unit of power consumption is kWh

## 0.3.3 (2017-11-03)
* (bluefox) Add counters

## 0.3.2 (2017-10-22)
* (Tan-DE) Small change for Switch1. Switch2 and additional IPaddress added.

## 0.3.1 (2017-10-12)
* (bluefox) Fix tests and LWT

## 0.3.0 (2017-10-06)
* (bluefox) Add INFO and ESP

## 0.2.0 (2017-10-05)
* (bluefox) Add ENERGY and DS18x20

## 0.1.0 (2017-10-01)
* (bluefox) initial commit
