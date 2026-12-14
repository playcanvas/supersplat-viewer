import {
    BLENDEQUATION_ADD,
    BLENDEQUATION_REVERSE_SUBTRACT,
    BLENDMODE_ONE,
    BLENDMODE_ONE_MINUS_SRC_ALPHA,
    BLENDMODE_ONE_MINUS_SRC_COLOR,
    BlendState,
    CULLFACE_NONE,
    GraphNode,
    Layer,
    Mesh,
    MeshInstance,
    PRIMITIVE_TRIANGLES,
    SEMANTIC_POSITION,
    ShaderMaterial,
    SORTMODE_NONE
} from 'playcanvas';
import type { AppBase, CameraComponent } from 'playcanvas';

// A camera's fade (0 clear, 1 black), drawn into the frame so captures and video include it: a
// quad over the whole view, in a layer of its own after every other, so under CameraFrame it draws
// after the compose (its after pass), over the post effects. It darkens as a camera does, not
// evenly: half the fade scales the frame and half is taken off it, frame * (1 - f/2) - f/2, so
// shadows go to black first and highlights last. Blending does it, the quad's colour f/2 taken
// from the frame scaled by one minus that colour, with no pass reading the frame. The alpha goes
// to opaque as a premultiplied black quad's would, so the page showing through a transparent
// frame goes to black too

const vertexGLSL = /* glsl */ `
    attribute vec2 vertex_position;

    void main(void) {
        gl_Position = vec4(vertex_position, 0.0, 1.0);
    }
`;

const vertexWGSL = /* wgsl */ `
    attribute vertex_position: vec2f;

    @vertex
    fn vertexMain(input: VertexInput) -> VertexOutput {
        var output: VertexOutput;
        output.position = vec4f(input.vertex_position, 0.0, 1.0);
        return output;
    }
`;

const fragmentGLSL = /* glsl */ `
    uniform float uFade;

    void main(void) {
        gl_FragColor = vec4(vec3(uFade * 0.5), uFade);
    }
`;

const fragmentWGSL = /* wgsl */ `
    uniform uFade: f32;

    @fragment
    fn fragmentMain(input: FragmentInput) -> FragmentOutput {
        var output: FragmentOutput;
        output.color = vec4f(vec3f(uniform.uFade * 0.5), uniform.uFade);
        return output;
    }
`;

class CameraFade {
    private layer: Layer;

    private material: ShaderMaterial;

    private instance: MeshInstance;

    private value = 0;

    constructor(
        private app: AppBase,
        private camera: CameraComponent
    ) {
        const mesh = new Mesh(app.graphicsDevice);
        mesh.setPositions(new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]), 2);
        mesh.setIndices(new Uint16Array([0, 1, 2, 0, 2, 3]));
        mesh.update(PRIMITIVE_TRIANGLES);

        this.material = new ShaderMaterial({
            uniqueName: 'sse-camera-fade',
            vertexGLSL,
            fragmentGLSL,
            vertexWGSL,
            fragmentWGSL,
            attributes: { vertex_position: SEMANTIC_POSITION }
        });
        // colour: frame * (1 - src) - src; alpha: src + frame * (1 - src)
        this.material.blendState = new BlendState(
            true,
            BLENDEQUATION_REVERSE_SUBTRACT,
            BLENDMODE_ONE,
            BLENDMODE_ONE_MINUS_SRC_COLOR,
            BLENDEQUATION_ADD,
            BLENDMODE_ONE,
            BLENDMODE_ONE_MINUS_SRC_ALPHA
        );
        this.material.cull = CULLFACE_NONE;
        this.material.depthTest = false;
        this.material.depthWrite = false;
        this.material.setParameter('uFade', 0);
        this.material.update();

        this.instance = new MeshInstance(mesh, this.material, new GraphNode('sse-camera-fade'));
        // it covers the view wherever the camera looks
        this.instance.cull = false;

        this.layer = new Layer({
            name: 'CameraFade',
            enabled: false,
            clearColorBuffer: false,
            clearDepthBuffer: false,
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        this.layer.addMeshInstances([this.instance]);
        app.scene.layers.push(this.layer);
        camera.layers = [...camera.layers, this.layer.id];
    }

    /** How black the frame is: 0 clear, 1 black. The layer is off while clear. */
    set(value: number) {
        const fade = Math.max(0, Math.min(1, value));
        if (fade === this.value) return;
        this.value = fade;
        this.material.setParameter('uFade', fade);
        this.layer.enabled = fade > 0;
        this.app.renderNextFrame = true;
    }

    destroy() {
        this.camera.layers = this.camera.layers.filter((id) => id !== this.layer.id);
        this.app.scene.layers.remove(this.layer);
        this.instance.destroy();
        this.material.destroy();
    }
}

export { CameraFade };
