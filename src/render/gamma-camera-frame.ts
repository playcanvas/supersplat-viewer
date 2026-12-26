// WORKAROUND (remove when the engine ships it): a CameraFrame whose scene renders gamma encoded,
// the stopgap for CameraFrame `rendering.sceneGamma` (playcanvas/engine#10505).
//
// Splats are trained by blending them in gamma space. The engine's CameraFrame renders its scene in
// linear space, so with it on the splats blend in linear space and look different from the same
// scene without it. This renders the scene gamma encoded - the way it renders without CameraFrame -
// and decodes it to linear space before the post effects and the tone mapping: in the compose pass
// while no effect is active, or by a decode pass into a render target of its own when any is.
//
// REMOVE WHEN: the viewer's minimum engine version (the `playcanvas` peer dependency, and Studio's
// pinned engine) is a release containing playcanvas/engine#10505. Then delete this file, create a
// plain `CameraFrame` in viewer.ts and set `cameraFrame.rendering.sceneGamma = true`. Until then,
// `createCameraFrame` already uses the engine's own option when it finds it.
//
// It extends the engine's documented extension point (CameraFrame#createRenderPass returning a
// FramePassCameraFrame subclass), but relies on internals of the frame pass - its private `rt`, the
// scene pass fields and `beforePasses` - written against engine 2.24.3 and 2.25.0, whose frame pass
// matches the engine's main branch where these are used. A frame pass not shaped as expected keeps
// the engine's linear scene, with a warning.

import {
    ADDRESS_CLAMP_TO_EDGE,
    CameraFrame,
    CameraFrameEffect,
    Color,
    COMPOSESLOT_SCENE,
    FILTER_LINEAR,
    FramePassCameraFrame,
    GAMMA_SRGB,
    PIXELFORMAT_SRGBA8,
    RenderPassCompose,
    RenderPassShaderQuad,
    RenderTarget,
    SEMANTIC_POSITION,
    ShaderChunks,
    ShaderUtils,
    Texture,
    pixelFormatInfo
} from 'playcanvas';
import type { AppBase, CameraComponent, GraphicsDevice, RenderPassForward, ScopeId } from 'playcanvas';

// decodes the gamma encoded scene; the target has the size of the source, so each pixel reads its
// own texel
const decodePassGlsl = /* glsl */ `
    #include "decodePS"
    uniform sampler2D sourceTexture;
    void main() {
        vec4 color = texelFetch(sourceTexture, ivec2(gl_FragCoord.xy), 0);
        gl_FragColor = vec4(decodeGamma(color.rgb), color.a);
    }
`;

const decodePassWgsl = /* wgsl */ `
    #include "decodePS"
    var sourceTexture: texture_2d<f32>;
    @fragment
    fn fragmentMain(input: FragmentInput) -> FragmentOutput {
        var output: FragmentOutput;
        let color = textureLoad(sourceTexture, vec2i(pcPosition.xy), 0);
        output.color = vec4f(decodeGamma3(color.rgb), color.a);
        return output;
    }
`;

// the same decode applied by the compose pass to the scene it samples
const decodeEffectGlsl = /* glsl */ `
    vec4 applyViewerSceneDecode(vec4 scene, vec2 uv) {
        return vec4(decodeGamma(scene.rgb), scene.a);
    }
`;

const decodeEffectWgsl = /* wgsl */ `
    fn applyViewerSceneDecode(scene: vec4f, uv: vec2f) -> vec4f {
        return vec4f(decodeGamma3(scene.rgb), scene.a);
    }
`;

/** Decodes the gamma encoded scene into a linear render target. */
class RenderPassSceneDecode extends RenderPassShaderQuad {
    declare sourceTexture: Texture;

    declare private sourceTextureId: ScopeId;

    constructor(device: GraphicsDevice, sourceTexture: Texture) {
        super(device);
        this.sourceTexture = sourceTexture;
        ShaderChunks.get(device, 'glsl').set('viewerSceneDecodePS', decodePassGlsl);
        ShaderChunks.get(device, 'wgsl').set('viewerSceneDecodePS', decodePassWgsl);
        this.shader = ShaderUtils.createShader(device, {
            uniqueName: 'ViewerSceneDecode',
            attributes: { aPosition: SEMANTIC_POSITION },
            vertexChunk: 'quadVS',
            fragmentChunk: 'viewerSceneDecodePS'
        });
        this.sourceTextureId = device.scope.resolve('sourceTexture');
    }

    execute() {
        this.sourceTextureId.setValue(this.sourceTexture);
        super.execute();
    }
}

/** Decodes the scene as the compose pass samples it, while no other effect is active. */
class SceneDecodeEffect extends CameraFrameEffect {
    declare decodeInCompose: boolean;

    constructor(device: GraphicsDevice) {
        super(device, 'viewerSceneDecode', { slot: COMPOSESLOT_SCENE, glsl: decodeEffectGlsl, wgsl: decodeEffectWgsl });
        this.decodeInCompose = false;
    }

    get active() {
        return this.enabled && this.decodeInCompose;
    }
}

let warned = false;
const warnOnce = (message: string) => {
    if (!warned) {
        warned = true;
        console.warn(`gamma scene: ${message}; the CameraFrame scene renders linear`);
    }
};

