import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { CameraPose, LocationLighting } from '@vmc/core';
import { LIGHTING_PRESETS, VIEW_LONG_SIDE } from '../locations';

/** Longest side of every model after loading, in scene units. */
const MODEL_SIZE = 10;

const COOL = new THREE.Color(0xbcd4ff);
const NEUTRAL = new THREE.Color(0xffffff);
const WARM = new THREE.Color(0xffc27a);

export interface NamedPose {
  name: string;
  pose: CameraPose;
}

/**
 * Renders a 3D location: loads the .glb, lights it from the location's
 * lighting settings, lets the user orbit around and inside it, and captures
 * stills at an exact aspect ratio. A still matches the framing guide drawn
 * over the viewer, so what you frame is what the video models get.
 */
export class LocationScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(50, 1, 0.01, 500);
  private readonly renderer: THREE.WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
  private readonly sun = new THREE.DirectionalLight(0xffffff, 1);
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly envMap: THREE.Texture;
  private readonly resizeObserver: ResizeObserver;
  /** Holds the model; turning the model rotates this group about the scene centre. */
  private model?: THREE.Group;
  private bounds = new THREE.Box3(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(5, 5, 5));
  private lighting?: LocationLighting;
  private frame = 0;
  private disposed = false;
  /** Called after the user moves the camera. */
  onCameraChange?: () => void;

  /** True once a model is in the scene. */
  get loaded(): boolean {
    return Boolean(this.model);
  }

  constructor(private container: HTMLElement) {
    this.renderer = LocationScene.createRenderer(false);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);

    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envMap = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.envMap;

    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.hemi, this.sun, this.sun.target);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 0.05;
    this.controls.maxDistance = MODEL_SIZE * 6;
    this.controls.addEventListener('change', () => {
      this.requestRender();
      this.onCameraChange?.();
    });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
  }

  /** The model's group (exported when an edited model is saved). */
  get modelRoot(): THREE.Group | undefined {
    return this.model;
  }

  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  get orbit(): OrbitControls {
    return this.controls;
  }

  /** The model's own meshes (not editing overlays). */
  meshes(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    this.model?.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh && !mesh.userData.overlay) out.push(mesh);
    });
    return out;
  }

  /** Size of the model's bounding box (scene units). */
  get modelSize(): number {
    return this.bounds.getSize(new THREE.Vector3()).length();
  }

  /** Moves the viewer into another element (the page was left and opened again). */
  attach(container: HTMLElement): void {
    if (container === this.container) return;
    this.resizeObserver.unobserve(this.container);
    this.container = container;
    container.appendChild(this.renderer.domElement);
    this.resizeObserver.observe(container);
    this.resize();
  }

  /** After the model changed shape or turned: re-centre it on the ground and refit shadows and light. */
  refit(): void {
    if (!this.model) return;
    this.model.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.model, true);
    const center = box.getCenter(new THREE.Vector3());
    this.model.position.x -= center.x;
    this.model.position.z -= center.z;
    this.model.position.y -= box.min.y;
    this.model.updateMatrixWorld(true);
    this.bounds = new THREE.Box3().setFromObject(this.model, true);
    this.fitShadowCamera();
    if (this.lighting) this.setLighting(this.lighting);
    this.requestRender();
  }

  render(): void {
    this.requestRender();
  }

  /** Loads the model, scales it to a standard size and puts it on the ground at the origin. */
  async load(url: string, options: { keepCamera?: boolean } = {}): Promise<void> {
    const gltf = await new GLTFLoader().loadAsync(url);
    if (this.disposed) return;
    const root = gltf.scene;
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());
    const scale = MODEL_SIZE / Math.max(size.x, size.y, size.z, 1e-6);
    root.scale.setScalar(scale);
    const center = box.getCenter(new THREE.Vector3()).multiplyScalar(scale);
    root.position.set(-center.x, -box.min.y * scale, -center.z);
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of materials) {
        // Rooms are seen from inside too.
        m.side = THREE.DoubleSide;
        const std = m as THREE.MeshStandardMaterial;
        if (std.isMeshStandardMaterial) std.envMapIntensity = 1;
      }
    });
    if (this.model) {
      this.scene.remove(this.model);
      LocationScene.disposeObject(this.model);
    }
    const pivot = new THREE.Group();
    pivot.name = 'location';
    pivot.add(root);
    this.model = pivot;
    this.scene.add(pivot);
    this.bounds = new THREE.Box3().setFromObject(pivot);
    this.fitShadowCamera();
    if (!options.keepCamera) this.setPose(this.standardPoses(this.aspect)[0]!.pose, this.aspect);
    if (this.lighting) this.setLighting(this.lighting);
    this.requestRender();
  }

  setLighting(l: LocationLighting): void {
    this.lighting = l;
    const preset = LIGHTING_PRESETS[l.preset];
    this.renderer.toneMappingExposure = l.exposure;
    this.scene.background = new THREE.Color(preset.background);
    this.scene.environmentIntensity = preset.ambient * 0.6;
    this.hemi.color.setHex(preset.sky);
    this.hemi.groundColor.setHex(preset.ground);
    this.hemi.intensity = preset.ambient * 0.9;
    const tint = l.warmth >= 0 ? NEUTRAL.clone().lerp(WARM, l.warmth) : NEUTRAL.clone().lerp(COOL, -l.warmth);
    this.sun.color.copy(tint);
    this.sun.intensity = l.intensity * 2.2;
    const az = THREE.MathUtils.degToRad(l.azimuth);
    const el = THREE.MathUtils.degToRad(l.elevation);
    const center = this.bounds.getCenter(new THREE.Vector3());
    const radius = this.bounds.getBoundingSphere(new THREE.Sphere()).radius * 2;
    this.sun.position.set(center.x + radius * Math.cos(el) * Math.sin(az), center.y + radius * Math.sin(el), center.z + radius * Math.cos(el) * Math.cos(az));
    this.sun.target.position.copy(center);
    this.requestRender();
  }

  get aspect(): number {
    return this.camera.aspect || 1;
  }

  /** Viewer field of view (degrees). */
  get fov(): number {
    return this.camera.fov;
  }

  setFov(fov: number): void {
    this.camera.fov = fov;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  /** Part of the viewer a still of this aspect covers (fractions of width/height, centred). */
  guide(aspect: number): { width: number; height: number } {
    const v = this.aspect;
    return { width: Math.min(1, aspect / v), height: Math.min(1, v / aspect) };
  }

  /** The current camera as a still of `aspect` would see it. */
  getPose(aspect: number): CameraPose {
    const hf = this.guide(aspect).height;
    const fov = THREE.MathUtils.radToDeg(2 * Math.atan(hf * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)));
    const p = this.camera.position;
    const t = this.controls.target;
    return { position: [p.x, p.y, p.z], target: [t.x, t.y, t.z], fov };
  }

  /** Puts the viewer camera where a still of `aspect` was taken. */
  setPose(pose: CameraPose, aspect: number): void {
    const hf = this.guide(aspect).height;
    this.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(pose.fov) / 2) / hf));
    this.camera.position.set(...pose.position);
    this.controls.target.set(...pose.target);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  /** Front, three-quarter and high-angle shots framed on the model. */
  standardPoses(aspect: number): NamedPose[] {
    const b = this.bounds;
    const size = b.getSize(new THREE.Vector3());
    const center = b.getCenter(new THREE.Vector3());
    const fov = 45;
    const tan = Math.tan(THREE.MathUtils.degToRad(fov) / 2);
    // Landscape frames show the whole width; tall frames crop the sides instead of shrinking the place.
    const halfWidth = (Math.max(size.x, size.z) / 2) * (aspect < 1 ? 0.62 : 1);
    const fitH = halfWidth / (tan * Math.max(aspect, aspect < 1 ? 0.75 : aspect));
    const fitV = (size.y * 0.55) / tan;
    const distance = Math.max(fitH, fitV) + size.z / 2;
    const target: [number, number, number] = [center.x, b.min.y + size.y * 0.35, center.z];
    const at = (deg: number, height: number, dist = distance): CameraPose => {
      const a = THREE.MathUtils.degToRad(deg);
      return { position: [center.x + dist * Math.sin(a), b.min.y + height, center.z + dist * Math.cos(a)], target, fov };
    };
    // Standing just inside the open side, at a person's eye height, looking across the place.
    const eye = b.min.y + size.y * 0.3;
    const eyeLevel: CameraPose = {
      position: [center.x, eye, center.z + size.z * 0.42],
      target: [center.x, eye * 0.95, center.z - size.z * 0.3],
      fov: aspect < 1 ? 60 : 55,
    };
    return [
      { name: 'Front', pose: at(0, size.y * 0.45) },
      { name: 'Eye level', pose: eyeLevel },
      { name: 'Front left', pose: at(-38, size.y * 0.5) },
      { name: 'Front right', pose: at(38, size.y * 0.5) },
      { name: 'High angle', pose: at(0, size.y * 1.6, distance * 0.85) },
    ];
  }

  /** Renders a still of the given aspect ratio (what the framing guide shows) as PNG. */
  async capture(aspect: number, pose?: CameraPose): Promise<{ blob: Blob; width: number; height: number; pose: CameraPose }> {
    const shot = pose ?? this.getPose(aspect);
    const width = Math.round(aspect >= 1 ? VIEW_LONG_SIDE : VIEW_LONG_SIDE * aspect);
    const height = Math.round(aspect >= 1 ? VIEW_LONG_SIDE / aspect : VIEW_LONG_SIDE);
    const renderer = LocationScene.createRenderer(true);
    renderer.toneMappingExposure = this.renderer.toneMappingExposure;
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    const camera = new THREE.PerspectiveCamera(shot.fov, width / height, 0.01, 500);
    camera.position.set(...shot.position);
    camera.lookAt(new THREE.Vector3(...shot.target));
    // The environment map belongs to the viewer's context; give the capture context its own.
    const pmrem = new THREE.PMREMGenerator(renderer);
    const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = env;
    try {
      renderer.render(this.scene, camera);
      const blob = await new Promise<Blob>((resolve, reject) =>
        renderer.domElement.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not capture the view'))), 'image/png'),
      );
      return { blob, width, height, pose: shot };
    } finally {
      this.scene.environment = this.envMap;
      env.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      this.requestRender();
    }
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.envMap.dispose();
    this.pmrem.dispose();
    LocationScene.disposeObject(this.scene);
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }

  private requestRender(): void {
    if (this.disposed || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      // Damping keeps the camera gliding for a few frames after the pointer stops.
      if (this.controls.update()) this.requestRender();
      this.renderer.render(this.scene, this.camera);
    });
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  private fitShadowCamera(): void {
    const radius = this.bounds.getBoundingSphere(new THREE.Sphere()).radius;
    const cam = this.sun.shadow.camera;
    cam.left = -radius;
    cam.right = radius;
    cam.top = radius;
    cam.bottom = -radius;
    cam.near = 0.1;
    cam.far = radius * 6;
    cam.updateProjectionMatrix();
  }

  private static disposeObject(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of materials) {
        for (const value of Object.values(m)) if (value instanceof THREE.Texture) value.dispose();
        m.dispose();
      }
    });
  }

  private static createRenderer(preserveDrawingBuffer: boolean): THREE.WebGLRenderer {
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    return renderer;
  }
}
