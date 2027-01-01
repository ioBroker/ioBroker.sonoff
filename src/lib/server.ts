import { Server, type Socket } from 'node:net';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';
// @ts-expect-error no types
import mqtt from 'mqtt-connection';
import MQTTBase, {
    FORBIDDEN_CHARS,
    WARN_INTERVAL,
    type MQTTClient,
    type MQTTPacket,
    type MQTTPacketStored,
} from './mqttBase';
import { findPortHolders, registerTcpPort } from './usedResources';

/** A connection must log in within this time, also if the timeout of the settings is longer or off */
const LOGIN_TIMEOUT_MS = 30_000;
/** Type of the login packet, the upper 4 bits of the first byte */
const CONNECT = 1;
/** Maximal size of the login packet (CONNECT) in bytes, the same limit as in Mosquitto. Tasmota sends a few hundred */
const MAX_LOGIN_SIZE = 100_000;
/** The parser needs much more time and memory for a packet in many small parts. Devices send the login in one or two */
const MAX_LOGIN_PARTS = 1000;
/** Connections which may wait for their login at the same time */
const MAX_PENDING_LOGINS = 500;
/** Clients which get their own warning about a failed login. If there are more, they share one */
const MAX_LOGIN_WARNINGS = 100;
/** A client ID can have up to 64 KB, that is too much for the log */
const MAX_LOGGED_ID_LENGTH = 64;

/**
 * MQTT Server constructor
 */
export default class MQTTServer extends MQTTBase {
    private readonly server: Server;
    private messageId = 1;
    private persistentSessions: {
        [id: string]: {
            connected?: boolean;
            lastSeen: number;
            messages: [];
            _subsID: { [key: string]: number };
            _subs: { [key: string]: string[] };
        };
    } = Object.create(null);
    private resending = false;
    private resendTimer: ioBroker.Interval | null | undefined = null;
    /** MQTTS: the server uses TLS (#529) */
    private readonly secure: boolean;
    /** All open connections, also the ones without a login: the server is closed only when none is left */
    private readonly sockets = new Set<Socket>();
    /** Connections which have not logged in yet, the oldest one first. The key is the address and port of the client */
    private readonly pendingLogins = new Map<
        string,
        { socket: Socket; address: string; timer: ioBroker.Timeout | undefined }
    >();
    /** The instance stops, no new connections are accepted */
    private stopping = false;

