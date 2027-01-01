import type { SonoffAdapterConfig } from '../types';

/** The parent IDs between an instance namespace and one of its objects, from top to bottom. */
function parentIds(namespace: string, id: string): string[] {
    const prefix = `${namespace}.`;
    if (!id.startsWith(prefix)) {
        return [];
    }
    const parts = id.slice(prefix.length).split('.');
    if (parts.some(part => !part)) {
        return [];
    }
    return parts.slice(0, -1).map((_, index) => `${prefix}${parts.slice(0, index + 1).join('.')}`);
}

/**
 * With "Create object tree" a folder above existing states changes how other adapters see these states: ioBroker.devices
 * reads the settings of a tile from the parent if there is one, so enabled tiles disappear, and matter searches the
 * whole folder for the brightness of a dimmer. So such a folder is only created together with its first state: for new
 * devices and after "Delete and recreate all data points". INFO is always created, its states are rarely used there.
 */
function isCreatedAlways(adapter: ioBroker.Adapter, root: string, parent: string): boolean {
    return !(adapter.config as SonoffAdapterConfig).OBJ_TREE || `${parent}.`.startsWith(`${root}.INFO.`);
}

async function hasStates(adapter: ioBroker.Adapter, parent: string, id: string): Promise<boolean> {
    // mostly the state itself exists, this saves the search
    return (
        !!(await adapter.getForeignObjectAsync(id)) ||
        Object.keys(await adapter.getForeignObjectsAsync(`${parent}.*`, 'state')).length > 0
    );
}

/**
 * MQTT telegrams can generate arbitrarily nested state IDs. Create only the missing intermediate
 * folders before storing a state; an existing object (even an incompatible legacy state) is never
 * overwritten or converted. Folders are structural groups, not devices in the device manager.
 */
export async function ensureParentFolders(
    adapter: ioBroker.Adapter,
    root: string,
    id: string,
    known: Set<string>,
): Promise<void> {
    for (const parent of parentIds(root, id)) {
        if (!known.has(parent)) {
            if (isCreatedAlways(adapter, root, parent) || !(await hasStates(adapter, parent, id))) {
                await adapter.setForeignObjectNotExistsAsync(parent, {
                    type: 'folder',
                    // Without a name, else the device lists of vis-2, iot and matter show "STATE" instead of the name
                    // of the state, which contains the name of the device
                    common: { name: '' },
                    native: {},
                });
            }
            known.add(parent);
        }
    }
}

/**
 * Also repair retained object trees at startup, including devices which no longer send telemetry.
 * Only consider paths under an existing root object. Device IDs may themselves contain dots, so
 * find the actual device channel before deciding which intermediate folders are missing. Never
 * invent a device root (or its prefixes): createClient owns the root and its client metadata.
 */
export async function repairMissingParentFolders(adapter: ioBroker.Adapter): Promise<void> {
    const objects = await adapter.getAdapterObjectsAsync();
    const known = new Set(Object.keys(objects));
    for (const id of Object.keys(objects)) {
        const parents = parentIds(adapter.namespace, id);
        // Only above states: the level between the devices "house" and "house.kitchen.lamp" is no folder of a device
        if (!parents.length || objects[id].type !== 'state') {
            continue;
        }
        const root =
            parents.findLast(parent => {
                const object = objects[parent];
                return object?.type === 'channel' && typeof object.native?.clientId === 'string';
            }) || (objects[parents[0]] ? parents[0] : undefined);
        if (!root) {
            continue;
        }
        try {
            await ensureParentFolders(adapter, root, id, known);
        } catch (err) {
            adapter.log.warn(`Cannot restore parent folders of "${id}": ${(err as Error).message}`);
        }
    }
}
