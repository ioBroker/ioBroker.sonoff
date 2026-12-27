"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.showHiddenStates = showHiddenStates;
/** The internal states of an instance, relative to its namespace. They are created with `common.expert` */
const INTERNAL_STATES = ['info.connection', 'info.deviceManager'];
/**
 * Removes `common.expert` from all states of the instance except the internal ones, so that admin shows them without
 * the expert mode.
 *
 * Version 5.5.0 set it for every state the type-detector does not use for a device. That hid most states of a device
 * from the users, e.g. all of `INFO` or three of four relays (#670).
 *
 * @param adapter the adapter
 * @param states the objects of all states of the instance
 * @param isStopped returns true as soon as the adapter is being stopped
 */
async function showHiddenStates(adapter, states, isStopped) {
    const internal = INTERNAL_STATES.map(id => `${adapter.namespace}.${id}`);
    let shown = 0;
    for (const { _id: id, common } of states) {
        if (!common?.expert || internal.includes(id)) {
            continue;
        }
        if (isStopped()) {
            return;
        }
        try {
            // read again, because the user can have changed or deleted it in the meantime
            const obj = await adapter.getForeignObjectAsync(id);
            if (obj?.common?.expert) {
                // extendObject cannot remove an attribute
                delete obj.common.expert;
                await adapter.setForeignObjectAsync(id, obj);
                shown++;
            }
        }
        catch (e) {
            adapter.log.warn(`Cannot remove the expert flag of ${id}: ${e.message}`);
        }
    }
    if (shown) {
        adapter.log.info(`${shown} state(s) are visible without the expert mode again`);
    }
}
//# sourceMappingURL=expertFlags.js.map