    /**
     * @param adapter the adapter
     * @param certificates certificates for MQTTS (TLS), without them the server uses plain MQTT
     */
    constructor(adapter: ioBroker.Adapter, certificates?: ioBroker.Certificates) {
        super(adapter);
        this.secure = !!certificates;
        this.server = certificates
            ? createTlsServer({
                  key: certificates.key,
                  cert: certificates.cert,
                  ca: certificates.ca || undefined,
                  // a bit earlier than the limit for the login, so "tlsClientError" can tell the address
                  handshakeTimeout: LOGIN_TIMEOUT_MS - 1000,
              })
            : new Server();

        if (this.config.timeout === undefined) {
            this.config.timeout = 300;
        } else {
            this.config.timeout = parseInt(this.config.timeout as string, 10);
        }

        if (this.secure) {
            // E.g. a device without TLS (SetOption103 0) or one which rejects the certificate. It retries
            // every few seconds, so this is reported only once per hour
            this.server.on('tlsClientError', (err: Error, socket: TLSSocket) => {
                if (this.stopping) {
                    return;
                }
                const address = socket.remoteAddress || 'unknown address';
                this.warnLogin(
                    'tls',
                    address,
                    `TLS connection from ${address} failed: ${err.message}. The device must use TLS (Tasmota: SetOption103 1)`,
                );
                socket.destroy();
            });
        }

        this.server.on('connection', (socket: Socket) => {
            this.sockets.add(socket);
            socket.on('close', () => this.sockets.delete(socket));
            // with TLS this includes the time for the handshake
            this.waitForLogin(socket);
        });

        // With TLS, "connection" delivers the still encrypted socket, the MQTT stream is the one after the handshake
        this.server.on(this.secure ? 'secureConnection' : 'connection', (stream: Socket) => {
            const client: MQTTClient = mqtt(stream);
            // Store unique connection identifier
            client.__secret = `${Date.now()}_${Math.round(Math.random() * 10000)}`;
            this.checkLoginPacket(stream);

            // client connected
            client.on(
                'connect',
                async (options: {
                    clientId: string;
                    password?: string;
                    username?: string;
                    will?: MQTTPacket;
                }): Promise<void> => {
                    if (stream.destroyed || this.stopping) {
                        // refused or closed while the packet was read
                        return;
                    }
                    if (client.id !== undefined) {
                        // only one CONNECT is allowed for a connection [MQTT-3.1.0-2]
                        await this.clientClose(client, 'second CONNECT');
                        return;
                    }

                    // acknowledge the "connect" packet
                    client.id = options.clientId;
                    client.iobId = client.id.replace(FORBIDDEN_CHARS, '_');

                    if (this.config.user) {
                        if (options.password) {
                            options.password = options.password.toString();
                        }
                        if (this.config.user !== options.username || this.config.password !== options.password) {
                            this.warnAuthFailure(client.id);
                            // A connected device with the same ID stays connected. The socket is closed after the answer
                            // was sent, so the device can report the wrong password
                            client.connack({ returnCode: 4 }, () => client.destroy());
                            return;
                        }
                        // a later wrong password is reported at once again
                        delete this.repeatedWarnings[`auth ${this.shortenId(client.id)}`];
                    }

                    // a later TLS problem of this address is reported at once again
                    delete this.repeatedWarnings[`tls ${stream.remoteAddress}`];

                    client._accepted = true;
                    // with TLS, "stream" is the decrypted one with the same address and port
                    this.forgetLogin(this.getConnectionKey(stream));
                    this.mappingClients[client.iobId] = client.id;

                    // get possible an old client
                    const oldClient = this.clients[client.id];

                    if (oldClient) {
                        this.adapter.log.info(
                            `Client [${client.id}] reconnected. Old secret ${this.clients[client.id].__secret} ==> New secret ${client.__secret}`,
                        );
                        // need to destroy the old client

                        if (client.__secret !== this.clients[client.id].__secret) {
                            // it is another socket!!
                            // It was following situation:
                            // - old connection was active
                            // - new connection is on the same TCP
                            // Just forget him
                            // oldClient.destroy();
                        }
                    } else {
                        this.adapter.log.info(`Client [${client.id}] connected with secret ${client.__secret}`);
                    }

                    let sessionPresent = false;

                    if (!client.cleanSession && this.config.storeClientsTime !== 0) {
                        if (this.persistentSessions[client.id]) {
                            sessionPresent = true;
                            this.persistentSessions[client.id].lastSeen = Date.now();
                        } else {
                            this.persistentSessions[client.id] = {
                                _subsID: {},
                                _subs: {},
                                messages: [],
                                lastSeen: Date.now(),
                            };
                        }
                        client._messages = this.persistentSessions[client.id].messages;
                        this.persistentSessions[client.id].connected = true;
                    } else if (client.cleanSession && this.persistentSessions[client.id]) {
                        delete this.persistentSessions[client.id];
                    }
                    client._messages ||= [];

                    client.connack({ returnCode: 0, sessionPresent });
                    this.clients[client.id] = client;
                    await this.updateClients();

                    client._will = options.will;
                    this.createClient(client, () => {
                        if (this.persistentSessions[client.id]) {
                            client._subsID = this.persistentSessions[client.id]._subsID;
                            client._subs = this.persistentSessions[client.id]._subs;
                            if (this.persistentSessions[client.id].messages.length) {
                                // give to the client a little bit time
                                client._resendonStart = this.adapter.setTimeout(
                                    (clientId: string) => {
                                        client._resendonStart = null;
                                        this.resendMessages2Client(client, this.persistentSessions[clientId].messages);
                                    },
                                    100,
                                    client.id,
                                );
                            }
                        }
                    });
                },
            );

            // timeout idle streams after 5 minutes
            if (this.config.timeout) {
                stream.setTimeout((this.config.timeout as number) * 1000);
            }

            // connection error handling
            client.on('close', hadError => this.clientClose(client, hadError ? 'closed because of error' : 'closed'));
            client.on('error', e => this.clientClose(client, e));
            client.on('disconnect', () => this.clientClose(client, 'disconnected'));
            // stream timeout
            stream.on('timeout', () => this.clientClose(client, 'timeout'));

            client.on('publish', async (packet: MQTTPacket): Promise<void> => {
                if (!this.isActiveClient(client, 'publish', packet.messageId)) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                const packetStored = packet as MQTTPacketStored;

                if (packetStored.qos === 1) {
                    // send PUBACK to a client
                    client.puback({ messageId: packetStored.messageId });
                } else if (packet.qos === 2) {
                    const pack = client._messages?.find(e => e.messageId === packetStored.messageId);
                    if (pack) {
                        // duplicate message => ignore
                        this.adapter.log.warn(
                            `Client [${client.id}] ignored duplicate message with ID: ${packetStored.messageId}`,
                        );
                        return;
                    }
                    packetStored.ts = Date.now();
                    packetStored.cmd = 'pubrel';
                    packetStored.count = 0;
                    client._messages.push(packetStored);

                    client.pubrec({ messageId: packetStored.messageId });
                    return;
                }

                await this.receivedTopic(packetStored, client);
            });

            // response for QoS2
            client.on('pubrec', packet => {
                if (!this.isActiveClient(client, 'pubrec', packet.messageId)) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }

                let pos = null;
                // remove this message from queue
                client._messages?.forEach((e, i) => {
                    if (e.messageId === packet.messageId) {
                        pos = i;
                        return false;
                    }
                });
                if (pos !== null) {
                    client.pubrel({ messageId: packet.messageId });
                } else {
                    this.adapter.log.warn(
                        `Client [${client.id}] received pubrec on ${client.id} for unknown message ID: ${packet.messageId}`,
                    );
                }
            });

            // response for QoS2
            client.on('pubcomp', packet => {
                if (!this.isActiveClient(client, 'pubcomp', packet.messageId)) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }

                let pos = null;
                // remove this message from queue
                client._messages?.forEach((e, i) => {
                    if (e.messageId === packet.messageId) {
                        pos = i;
                        return false;
                    }
                });
                if (pos !== null) {
                    client._messages?.splice(pos, 1);
                } else {
                    this.adapter.log.warn(
                        `Client [${client.id}] received pubcomp for unknown message ID: ${packet.messageId}`,
                    );
                }
            });

            // response for QoS2
            client.on('pubrel', async (packet: MQTTPacket): Promise<void> => {
                if (!this.isActiveClient(client, 'pubrel', packet.messageId)) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }

                let pos = null;
                // remove this message from queue
                client._messages?.forEach((e, i) => {
                    if (e.messageId === packet.messageId) {
                        pos = i;
                        return false;
                    }
                });

                if (pos !== null) {
                    client.pubcomp({ messageId: packet.messageId });

                    await this.receivedTopic(client._messages[pos], client);
                    client._messages?.splice(pos, 1);
                } else {
                    this.adapter.log.warn(
                        `Client [${client.id}] received pubrel on ${client.id} for unknown messageId ${packet.messageId}`,
                    );
                }
            });

