"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.findShortenedStates = findShortenedStates;
const datapoints_1 = __importStar(require("./datapoints"));
/** Keys of the data points which contain "_", grouped by their last part */
function getKeysByLastPart() {
    const keys = {};
    for (const key of Object.keys(datapoints_1.default)) {
        const pos = key.lastIndexOf('_');
        if (pos > 0) {
            const lastPart = key.substring(pos + 1);
            keys[lastPart] ||= [];
            keys[lastPart].push(key);
        }
    }
    return keys;
}
/**
 * The versions 3.3.x created the states inside a group with a shortened name (issue #489):
 * only the last part of the key of the data point was used, so "SML_Total_in" was created
 * as "SML_in". Such states are not updated anymore after the correction.
 *
 * They are only reported and never deleted, because they can still contain the history of the user.
 */
async function findShortenedStates(adapter) {
    const keysByLastPart = getKeysByLastPart();
    const objects = await adapter.getForeignObjectsAsync(`${adapter.namespace}.*`, 'state');
    const found = [];
    for (const [id, obj] of Object.entries(objects)) {
        const dot = id.lastIndexOf('.');
        const name = id.substring(dot + 1);
        const underscore = name.lastIndexOf('_');
        if (underscore < 1) {
            continue;
        }
        const path = name.substring(0, underscore);
        const lastPart = name.substring(underscore + 1);
        // "SML_Volt" is simply the data point "Volt" in the group "SML"
        if (datapoints_1.default[lastPart]) {
            continue;
        }
        for (const key of keysByLastPart[lastPart] || []) {
            // "SML_Total_in" already contains the complete key of the data point
            if (name.endsWith(`_${key}`)) {
                continue;
            }
            // "VEML6075_UvIndex" in the group "VEML6075" is correct, the path is removed there
            if (key.startsWith(`${path}_`)) {
                continue;
            }
            const definition = datapoints_1.default[key];
            const common = obj.common;
            const expected = `${id.substring(0, dot)}.${path}_${key}`;
            // A shortened state is not updated anymore, so it can still have the role of an older version. The roles of
            // the automatically created states say nothing: "Wind_Direction" is not a shortened "Shutter1_Direction"
            const roles = [
                definition.role,
                ...(datapoints_1.legacyRoles[key] || []).filter(role => role !== 'state' && !datapoints_1.autoLegacyRoles.includes(role)),
            ];
            // Either the state with the correct name exists already, or the state was created
            // from exactly this data point - otherwise it is a state of the device itself
            if (objects[expected] ||
                (common.type === definition.type && roles.includes(common.role) && common.unit === definition.unit)) {
                found.push({ id, expected });
                break;
            }
        }
    }
    return found;
}
//# sourceMappingURL=checkStates.js.map