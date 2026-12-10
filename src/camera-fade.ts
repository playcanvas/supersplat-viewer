import {
    BLEND_PREMULTIPLIED,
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
// black quad over the whole view, in a layer of its own after every other, so under CameraFrame it
// draws after the compose (its after pass), over the post effects. Premultiplied, so the frame's
// colour and the page showing through a transparent one both go to black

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
        gl_FragColor = vec4(0.0, 0.0, 0.0, uFade);
    }
`;

const fragmentWGSL = /* wgsl */ `
    uniform uFade: f32;

    @fragment
    fn fragmentMain(input: FragmentInput) -> FragmentOutput {
        var output: FragmentOutput;
        output.color = vec4f(0.0, 0.0, 0.0, uniform.uFade);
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
        this.material.blendType = BLEND_PREMULTIPLIED;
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