            // response for QoS1
            client.on('puback', (packet: MQTTPacket): void => {
                if (!this.isActiveClient(client, 'puback', packet.messageId)) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }

                // remove this message from queue
                let pos = null;
                // remove this message from queue
                client._messages?.forEach((e, i) => {
                    if (e.messageId === packet.messageId) {
                        pos = i;
                        return false;
                    }
                });

                if (pos !== null) {
                    this.adapter.log.debug(
                        `Client [${client.id}] received puback for ${client.id} message ID: ${packet.messageId}`,
                    );
                    client._messages?.splice(pos, 1);
                } else {
                    this.adapter.log.warn(
                        `Client [${client.id}] received puback for unknown message ID: ${packet.messageId}`,
                    );
                }
            });

            client.on('unsubscribe', (packet: MQTTPacket): void => {
                if (!this.isActiveClient(client, 'unsubscribe', packet.messageId)) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }

                client.unsuback({ messageId: packet.messageId });
            });

            client.on('subscribe', (packet: { subscriptions: { qos: 0 | 1 | 2 }[]; messageId: number }): void => {
                if (!this.isActiveClient(client, 'subscribe', packet.messageId)) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }

                // just confirm the request.
                // we expect subscribe for 'cmnd.sonoff.#'
                const granted = packet.subscriptions.map(subs => subs.qos);

                client.suback({ granted: granted, messageId: packet.messageId });
            });

            client.on('pingreq', (/*packet*/) => {
                if (!this.isActiveClient(client, 'pingreq')) {
                    return;
                }

                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }

                this.adapter.log.debug(`Client [${client.id}] pingreq`);
                client.pingresp();
            });
        });

        this.server.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code !== 'EADDRINUSE') {
                this.adapter.log.error(`Can not start Server ${err}`);
                return;
            }
            // js-controller 8 knows which instance registered the port
            void findPortHolders(this.adapter, this.config.port as number).then(holders =>
                this.adapter.log.error(
                    `Can not start Server ${err}${holders.length ? `: the port is used by ${holders.join(', ')}` : ''}`,
                ),
            );
        });

        this.config.port = parseInt(this.config.port as string, 10) || 1883;

        this.config.retransmitInterval = this.config.retransmitInterval || 2000;
        this.config.retransmitCount = this.config.retransmitCount || 10;
        this.config.storeClientsTime =
            this.config.storeClientsTime === undefined
                ? 1440
                : parseInt(this.config.storeClientsTime as string, 10) || 0;

        // to start
        this.server.listen(this.config.port, this.config.bind, () => {
            this.adapter.log.info(
                `Starting MQTT ${this.secure ? 'secure (TLS) ' : ''}${this.config.user ? 'authenticated ' : ''}server on port ${this.config.port}`,
            );
            // only after the port was really opened
            void registerTcpPort(this.adapter, this.config.port as number, this.config.bind);
            // info.connection is filled with the list of the connected clients
            this.updateClients().catch(err => this.adapter.log.error(`Cannot update clients: ${err}`));

            this.resendTimer = this.adapter.setInterval(
                () => !this.resending && this.checkResends(),
                this.config.retransmitInterval || 2000,
            );
        });
    }

    /**
     * Checks if a packet of the client may be processed: it must have logged in, and no newer connection with the
     * same client ID may exist. The connection of a client which did not start with CONNECT, or which sends a packet
     * without the required message ID, is closed
     *
     * @param client the client which sent the packet
     * @param type type of the packet for the log
     * @param messageId message ID of the packet
     */
    private isActiveClient(client: MQTTClient, type: string, messageId?: number): boolean {
        if (!client._accepted) {
            // The first packet must be CONNECT [MQTT-3.1.0-1], and nothing may be processed after a refused one
            // [MQTT-3.1.4-5]. A refused client is closed as soon as the answer was sent
            if (client.id === undefined) {
                client.destroy();
            }
            return false;
        }
        if (client._closing) {
            return false;
        }
        const actual = this.clients[client.id];
        if (!actual || client.__secret !== actual.__secret) {
            if (actual && !this.config.ignorePings) {
                this.adapter.log.warn(
                    `Old client ${client.id} with secret ${client.__secret} sends ${type}. Ignore! Actual secret is ${actual.__secret}`,
                );
            }
            return false;
        }
        // -1 if the packet is too short for the ID it needs: the answer would throw and stop the adapter
        if (messageId !== undefined && messageId < 0) {
            void this.clientClose(client, `${type} without message ID`);
            return false;
        }
        return true;
    }

    private getConnectionKey(socket: Socket): string {
        return `${socket.remoteAddress} port ${socket.remotePort}`;
    }

    /**
     * Limits the time and the number of the connections without a login
     *
     * @param socket the new connection, with TLS the encrypted one
     */
    private waitForLogin(socket: Socket): void {
        if (this.stopping) {
            socket.destroy();
            return;
        }
        const address = socket.remoteAddress;
        if (!address) {
            // The client is already gone. The socket closes by itself after the received data was read
            return;
        }
        const key = this.getConnectionKey(socket);
        const previous = this.pendingLogins.get(key);
        if (previous) {
            // the client can only use the same port again if this connection does not exist anymore
            this.refuseConnection(key, previous.socket, 'replaced by a new one');
        }
        if (this.pendingLogins.size >= MAX_PENDING_LOGINS) {
            this.closeWaitingConnection();
        }

        this.pendingLogins.set(key, {
            socket,
            address,
            timer: this.adapter.setTimeout(
                () => this.refuseConnection(key, socket, `no login within ${LOGIN_TIMEOUT_MS / 1000} seconds`),
                LOGIN_TIMEOUT_MS,
            ),
        });
        socket.on('close', () => this.pendingLogins.get(key)?.socket === socket && this.forgetLogin(key));
    }

    /**
     * Too many connections wait for their login: closes the oldest one of the address with the most of them. So a
     * single client which opens a lot of connections does not take the place of the devices
     */
    private closeWaitingConnection(): void {
        const counts = new Map<string, number>();
        let most = '';
        for (const { address } of this.pendingLogins.values()) {
            counts.set(address, (counts.get(address) || 0) + 1);
            if (counts.get(address)! > (counts.get(most) || 0)) {
                most = address;
            }
        }
        this.warnRepeated(
            'logins',
            `More than ${MAX_PENDING_LOGINS} connections wait for their login, ${counts.get(most)} of them from ${most}. The oldest ones are closed`,
        );
        for (const [key, { address, socket }] of this.pendingLogins) {
            if (address === most) {
                this.refuseConnection(key, socket, 'too many connections without login');
                return;
            }
        }
    }

    private forgetLogin(key: string): void {
        this.adapter.clearTimeout(this.pendingLogins.get(key)?.timer);
        this.pendingLogins.delete(key);
    }

    private refuseConnection(key: string, socket: Socket, reason: string): void {
        this.adapter.log.debug(`Connection from ${key} closed: ${reason}`);
        this.forgetLogin(key);
        socket.destroy();
    }

    /**
     * Checks the type, the size and the number of parts of the first packet. The type and the size are in its first
     * bytes. The parser would collect the data of any packet up to 256 MB
     *
     * @param stream the new connection, with TLS the decrypted one
     */
    private checkLoginPacket(stream: Socket): void {
        const key = this.getConnectionKey(stream);
        // type of the packet and up to 4 bytes with the length of the rest: 7 bits per byte, the highest bit tells
        // that there is one more
        const header: number[] = [];
        let size = Infinity;
        let received = 0;
        let parts = 0;
        // This listener is added before the one of the parser, so it gets the data first
        const onData = (chunk: Buffer): void => {
            for (const byte of chunk) {
                if (size !== Infinity) {
                    break;
                }
                header.push(byte);
                if (header.length === 5 || (header.length > 1 && byte < 0x80)) {
                    size = header.slice(1).reduce((sum, value, i) => sum + (value & 0x7f) * 128 ** i, 0);
                }
            }
            received += chunk.length;
            parts++;

            const isComplete = received >= header.length + size;
            let reason = '';
            if (header[0] >> 4 !== CONNECT) {
                reason = 'the first packet is not a login';
            } else if (size !== Infinity && size > MAX_LOGIN_SIZE) {
                reason = 'the login packet is too large';
            } else if (!isComplete && parts >= MAX_LOGIN_PARTS) {
                reason = 'the login packet has too many parts';
            }
            if (reason) {
                this.refuseConnection(key, stream, reason);
            }
            if (reason || isComplete) {
                stream.off('data', onData);
            }
        };
        stream.on('data', onData);
    }

    /** The client ID for the log and the warnings */
    private shortenId(clientId: string): string {
        return clientId.length > MAX_LOGGED_ID_LENGTH ? `${clientId.slice(0, MAX_LOGGED_ID_LENGTH)}...` : clientId;
    }

    /**
     * Warns about a client with a wrong user or password. A device retries every few seconds, so the
     * warning is repeated only once per hour with the number of attempts, the other attempts are
     * logged as debug (#548)
     */
    private warnAuthFailure(clientId: string): void {
        const id = this.shortenId(clientId);
        this.warnLogin('auth', id, `Client [${id}] has invalid password or username`);
    }

    /**
     * Warns once per hour about every client whose login has failed. Many different ones share one warning, so they
     * cannot fill the log and the memory
     *
     * @param type "auth" or "tls"
     * @param id client ID or address
     * @param text the warning
     */
    private warnLogin(type: 'auth' | 'tls', id: string, text: string): void {
        let key = `${type} ${id}`;
        const now = Date.now();
        const warned = Object.entries(this.repeatedWarnings).filter(
            ([k, { lastWarning }]) => k.startsWith(`${type} `) && now - lastWarning < WARN_INTERVAL,
        );
        if (!this.repeatedWarnings[key] && warned.length >= MAX_LOGIN_WARNINGS) {
            key = type;
            text = `More than ${MAX_LOGIN_WARNINGS} different clients could not log in. The last one: ${text}`;
        }
        this.warnRepeated(key, text);
    }

    async destroy(): Promise<void> {
        this.stopping = true;
        if (this.resendTimer) {
            this.adapter.clearInterval(this.resendTimer);
            this.resendTimer = null;
        }

        if (this.server) {
            // to release all resources. No new connections from now on, but it is closed only after the last one is gone
            const closed = new Promise<void>(resolve => this.server.close(() => resolve()));

            const clients = Object.values(this.clients);
            for (const client of clients) {
                // nothing may be processed anymore, and the end of the connection is not an event of the device
                client._closing = true;
                delete this.clients[client.id];
            }
            // The devices stay connected on their own, and the instance would be killed after the stop timeout. Before the
            // states are written, so that nobody can log in meanwhile
            this.sockets.forEach(socket => socket.destroy());

            for (const client of clients) {
                await this.setAlive(client.iobId, false);
            }
            await this.adapter.setStateAsync('info.connection', '', true);

            await closed;
        }
    }

    protected async receivedTopic(packet: MQTTPacket, client: MQTTClient): Promise<void> {
        await super.receivedTopic(packet, client);

        // Tasmota sends INFO1 - INFO3 only while booting, so the adapter does not know the MAC
        // address, the IP address or the firmware version of a device which is already running.
        // Ask for them once per connection, the answers are processed as STATUS5 and STATUS2
        if (!client._infoRequested) {
            const parts = packet.topic.split('/');
            if ((parts[0] === 'tele' || parts[0] === 'stat') && parts.length > 2) {
                client._infoRequested = true;
                const topic = `cmnd/${parts.slice(1, -1).join('/')}/Status`;
                this.sendState2Client(client, topic, 5, this.config.defaultQoS);
                this.sendState2Client(client, topic, 2, this.config.defaultQoS);
                // Texts for OFF and ON, e.g. a German firmware sends "AUS"/"AN"
                const prefix = `cmnd/${parts.slice(1, -1).join('/')}`;
                this.sendState2Client(client, `${prefix}/StateText1`, '', this.config.defaultQoS);
                this.sendState2Client(client, `${prefix}/StateText2`, '', this.config.defaultQoS);
            }
        }
    }

    protected sendState2Client(
        client: MQTTClient,
        topic: string,
        state: ioBroker.StateValue,
        qos: 0 | 1 | 2,
        retain?: boolean,
        cb?: () => void,
    ): void {
        this.adapter.log.debug(`Send to "${client.id}": ${topic} = ${state}`);
        client.publish(
            {
                topic,
                payload: state === null ? 'null' : state.toString(),
                qos,
                retain,
                messageId: this.messageId++,
            },
            cb,
        );
        this.messageId &= 0xffffffff;
    }

    private resendMessages2Client(client: MQTTClient, messages: MQTTPacketStored[], i?: number): void {
        i = i || 0;
        if (messages && i < messages.length) {
            try {
                messages[i].ts = Date.now();
                messages[i].count++;
                this.adapter.log.debug(
                    `Client [${client.id}] resend messages on connect: ${messages[i].topic} = ${messages[i].payload.toString()}`,
                );
                if (messages[i].cmd === 'publish') {
                    client.publish(messages[i]);
                }
            } catch (e) {
                this.adapter.log.warn(`Client [${client.id}] cannot resend message: ${e}`);
            }

            if (this.config.sendInterval) {
                this.adapter.setTimeout(
                    () => this.resendMessages2Client(client, messages, i + 1),
                    this.config.sendInterval,
                );
            } else {
                setImmediate(() => this.resendMessages2Client(client, messages, i + 1));
            }
        }
    }

    private async clientClose(client: MQTTClient, reason: string): Promise<void> {
        if (!client) {
            return;
        }
        if (!client._accepted) {
            // the ID of a client which did not log in can belong to a connected device
            client.destroy();
            return;
        }
        // nothing may be processed anymore while the states are written
        client._closing = true;

        if (client._resendonStart) {
            this.adapter.clearTimeout(client._resendonStart);
            client._resendonStart = null;
        }

        try {
            const actual = this.clients[client.id];
            if (actual && client.__secret === actual.__secret) {
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].connected = false;
                }
                // Remove synchronously before awaiting DB writes so a reconnect during the await
                // cannot have its new entry deleted by this closing socket (#676).
                delete this.clients[client.id];
                this.adapter.log.info(`Client [${client.id}] connection closed: ${reason}`);
                await this.updateAlive(client, false);
                await this.updateClients();
                if (client._will && !this.clients[client.id]) {
                    await this.receivedTopic(client._will, client);
                }
            }
            client.destroy();
        } catch (e) {
            this.adapter.log.warn(`Client [${client.id}] cannot close client: ${e}`);
        }
    }

    private checkResends(): void {
        const now = Date.now();
        this.resending = true;
        for (const clientId in this.clients) {
            if (Object.prototype.hasOwnProperty.call(this.clients, clientId) && this.clients[clientId]?._messages) {
                for (let m = this.clients[clientId]._messages.length - 1; m >= 0; m--) {
                    const message = this.clients[clientId]._messages[m];
                    if (now - message.ts >= this.config.retransmitInterval) {
                        if (message.count > this.config.retransmitCount) {
                            this.adapter.log.warn(
                                `Client [${clientId}] message ${message.messageId} deleted after ${message.count} retries`,
                            );
                            this.clients[clientId]._messages.splice(m, 1);
                            continue;
                        }

                        // resend this message
                        message.count++;
                        message.ts = now;
                        try {
                            this.adapter.log.debug(
                                `Client [${clientId}] resend message topic: ${message.topic}, payload: ${message.payload.toString()}`,
                            );
                            if (message.cmd === 'publish') {
                                this.clients[clientId].publish(message);
                            }
                        } catch (e) {
                            this.adapter.log.warn(`Client [${clientId}] cannot publish message: ${e}`);
                        }

                        if (this.config.sendInterval) {
                            this.adapter.setTimeout(() => this.checkResends(), this.config.sendInterval);
                        } else {
                            setImmediate(() => this.checkResends());
                        }
                        return;
                    }
                }
            }
        }

        // delete old sessions
        if (this.config.storeClientsTime !== -1) {
            for (const id in this.persistentSessions) {
                if (Object.prototype.hasOwnProperty.call(this.persistentSessions, id)) {
                    if (now - this.persistentSessions[id].lastSeen > (this.config.storeClientsTime as number) * 60000) {
                        delete this.persistentSessions[id];
                    }
                }
            }
        }

        this.resending = false;
    }
}
