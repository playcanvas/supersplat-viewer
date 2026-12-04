// The key under which createViewer puts a viewer's authoring methods on its handle. A global
// symbol, because the `/authoring` entry is a bundle of its own: it can't share a module-level
// table with the `/viewer` bundle.
const AUTHORING = Symbol.for('@playcanvas/supersplat-viewer/authoring');

export { AUTHORING };
