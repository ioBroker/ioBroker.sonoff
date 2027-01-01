/**
 *      ioBroker sonoff Adapter
 *
 *      (c) 2017-2026 bluefox
 *
 *      MIT License
 */
import { Adapter, type AdapterOptions, Credentials } from '@iobroker/adapter-core'; // Get common this utils
import MQTTServer from './lib/server';
import MQTTBridge from './lib/bridge';
import type MQTTBase from './lib/mqttBase';
import { findShortenedStates } from './lib/checkStates';
import { repairMissingParentFolders } from './lib/objectHierarchy';
import SonoffDeviceManagement from './lib/deviceManager';
import { fetchLatestTasmotaVersion } from './lib/firmware';
import { ExpertFlags } from './lib/expertFlags';
import type { SonoffAdapterConfig } from './types';

/** How many shortened states are written into the log */
const MAX_REPORTED_STATES = 20;
/** How often the latest Tasmota release is read from GitHub */
const FIRMWARE_CHECK_INTERVAL = 24 * 60 * 60 * 1000;

export class SonoffAdapter extends Adapter {
    declare config: SonoffAdapterConfig;
    server: MQTTBase | null = null;
    deviceManagement: SonoffDeviceManagement | null = null;
    /** Shows the rarely used states only in expert mode (`common.expert`) */
    private expertFlags: ExpertFlags | null = null;
    /** Stops watching the credential from the central storage */
    private unsubscribeCredentials: (() => Promise<void>) | null = null;

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'sonoff',
            ready: () => this.main(),
            unload: async (cb?: () => void): Promise<void> => {
                this.expertFlags?.stop();
                if (this.unsubscribeCredentials) {
                    await this.unsubscribeCredentials().catch(() => {});
                    this.unsubscribeCredentials = null;
                }
                if (this.server) {
                    await this.server.destroy();
                    this.server = null;
                }
                if (typeof cb === 'function') {
                    cb();
                }
            },
            objectChange: (id: string, obj: ioBroker.Object | null | undefined): void => {
                // The credential from the central storage is handled by its own listener
                if (!id.startsWith(`${this.namespace}.`)) {
                    return;
                }
                this.deviceManagement?.onObjectChange(id, obj as ioBroker.ChannelObject | ioBroker.StateObject | null);
                // the device management subscribes to the objects of the instance
                this.expertFlags?.onObjectChange(id, obj);
            },
            stateChange: (id: string, state: ioBroker.State | null | undefined): void => {
                this.log.debug(`stateChange ${id}: ${JSON.stringify(state)}`);
                this.deviceManagement?.onStateChange(id, state ?? null);
                // you can use the ack flag to detect if state is desired or acknowledged
                if (state && !state.ack) {
                    this.server
                        ?.onStateChange(id, state)
                        .catch(err => this.log.error(`Cannot process state change: ${err.message}`));
                }
            },
        });
    }

    private async main(): Promise<void> {
        // On the slave of a redundant pair everything is loaded, but the devices or the broker are only connected to the master
        await (this as { redundancy?: { whenActive?: () => Promise<void> } }).redundancy?.whenActive?.();

        try {
            await repairMissingParentFolders(this);
        } catch (err) {
            this.log.warn(`Cannot restore missing parent folders: ${(err as Error).message}`);
        }
        this.deviceManagement = new SonoffDeviceManagement(this);
        // the states of older versions; new and changed objects are checked from their objectChange on
        this.expertFlags = new ExpertFlags(this);
        this.expertFlags.schedule();

        // subscribe for all own variables
        this.subscribeStates('*');

        // read all states and set alive to false and its inverse unreach to true
        const states = await this.getStatesOfAsync('', '');
        if (states?.length) {
            for (const state of states) {
                if (state._id.match(/\.alive$/)) {
                    await this.setForeignStateAsync(state._id, false, true);
                } else if (state._id.match(/\.unreach$/) && state.common?.role === 'indicator.maintenance.unreach') {
                    await this.setForeignStateAsync(state._id, true, true);
                }
            }
        }

        await this.reportShortenedStates();

        if (this.config.useExternalBroker && this.config.externalBrokerUrl) {
            if (await this.applyCredentials(true)) {
                this.server = new MQTTBridge(this);
            }
        } else {
            if (this.config.useExternalBroker) {
                this.log.warn('No external broker URL configured. Starting the built-in MQTT server');
            }
            if (await this.applyCredentials(false)) {
                const certificates = await this.loadCertificates();
                if (certificates !== null) {
                    this.server = new MQTTServer(this, certificates);
                }
            }
        }

        if (this.config.checkFirmware !== false) {
            await this.checkFirmware();
            // Managed by the adapter, so it is stopped on unload
            this.setInterval(() => void this.checkFirmware(), FIRMWARE_CHECK_INTERVAL);
        }
    }

    /**
     * Reads the certificates of the built-in server if it uses TLS (MQTTS, #529). They are selected in the
     * instance configuration from the certificates of admin (Settings → Certificates), by default the
     * self-signed certificates which ioBroker creates on installation.
     *
     * @returns undefined without TLS, null if the certificates cannot be read, so the server must not be started
     */
    private async loadCertificates(): Promise<ioBroker.Certificates | null | undefined> {
        if (!this.config.ssl) {
            return undefined;
        }
        try {
            const [certificates] = await this.getCertificatesAsync(
                this.config.certPublic || 'defaultPublic',
                this.config.certPrivate || 'defaultPrivate',
                this.config.certChained || undefined,
            );
            if (!certificates?.key || !certificates.cert) {
                throw new Error('the certificate or its private key is empty');
            }
            return certificates;
        } catch (err) {
            this.log.error(
                `Cannot read the certificates for MQTTS (Settings → Certificates): ${(err as Error).message}. The MQTT server is not started`,
            );
            return null;
        }
    }

    /**
     * If the user selected a credential from the central storage (Settings → Credentials) instead of
     * entering the login, reads it and writes login and password into the configuration, so the server,
     * the bridge and the device manager use them. The adapter restarts if the credential is changed.
     *
     * @param externalBroker true for the credentials of the external broker, false for the built-in server
     * @returns false if the credential cannot be read, so the MQTT server must not be started
     */
    private async applyCredentials(externalBroker: boolean): Promise<boolean> {
        const type = externalBroker ? this.config.externalBrokerCredentialType : this.config.credentialType;
        if (type !== 'manager') {
            return true;
        }
        const id = externalBroker ? this.config.externalBrokerCredentialId : this.config.credentialId;
        if (!id) {
            this.log.error(
                'No credential selected in the configuration. Please select one or enter the login manually',
            );
            return false;
        }
        try {
            const credentials = await Credentials.getCredentials<Credentials.LoginPasswordCredentials>(this, id);
            if (Credentials.getCredentialForm(credentials.values) !== 'login') {
                this.log.error(`Credential "${id}" has no login and password. Please select another one`);
                return false;
            }
            if (externalBroker) {
                this.config.externalBrokerUser = credentials.values.login || '';
                this.config.externalBrokerPassword = credentials.values.password || '';
            } else {
                this.config.user = credentials.values.login || '';
                this.config.password = credentials.values.password || '';
            }
            this.log.info(`Using login "${credentials.values.login}" from credential "${id}"`);
        } catch (err: unknown) {
            this.log.error(`Cannot read credential "${id}": ${(err as Error).message}`);
            return false;
        }

        try {
            this.unsubscribeCredentials = await Credentials.subscribeCredentials(this, id, (changedId, credentials) => {
                if (credentials) {
                    this.log.info(`Credential "${changedId}" was changed. Restarting the adapter`);
                } else {
                    this.log.warn(`Credential "${changedId}" was deleted. Restarting the adapter`);
                }
                this.restart();
            });
        } catch (err: unknown) {
            this.log.warn(`Cannot watch credential "${id}" for changes: ${(err as Error).message}`);
        }
        return true;
    }

    /** Reads the latest Tasmota release, so the device manager can offer the firmware update */
    private async checkFirmware(): Promise<void> {
        try {
            const version = await fetchLatestTasmotaVersion();
            this.log.debug(`Latest Tasmota firmware: ${version}`);
            this.deviceManagement?.setLatestFirmware(version);
        } catch (err: unknown) {
            // Not important enough for a warning: without internet, there is simply no update indicator
            this.log.info(`Cannot check the latest Tasmota firmware: ${(err as Error).message}`);
        }
    }

    /**
     * The versions 3.3.x created states inside a group with a shortened name (issue #489),
     * e.g. "SML_in" instead of "SML_Total_in". They are not updated anymore, so the user is
     * informed about them. They are not deleted, because they can contain the history.
     */
    private async reportShortenedStates(): Promise<void> {
        try {
            const states = await findShortenedStates(this);
            if (!states.length) {
                return;
            }

            this.log.warn(
                `${states.length} state(s) were created with a shortened name by the versions 3.3.x and are not updated anymore. Check them and delete them if they are not required:`,
            );
            for (const state of states.slice(0, MAX_REPORTED_STATES)) {
                this.log.warn(`  ${state.id} => is now ${state.expected}`);
            }
            if (states.length > MAX_REPORTED_STATES) {
                this.log.warn(`  ... and ${states.length - MAX_REPORTED_STATES} more`);
            }
        } catch (err: unknown) {
            this.log.debug(`Cannot check the names of the states: ${(err as Error).message}`);
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new SonoffAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new SonoffAdapter())();
}
