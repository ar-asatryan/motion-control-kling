import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { LocationScene } from './LocationScene';

export type EditTool = 'piece' | 'brush' | 'box';

interface EraseStep {
  kind: 'erase';
  triangles: number;
  pieces: number;
  items: Array<{ geometry: THREE.BufferGeometry; index: THREE.BufferAttribute; groups: THREE.GeometryGroup[] }>;
}
interface TurnStep {
  kind: 'turn';
  degrees: number;
}
type Step = EraseStep | TurnStep;

const HIGHLIGHT = new THREE.MeshBasicMaterial({
  color: 0xff3b30,
  transparent: true,
  opacity: 0.6,
  side: THREE.DoubleSide,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -2,
  polygonOffsetUnits: -2,
});

/**
 * Free, in-app changes to a location's 3D model: select triangles (a whole
 * connected piece, a brush stroke or everything inside a box), erase them,
 * turn the model, undo, and export the result as a .glb for a new version.
 *
 * Mouse while a tool is on: left = select (Alt/Option = deselect),
 * right-drag = orbit, middle-drag or scroll = move in and out.
 */
export class ModelEditor {
  private toolValue: EditTool = 'piece';
  /** Brush radius as a fraction of the model's size. */
  brushSize = 0.03;
  private readonly selection = new Map<THREE.Mesh, Set<number>>();
  private readonly overlays = new Map<THREE.Mesh, THREE.Mesh>();
  private readonly components = new WeakMap<THREE.BufferGeometry, Int32Array>();
  private readonly centroids = new WeakMap<THREE.BufferGeometry, Float32Array>();
  private readonly steps: Step[] = [];
  private readonly box: THREE.Mesh;
  private readonly gizmo: TransformControls;
  private readonly raycaster = new THREE.Raycaster();
  private painting: { remove: boolean } | undefined;
  private piecesSelected = 0;
  private savedSteps = 0;
  private disposed = false;
  /** Called whenever the selection or the change list changes. */
  onChange?: () => void;

