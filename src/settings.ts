import { DEFAULT_CAMERA_FOV, defaultPostEffectSettings } from './schemas/defaults';
import { migrateV2toV3 } from './schemas/migrate-v3';
import type { MigrationInputs, SceneBounds } from './schemas/migrate-v3';
import type { ExperienceSettings as V1, AnimTrack as AnimTrackV1 } from './schemas/v1';
import { validateV1 } from './schemas/v1';
import type { ExperienceSettings as V2, AnimTrack as AnimTrackV2 } from './schemas/v2';
import { validateV2 } from './schemas/v2';
import type { ExperienceSettingsV3 as V3 } from './schemas/v3';
import { validateV3 } from './schemas/v3';
import { validateLimitsV1, validateLimitsV2 } from './schemas/validate-limits';
import { assertObject } from './schemas/validate-utils';

const migrateV1 = (input: V1): V1 => {
    // Copy first: callers own the object they pass in, and an API consumer holding a
    // reference should not see it rewritten underneath them.
    const settings: V1 = structuredClone(input);

    if (settings.animTracks) {
        settings.animTracks?.forEach((track: AnimTrackV1) => {
            // some early settings did not have frameRate set on anim tracks
            if (!track.frameRate) {
                const defaultFrameRate = 30;

                track.frameRate = defaultFrameRate;
                const times = track.keyframes.times;
                for (let i = 0; i < times.length; i++) {
                    times[i] *= defaultFrameRate;
                }
            }

            // smoothness property added in v1.4.0
            // eslint-disable-next-line no-prototype-builtins -- preserve property lookup semantics
            if (!track.hasOwnProperty('smoothness')) {
                track.smoothness = 0;
            }
        });
    } else {
        // some scenes were published without animTracks
        settings.animTracks = [];
    }

    return settings;
};

const migrateAnimTrackV2 = (animTrackV1: AnimTrackV1, fov: number): AnimTrackV2 => {
    return {
        name: animTrackV1.name,
        duration: animTrackV1.duration,
        frameRate: animTrackV1.frameRate,
        loopMode: animTrackV1.loopMode,
        interpolation: animTrackV1.interpolation,
        smoothness: animTrackV1.smoothness,
        keyframes: {
            times: animTrackV1.keyframes.times,
            values: {
                position: animTrackV1.keyframes.values.position,
                target: animTrackV1.keyframes.values.target,
                fov: new Array(animTrackV1.keyframes.times.length).fill(fov)
            }
        }
    };
};

const migrateV2 = (v1: V1): V2 => {
    return {
        version: 2,
        // Not the shared default ('linear'): tonemapping applies unconditionally, so changing
        // it here would alter how existing v1 content renders.
        tonemapping: 'none',
        highPrecisionRendering: false,
        background: {
            color: (v1.background.color as [number, number, number]) || [0, 0, 0]
        },
        // Shared defaults rather than a private copy, so a migrated document lands inside the
        // authoring bounds and `validateSettings(v1, { limits: true })` reports the caller's
        // data instead of values invented here. Every effect is `enabled: false`, so which
        // numbers they carry is inert.
        postEffectSettings: defaultPostEffectSettings(),
        animTracks: v1.animTracks.map((animTrackV1: AnimTrackV1) => {
            return migrateAnimTrackV2(animTrackV1, v1.camera.fov || DEFAULT_CAMERA_FOV);
        }),
        cameras:
            v1.camera.position && v1.camera.target
                ? [
                      {
                          initial: {
                              position: v1.camera.position as [number, number, number],
                              target: v1.camera.target as [number, number, number],
                              fov: v1.camera.fov || DEFAULT_CAMERA_FOV
                          }
                      }
                  ]
                : [],
        annotations: [],
        startMode: v1.camera.startAnim === 'animTrack' ? 'animTrack' : 'default'
    };
};

/**
 * Migrate settings of any supported version to the latest schema, v3.
 *
 * Assumes valid input — call {@link validateSettings} first if the source is untrusted. Does
 * not mutate the object passed in. A v3 document is returned as it is.
 *
 * @param settings - Parsed contents of a settings file.
 * @param inputs - What migrating a v1 or v2 document needs besides the document: the asset urls
 * the bootstrap passed the viewer, and an animated GSAF sequence's duration. Ignored for v3.
 * @returns The settings at the latest version.
 * @throws If the version is not supported.
 */
const importSettings = (settings: unknown, inputs: MigrationInputs = {}): V3 => {
    const version = (settings as { version?: unknown }).version;
    if (version === undefined) {
        // v1 -> v2 -> v3
        return migrateV2toV3(migrateV2(migrateV1(settings as V1)), inputs);
    }
    if (version === 2) {
        return migrateV2toV3(settings as V2, inputs);
    }
    if (version === 3) {
        return settings as V3;
    }
    throw new Error(`Unsupported experience settings version: ${version}`);
};

