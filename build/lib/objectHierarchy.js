"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensureParentFolders = ensureParentFolders;
exports.repairMissingParentFolders = repairMissingParentFolders;
/** The parent IDs between an instance namespace and one of its objects, from top to bottom. */
function parentIds(namespace, id) {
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
 * MQTT telegrams can generate arbitrarily nested state IDs. Create only the missing intermediate
 * folders before storing a state; an existing object (even an incompatible legacy state) is never
 * overwritten or converted. Folders are structural groups, not devices in the device manager.
 */
async function ensureParentFolders(adapter, root, id, known) {
    for (const parent of parentIds(root, id)) {
        if (!known.has(parent)) {
            await adapter.setForeignObjectNotExistsAsync(parent, {
                type: 'folder',
                common: { name: parent.slice(parent.lastIndexOf('.') + 1) },
                native: {},
            });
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
async function repairMissingParentFolders(adapter) {
    const objects = await adapter.getAdapterObjectsAsync();
    const known = new Set(Object.keys(objects));
    for (const id of Object.keys(objects)) {
        const parents = parentIds(adapter.namespace, id);
        if (!parents.length) {
            continue;
        }
        const root = parents.findLast(parent => {
            const object = objects[parent];
            return object?.type === 'channel' && typeof object.native?.clientId === 'string';
        }) || (objects[parents[0]] ? parents[0] : undefined);
        if (!root) {
            continue;
        }
        try {
            await ensureParentFolders(adapter, root, id, known);
        }
        catch (err) {
            adapter.log.warn(`Cannot restore parent folders of "${id}": ${err.message}`);
        }
    }
}
//# sourceMappingURL=objectHierarchy.js.map