// the frame pass internals this relies on, which the engine's types keep private
type FramePassInternals = { rt: RenderTarget | null };

class GammaFramePass extends FramePassCameraFrame {
    // declared, not initialized: the base constructor builds the passes, before field initializers run
    declare private gammaRt: RenderTarget | null;

    setupScenePassSettings(pass: RenderPassForward) {
        super.setupScenePassSettings(pass);
        pass.gammaCorrection = GAMMA_SRGB;
    }

    setupScenePass(options: unknown) {
        const result = super.setupScenePass(options);
        // the copy of the scene color stores it as the scene passes render it
        if (this.colorGrabPass) {
            this.colorGrabPass.gammaCorrection = GAMMA_SRGB;
        }
        return result;
    }

    setupRenderPasses(options: unknown) {
        super.setupRenderPasses(options);
        this.gammaRt = null;
        if (!(this.cameraFrame as GammaCameraFrame).decodePass) return;

        const internals = this as unknown as FramePassInternals;
        const gammaRt = internals.rt;
        const lastScenePass = this.scenePassTransparent ?? this.scenePass;
        const passes = this.beforePasses;
        const index = passes.indexOf(lastScenePass);
        if (!gammaRt?.colorBuffer || index < 0) {
            warnOnce('the engine CameraFrame is not shaped as expected');
            return;
        }

        // the linear decode of an 8-bit scene is stored encoded as sRGB, so it doesn't band
        const format = pixelFormatInfo.get(this.hdrFormat)?.ldr ? PIXELFORMAT_SRGBA8 : this.hdrFormat;
        const texture = new Texture(this.device, {
            name: 'SceneColorLinear',
            width: 4,
            height: 4,
            format,
            mipmaps: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        const rtLinear = new RenderTarget({ name: 'SceneColorLinear', colorBuffer: texture, depth: false });

        const decodePass = new RenderPassSceneDecode(this.device, gammaRt.colorBuffer);
        decodePass.init(rtLinear, { resizeSource: gammaRt.colorBuffer });
        // every pixel is written, the clear only avoids loading the previous content
        decodePass.setClearColor(Color.BLACK);
        passes.splice(index + 1, 0, decodePass);

        // the frame reads its scene from `rt` from here on (the effects resolving it, the half
        // resolution copy, the composition), so it reads the decoded scene; the scene passes keep
        // rendering into the gamma encoded one they were set up with
        this.gammaRt = gammaRt;
        internals.rt = rtLinear;
    }

    reset() {
        // the base destroys the passes, the decode pass included, and `rt` - the decoded target
        const gammaRt = this.gammaRt;
        this.gammaRt = null;
        super.reset();
        if (gammaRt) {
            gammaRt.destroyTextureBuffers();
            gammaRt.destroy();
        }
    }
}

class GammaCameraFrame extends CameraFrame {
    // declared, not initialized: the base constructor enables the frame, which reads them
    declare sceneDecode: SceneDecodeEffect | undefined;

    declare decodePass: boolean | undefined;

    constructor(app: AppBase, cameraComponent: CameraComponent) {
        super(app, cameraComponent);
        this.sceneDecode = new SceneDecodeEffect(app.graphicsDevice);
        this.insertEffectBefore(this.sceneDecode, this.effects[0]);
    }

    createRenderPass() {
        return new GammaFramePass(this.app, this, this.cameraComponent, this.options);
    }

    updateOptions() {
        super.updateOptions();

        // the effects read the scene in linear space, so a pass decodes it before them; without any,
        // the composition decodes it as it samples it
        const { sceneDecode } = this;
        const decodePass = this.effects.some((effect) => effect !== sceneDecode && effect.active);
        this.decodePass = decodePass;
        if (sceneDecode) sceneDecode.decodeInCompose = !decodePass;

        // rebuilds the passes when the decode pass comes or goes, as the base rebuilds them on a
        // change of this key
        if (decodePass) this.options.effectPasses += 'viewerSceneDecodePass;';
    }

    destroy() {
        super.destroy();
        // an effect added to the frame stays its owner's to destroy
        this.sceneDecode?.destroy();
    }
}

/**
 * Creates a CameraFrame whose scene renders gamma encoded, so splats blend in gamma space as they
 * were trained, and post effects and tone mapping work in linear space.
 *
 * @param app - The application.
 * @param cameraComponent - The camera.
 * @returns The camera frame.
 */
const createCameraFrame = (app: AppBase, cameraComponent: CameraComponent): CameraFrame => {
    // an engine with playcanvas/engine#10505 does it itself
    if ('sceneGamma' in RenderPassCompose.prototype) {
        const cameraFrame = new CameraFrame(app, cameraComponent);
        (cameraFrame.rendering as { sceneGamma?: boolean }).sceneGamma = true;
        return cameraFrame;
    }

    const proto = FramePassCameraFrame.prototype as unknown as Record<string, unknown>;
    const hooks = ['setupScenePassSettings', 'setupScenePass', 'setupRenderPasses', 'reset'];
    if (!hooks.every((name) => typeof proto[name] === 'function')) {
        warnOnce('the engine CameraFrame is not shaped as expected');
        return new CameraFrame(app, cameraComponent);
    }

    return new GammaCameraFrame(app, cameraComponent);
};

export { createCameraFrame };