/** Options for {@link validateSettings}. */
type ValidateOptions = {
    /**
     * Also check the exported authoring bounds. Off by default: those bounds are stricter
     * than what the viewer will render, and some settings in the wild fail them. Producers
     * writing new settings should turn this on.
     */
    limits?: boolean;
    /**
     * For v3: also reject anything this viewer doesn't support (splat formats, element types,
     * effect types, volume shapes, track and action targets and values, events and actions).
     * Shape validation accepts unknown names so new features are additive; producers run the
     * strict check before publishing, so an older viewer can't silently drop a newer feature.
     */
    strict?: boolean;
};

/**
 * Validate unknown data against any supported settings schema version.
 *
 * @param settings - Data to validate.
 * @param options - See {@link ValidateOptions}.
 * @throws If the data is not valid settings, with a message naming the offending field.
 */
const validateSettings = (settings: unknown, options: ValidateOptions = {}): void => {
    const obj = assertObject(settings, 'settings');
    const version = obj.version;

    if (version === undefined) {
        validateV1(settings);
        if (options.limits) {
            // Fields the migration would coerce, as the caller wrote them.
            validateLimitsV1(settings as V1);

            // Everything else has to be checked against the migrated result, so a value the
            // migration derived can fail — v1 keyframe times in seconds are rescaled to
            // frames, for instance, and may land on a fraction. Say so, rather than reporting
            // a path and number the caller never wrote.
            let migrated: V2;
            try {
                migrated = migrateV2(migrateV1(settings as V1));
            } catch (err) {
                throw new Error(`settings could not be migrated for validation: ${(err as Error).message}`);
            }
            try {
                validateLimitsV2(migrated);
            } catch (err) {
                throw new Error(`${(err as Error).message} (checked after migrating from v1)`);
            }
        }
    } else if (version === 2) {
        validateV2(settings);
        if (options.limits) {
            validateLimitsV2(settings as V2);
        }
    } else if (version === 3) {
        validateV3(settings, { strict: options.strict });
    } else if (typeof version !== 'number') {
        throw new Error(`settings.version must be a number, got ${typeof version}`);
    } else {
        throw new Error(`Unsupported experience settings version: ${version}`);
    }
};

export type {
    AnimTrack,
    Camera as CameraV2,
    Annotation as AnnotationV2,
    CameraPose as CameraPoseV2,
    PostEffectSettings,
    ExperienceSettings as ExperienceSettingsV2
} from './schemas/v2';
export type {
    Vec3,
    Named,
    GsplatFormat,
    GsplatAsset,
    Transform,
    CameraPose,
    Asset,
    Assets,
    SceneNode,
    LookAt,
    Action,
    Events,
    Elements,
    Splat,
    SplatTransition,
    HideTransition,
    CameraMode,
    Range,
    OrbitLimits,
    CameraControls,
    Transition,
    Camera,
    Sound,
    Mesh,
    Collision,
    CollisionLighting,
    VolumeShape,
    Volume,
    Effect,
    Annotation,
    AnnotationView,
    TrackTarget,
    Track,
    GeneratedTrack,
    Marker,
    Animation,
    PostEffects,
    Fog,
    Look,
    Rendering,
    SkyboxControls,
    ImageSkybox,
    DynamicSkybox,
    Skybox,
    Start,
    ExperienceSettingsV3,
    ExperienceSettingsV3 as ExperienceSettings
} from './schemas/v3';
export type { MigrationInputs, SceneBounds };
export type { AnimTrackLimits, AnnotationLimits, Bounds, NumericRange, PostEffectRanges } from './schemas/ranges';
export type { CameraFit } from './schemas/defaults';
export type { ValidateOptions };

export {
    ANIM_TRACK_LIMITS,
    ANNOTATION_LIMITS,
    CAMERA_FOV_RANGE,
    POST_EFFECT_RANGES,
    isCameraFovInRange
} from './schemas/ranges';
export {
    DEFAULT_BACKGROUND_COLOR,
    DEFAULT_CAMERA_FOV,
    DEFAULT_TONEMAPPING,
    defaultPostEffectSettings,
    defaultSettings
} from './schemas/defaults';

export { gsplatFormatOf } from './schemas/migrate-v3';
export { MAX_VOLUME_SHAPES, aimOrder, annotationCamera, elementName, isKeyed, isLocked, validateV3 } from './schemas/v3';
// whether a point is inside a volume's shape, for tools deciding which gaussians a volume holds
export { shapeContains } from './scene/volume-shape';

export { importSettings, validateSettings };