  constructor(private readonly view: LocationScene) {
    this.box = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: 0xff3b30, wireframe: true, transparent: true, opacity: 0.8, depthTest: false }),
    );
    this.box.userData.overlay = true;
    this.box.renderOrder = 10;
    this.box.visible = false;
    this.view.scene.add(this.box);

    this.gizmo = new TransformControls(this.view.camera, this.view.canvas);
    this.gizmo.attach(this.box);
    this.gizmo.addEventListener('dragging-changed', (e) => {
      this.view.orbit.enabled = !e.value;
    });
    this.gizmo.addEventListener('change', () => this.view.render());
    const helper = this.gizmo.getHelper();
    helper.visible = false;
    this.view.scene.add(helper);

    this.view.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.view.canvas.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.applyTool();
  }

  get tool(): EditTool {
    return this.toolValue;
  }

  setTool(tool: EditTool): void {
    this.toolValue = tool;
    this.applyTool();
    this.onChange?.();
  }

  setBoxMode(mode: 'translate' | 'scale'): void {
    this.gizmo.setMode(mode);
  }

  get selectedTriangles(): number {
    let n = 0;
    for (const set of this.selection.values()) n += set.size;
    return n;
  }

  get canUndo(): boolean {
    return this.steps.length > 0;
  }

  /** Changes made since the model was loaded or last saved. */
  get hasChanges(): boolean {
    return this.steps.length !== this.savedSteps;
  }

  /** "Erased 3 parts (12,400 triangles) · turned 90°" — becomes the version's label. */
  summary(): string {
    const erases = this.steps.filter((s): s is EraseStep => s.kind === 'erase');
    const turn = this.steps.reduce((sum, s) => (s.kind === 'turn' ? sum + s.degrees : sum), 0);
    const parts: string[] = [];
    if (erases.length) {
      const triangles = erases.reduce((n, s) => n + s.triangles, 0);
      parts.push(`Erased ${erases.length} part${erases.length === 1 ? '' : 's'} (${triangles.toLocaleString()} triangles)`);
    }
    const t = ((turn % 360) + 360) % 360;
    if (t) parts.push(`turned ${t > 180 ? `${360 - t}° left` : `${t}° right`}`);
    return parts.join(' · ') || 'Edited in the app';
  }

  clearSelection(): void {
    this.selection.clear();
    this.piecesSelected = 0;
    this.refreshOverlays();
  }

  /** Selects every triangle whose centre is inside the red box. */
  selectInBox(): void {
    this.box.updateMatrixWorld(true);
    const toBox = this.box.matrixWorld.clone().invert();
    const p = new THREE.Vector3();
    for (const mesh of this.view.meshes()) {
      const c = this.centroidsOf(mesh.geometry);
      const m = toBox.clone().multiply(mesh.matrixWorld);
      const set = this.selectionOf(mesh);
      for (let t = 0; t < c.length / 3; t++) {
        p.set(c[t * 3]!, c[t * 3 + 1]!, c[t * 3 + 2]!).applyMatrix4(m);
        if (Math.abs(p.x) <= 0.5 && Math.abs(p.y) <= 0.5 && Math.abs(p.z) <= 0.5) set.add(t);
      }
    }
    this.piecesSelected++;
    this.refreshOverlays();
  }

  /** Puts the box around the middle of what the camera looks at, sized to a quarter of the model. */
  resetBox(): void {
    const size = this.view.modelSize * 0.18;
    this.box.scale.setScalar(size);
    this.box.position.copy(this.view.orbit.target);
    this.view.render();
  }

  /** Removes the selected triangles from the model (undoable). */
  eraseSelection(): void {
    const triangles = this.selectedTriangles;
    if (!triangles) return;
    const step: EraseStep = { kind: 'erase', triangles, pieces: Math.max(1, this.piecesSelected), items: [] };
    for (const [mesh, set] of this.selection) {
      if (!set.size) continue;
      const geometry = mesh.geometry;
      const index = geometry.index!;
      const hadGroups = geometry.groups.length > 0;
      step.items.push({ geometry, index, groups: geometry.groups.map((g) => ({ ...g })) });
      const keep: number[] = [];
      const groups = geometry.groups.length ? geometry.groups : [{ start: 0, count: index.count, materialIndex: 0 }];
      const newGroups: THREE.GeometryGroup[] = [];
      for (const g of groups) {
        const start = keep.length;
        for (let i = g.start; i < g.start + g.count && i < index.count; i += 3) {
          if (set.has(i / 3)) continue;
          keep.push(index.getX(i), index.getX(i + 1), index.getX(i + 2));
        }
        newGroups.push({ start, count: keep.length - start, materialIndex: g.materialIndex });
      }
      const array = geometry.attributes.position!.count > 65535 ? new Uint32Array(keep) : new Uint16Array(keep);
      geometry.setIndex(new THREE.BufferAttribute(array, 1));
      geometry.clearGroups();
      if (hadGroups) for (const g of newGroups) geometry.addGroup(g.start, g.count, g.materialIndex);
      this.forget(geometry);
    }
    this.steps.push(step);
    this.clearSelection();
    this.view.render();
    this.onChange?.();
  }

  /** Turns the model about its centre (undoable). */
  turn(degrees: number): void {
    this.applyTurn(degrees);
    this.steps.push({ kind: 'turn', degrees });
    this.onChange?.();
  }

  undo(): void {
    const step = this.steps.pop();
    if (!step) return;
    if (step.kind === 'turn') this.applyTurn(-step.degrees);
    else {
      for (const item of step.items) {
        item.geometry.setIndex(item.index);
        item.geometry.clearGroups();
        for (const g of item.groups) item.geometry.addGroup(g.start, g.count, g.materialIndex);
        this.forget(item.geometry);
      }
    }
    this.savedSteps = Math.min(this.savedSteps, this.steps.length);
    this.clearSelection();
    this.view.render();
    this.onChange?.();
  }

  /** The edited model as a .glb. */
  async export(): Promise<Blob> {
    const root = this.view.modelRoot;
    if (!root) throw new Error('No model loaded');
    for (const o of this.overlays.values()) o.removeFromParent();
    try {
      const result = await new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: true });
      if (!(result instanceof ArrayBuffer)) throw new Error('The exporter did not produce a .glb');
      return new Blob([result], { type: 'model/gltf-binary' });
    } finally {
      this.refreshOverlays();
    }
  }

  /** The changes are now saved (a new version); new changes start from here. */
  markSaved(): void {
    this.savedSteps = this.steps.length;
    this.onChange?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearSelection();
    this.view.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.view.canvas.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.gizmo.detach();
    this.gizmo.getHelper().removeFromParent();
    this.gizmo.dispose();
    this.box.removeFromParent();
    this.box.geometry.dispose();
    (this.box.material as THREE.Material).dispose();
    this.view.orbit.enabled = true;
    this.view.orbit.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    this.view.render();
  }

  // ── internals ─────────────────────────────────────────────────────

  private applyTool(): void {
    const boxTool = this.toolValue === 'box';
    // The left button selects; the right button orbits instead (and pans with Shift, as OrbitControls does).
    this.view.orbit.mouseButtons = boxTool
      ? { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN }
      : { LEFT: null, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
    this.box.visible = boxTool;
    this.gizmo.enabled = boxTool;
    this.gizmo.getHelper().visible = boxTool;
    if (boxTool && this.box.scale.x === 1) this.resetBox();
    this.view.canvas.style.cursor = boxTool ? '' : 'crosshair';
    this.view.render();
  }

  private readonly onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || this.toolValue === 'box') return;
    const hit = this.pick(e);
    if (!hit) return;
    const remove = e.altKey;
    if (this.toolValue === 'piece') {
      this.selectPiece(hit.mesh, hit.triangle, remove);
    } else {
      this.painting = { remove };
      this.piecesSelected++;
      this.paint(hit.mesh, hit.point, remove);
    }
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this.painting) return;
    const hit = this.pick(e);
    if (hit) this.paint(hit.mesh, hit.point, this.painting.remove);
  };

  private readonly onPointerUp = () => {
    this.painting = undefined;
  };

  private pick(e: PointerEvent): { mesh: THREE.Mesh; triangle: number; point: THREE.Vector3 } | undefined {
    const rect = this.view.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.view.camera);
    const hit = this.raycaster.intersectObjects(this.view.meshes(), false)[0];
    if (!hit || hit.faceIndex == null) return undefined;
    const mesh = hit.object as THREE.Mesh;
    this.ensureIndexed(mesh.geometry);
    return { mesh, triangle: hit.faceIndex, point: hit.point };
  }

  /** Adds (or removes) the connected piece the triangle belongs to. */
  private selectPiece(mesh: THREE.Mesh, triangle: number, remove: boolean): void {
    const labels = this.componentsOf(mesh.geometry);
    const label = labels[triangle];
    const set = this.selectionOf(mesh);
    for (let t = 0; t < labels.length; t++) {
      if (labels[t] !== label) continue;
      if (remove) set.delete(t);
      else set.add(t);
    }
    if (!remove) this.piecesSelected++;
    this.refreshOverlays();
  }

  /** Brush: triangles whose centre is within the brush radius of the point. */
  private paint(mesh: THREE.Mesh, point: THREE.Vector3, remove: boolean): void {
    const radius = this.view.modelSize * this.brushSize;
    for (const m of this.view.meshes()) {
      const local = m.worldToLocal(point.clone());
      const scale = m.matrixWorld.getMaxScaleOnAxis() || 1;
      const r2 = (radius / scale) ** 2;
      const c = this.centroidsOf(m.geometry);
      const set = this.selectionOf(m);
      for (let t = 0; t < c.length / 3; t++) {
        const dx = c[t * 3]! - local.x;
        const dy = c[t * 3 + 1]! - local.y;
        const dz = c[t * 3 + 2]! - local.z;
        if (dx * dx + dy * dy + dz * dz > r2) continue;
        if (remove) set.delete(t);
        else set.add(t);
      }
    }
    void mesh;
    this.refreshOverlays();
  }

  private applyTurn(degrees: number): void {
    const root = this.view.modelRoot;
    if (!root) return;
    root.rotation.y += THREE.MathUtils.degToRad(degrees);
    this.view.refit();
    this.clearSelection();
  }

  private selectionOf(mesh: THREE.Mesh): Set<number> {
    this.ensureIndexed(mesh.geometry);
    let set = this.selection.get(mesh);
    if (!set) this.selection.set(mesh, (set = new Set()));
    return set;
  }

  private ensureIndexed(geometry: THREE.BufferGeometry): void {
    if (geometry.index) return;
    const count = geometry.attributes.position!.count;
    const array = count > 65535 ? new Uint32Array(count) : new Uint16Array(count);
    for (let i = 0; i < count; i++) array[i] = i;
    geometry.setIndex(new THREE.BufferAttribute(array, 1));
  }

  private forget(geometry: THREE.BufferGeometry): void {
    this.components.delete(geometry);
    this.centroids.delete(geometry);
  }

  private centroidsOf(geometry: THREE.BufferGeometry): Float32Array {
    this.ensureIndexed(geometry);
    let c = this.centroids.get(geometry);
    if (c) return c;
    const pos = geometry.attributes.position!;
    const index = geometry.index!;
    const triangles = Math.floor(index.count / 3);
    c = new Float32Array(triangles * 3);
    for (let t = 0; t < triangles; t++) {
      const a = index.getX(t * 3);
      const b = index.getX(t * 3 + 1);
      const d = index.getX(t * 3 + 2);
      c[t * 3] = (pos.getX(a) + pos.getX(b) + pos.getX(d)) / 3;
      c[t * 3 + 1] = (pos.getY(a) + pos.getY(b) + pos.getY(d)) / 3;
      c[t * 3 + 2] = (pos.getZ(a) + pos.getZ(b) + pos.getZ(d)) / 3;
    }
    this.centroids.set(geometry, c);
    return c;
  }

  /**
   * Connected pieces of a mesh: triangles that share a corner belong together.
   * Corners are matched by position, because models split vertices at texture seams.
   */
  private componentsOf(geometry: THREE.BufferGeometry): Int32Array {
    this.ensureIndexed(geometry);
    let labels = this.components.get(geometry);
    if (labels) return labels;
    const pos = geometry.attributes.position!;
    const index = geometry.index!;
    geometry.computeBoundingBox();
    const eps = Math.max(geometry.boundingBox!.getSize(new THREE.Vector3()).length() * 1e-5, 1e-9);
    const weld = new Map<string, number>();
    const corner = new Int32Array(pos.count);
    for (let i = 0; i < pos.count; i++) {
      const key = `${Math.round(pos.getX(i) / eps)},${Math.round(pos.getY(i) / eps)},${Math.round(pos.getZ(i) / eps)}`;
      let id = weld.get(key);
      if (id === undefined) weld.set(key, (id = weld.size));
      corner[i] = id;
    }
    const parent = new Int32Array(weld.size);
    for (let i = 0; i < parent.length; i++) parent[i] = i;
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]!]!;
        x = parent[x]!;
      }
      return x;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };
    const triangles = Math.floor(index.count / 3);
    for (let t = 0; t < triangles; t++) {
      const a = corner[index.getX(t * 3)]!;
      union(a, corner[index.getX(t * 3 + 1)]!);
      union(a, corner[index.getX(t * 3 + 2)]!);
    }
    labels = new Int32Array(triangles);
    for (let t = 0; t < triangles; t++) labels[t] = find(corner[index.getX(t * 3)]!);
    this.components.set(geometry, labels);
    return labels;
  }

  /** Red overlay on the selected triangles of each mesh. */
  private refreshOverlays(): void {
    for (const [mesh, overlay] of this.overlays) {
      overlay.removeFromParent();
      overlay.geometry.dispose();
      this.overlays.delete(mesh);
    }
    for (const [mesh, set] of this.selection) {
      if (!set.size) continue;
      const index = mesh.geometry.index!;
      const picked = new Uint32Array(set.size * 3);
      let k = 0;
      for (const t of set) {
        picked[k++] = index.getX(t * 3);
        picked[k++] = index.getX(t * 3 + 1);
        picked[k++] = index.getX(t * 3 + 2);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', mesh.geometry.attributes.position!);
      geometry.setIndex(new THREE.BufferAttribute(picked, 1));
      const overlay = new THREE.Mesh(geometry, HIGHLIGHT);
      overlay.userData.overlay = true;
      overlay.raycast = () => undefined;
      overlay.renderOrder = 5;
      mesh.add(overlay);
      this.overlays.set(mesh, overlay);
    }
    this.view.render();
    this.onChange?.();
  }
}
