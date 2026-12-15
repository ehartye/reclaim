import { normalizeRoots } from "./project-discovery.mjs";
import { getRoutineDefinition } from "./routine-policies.mjs";
import { ROUTINE_MAXIMUM_BYTES } from "../shared/routines.ts";

const keys = new Set([
  "routineId",
  "policyVersion",
  "minimumBytes",
  "minimumAgeDays",
  "roots",
]);
export const AGE_HINT_ADAPTATION_NOTICE =
  "Age hints no longer filter folders or block eligible cleanup; saved settings were adapted in memory until you save this preset.";
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export function defaultRoutinePreset(routineId, roots = []) {
  const definition = getRoutineDefinition(routineId);
  return {
    routineId,
    policyVersion: definition.policyVersion,
    ...definition.defaults,
    roots: definition.scope === "project" ? normalizeRoots(roots) : [],
  };
}
function validateRoutinePresetFields(
  preset,
  definition,
  expectedPolicyVersion = definition.policyVersion,
) {
  if (preset.policyVersion !== expectedPolicyVersion)
    throw new Error(
      "Routine policy changed. Review and save the preset again.",
    );
  if (
    !Number.isSafeInteger(preset.minimumBytes) ||
    preset.minimumBytes < 0 ||
    preset.minimumBytes > ROUTINE_MAXIMUM_BYTES
  )
    throw new Error("Enter a valid minimum size in bytes.");
  if (
    preset.minimumAgeDays !== null &&
    (!Number.isSafeInteger(preset.minimumAgeDays) ||
      preset.minimumAgeDays < 0 ||
      preset.minimumAgeDays > 36500)
  )
    throw new Error("Use an age hint from 0 to 36500 days, or turn it off.");
  if (preset.minimumAgeDays !== null && !definition.supportsAgeHint)
    throw new Error(
      "This managed routine does not support an age eligibility filter.",
    );
  if (
    definition.scope !== "project" &&
    (!Array.isArray(preset.roots) || preset.roots.length)
  )
    throw new Error(
      "Managed cache locations must be resolved by their owner, not submitted as project roots.",
    );
  return {
    routineId: definition.id,
    policyVersion: expectedPolicyVersion,
    minimumBytes: preset.minimumBytes,
    minimumAgeDays: preset.minimumAgeDays,
    roots: normalizeRoots(preset.roots),
  };
}
export function validateRoutinePreset(input, { roots = [] } = {}) {
  if (!object(input) || Object.keys(input).some((key) => !keys.has(key)))
    throw new Error(
      "Use only routine parameters; paths, commands and executable arguments are not accepted.",
    );
  const definition = getRoutineDefinition(input.routineId);
  const preset = { ...defaultRoutinePreset(definition.id, roots), ...input };
  return validateRoutinePresetFields(preset, definition, definition.policyVersion);
}
function validateLegacyV1Preset(input, definition) {
  if (!object(input) || Object.keys(input).some((key) => !keys.has(key)))
    throw new Error(
      "Use only routine parameters; paths, commands and executable arguments are not accepted.",
    );
  const preset = {
    ...defaultRoutinePreset(definition.id),
    policyVersion: 1,
    ...input,
  };
  return validateRoutinePresetFields(preset, definition, 1);
}
// Load only the dedicated routine state, never legacy planner age/MiB settings.
// Rejected known parameters survive for display/correction, but cannot run.
export function loadRoutinePresets(stored) {
  if (stored === undefined || stored === null)
    return {
      schemaVersion: 1,
      presets: {},
      invalidPresets: {},
      presetNotices: {},
      rawPresets: {},
    };
  if (
    !object(stored) ||
    stored.schemaVersion !== 1 ||
    !object(stored.presets) ||
    (stored.invalidPresets !== undefined && !object(stored.invalidPresets))
  )
    throw new Error(
      "Unsupported routine preset state. Preserve it before migrating.",
    );
  const state = {
    schemaVersion: 1,
    presets: {},
    invalidPresets: {},
    presetNotices: {},
    rawPresets: {},
  };
  const entries = { ...stored.invalidPresets, ...stored.presets };
  for (const [id, raw] of Object.entries(entries)) {
    const parameters =
      object(raw) && object(raw.parameters) ? raw.parameters : raw;
    try {
      if (!Object.hasOwn(stored.presets, id))
        throw new Error(
          typeof raw?.error === "string"
            ? raw.error.slice(0, 1000)
            : "Review and save this invalid preset again.",
        );
      if (!object(parameters) || parameters.routineId !== id)
        throw new Error("Stored routine identity does not match its key.");
      const definition = getRoutineDefinition(id);
      if (
        definition.supportsAgeHint &&
        definition.policyVersion === 2 &&
        parameters.policyVersion === 1
      ) {
        const v1 = validateLegacyV1Preset(parameters, definition);
        state.presets[id] = validateRoutinePreset({
          ...v1,
          policyVersion: 2,
        });
        state.rawPresets[id] = structuredClone(raw);
        state.presetNotices[id] = AGE_HINT_ADAPTATION_NOTICE;
      } else {
        state.presets[id] = validateRoutinePreset(parameters);
        const rawCandidate =
          object(stored.rawPresets) && Object.hasOwn(stored.rawPresets, id)
            ? stored.rawPresets[id]
            : raw;
        const rawParams =
          object(rawCandidate) && object(rawCandidate.parameters)
            ? rawCandidate.parameters
            : rawCandidate;
        if (
          definition.supportsAgeHint &&
          definition.policyVersion === 2 &&
          object(rawParams) &&
          rawParams.routineId === id &&
          rawParams.policyVersion === 1
        ) {
          try {
            validateLegacyV1Preset(rawParams, definition);
            state.rawPresets[id] = structuredClone(rawCandidate);
            state.presetNotices[id] = AGE_HINT_ADAPTATION_NOTICE;
          } catch {
            state.rawPresets[id] = structuredClone(raw);
          }
        } else {
          state.rawPresets[id] = structuredClone(raw);
        }
      }
    } catch (error) {
      const retained = {};
      if (object(parameters))
        for (const key of keys)
          if (Object.hasOwn(parameters, key)) retained[key] = parameters[key];
      Object.defineProperty(state.invalidPresets, id, {
        value: { parameters: retained, error: error.message },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return state;
}
export function saveRoutinePreset(state, input, defaults) {
  const loaded = loadRoutinePresets(state);
  const preset = validateRoutinePreset(input, defaults);
  return {
    schemaVersion: loaded.schemaVersion,
    presets: { ...loaded.presets, [preset.routineId]: preset },
    rawPresets: {
      ...loaded.rawPresets,
      [preset.routineId]: structuredClone(preset),
    },
    presetNotices: Object.fromEntries(
      Object.entries(loaded.presetNotices).filter(
        ([id]) => id !== preset.routineId,
      ),
    ),
    invalidPresets: Object.fromEntries(
      Object.entries(loaded.invalidPresets).filter(
        ([id]) => id !== preset.routineId,
      ),
    ),
  };
}
