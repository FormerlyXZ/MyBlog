import * as THREE from 'three';
import type { WaterHandle } from '../water';

export function connectRiverfront(root: THREE.Group, water: WaterHandle, scene: THREE.Scene, pool: THREE.PointLight[]) {
  const windows = new Map<THREE.MeshStandardMaterial, number>();
  const anchors: [THREE.Object3D, number][] = [];
  const lights: { position: THREE.Vector3; level: number; distance: number }[] = [];
  const wheels: THREE.Object3D[] = [];
  let darkness = 0;
  const legacyLanterns = new Map<string, [number, number]>([
    ['P2_LANTERN_GLOW', [0xffad64, 1.9]],
    ['P2_LANTERN_SILK', [0xff8543, 1.65]],
    ['P2_LANTERN_BOAT', [0xffaa61, 1.9]],
    ['BO_LANTERN', [0xff9c58, 1.65]],
  ]);

  root.traverse((object) => {
    if (object.userData.river_wheel) wheels.push(object);
    if (typeof object.userData.river_lamp === 'number') {
      anchors.push([object, object.userData.river_lamp]);
    }
    if (!(object instanceof THREE.Mesh)) return;
    if (object.userData.river_surface) water.setSurface(object);
  });

  for (const [anchor, level] of anchors) {
    if (anchor instanceof THREE.PointLight) anchor.visible = false;
    lights.push({ level, position: anchor.getWorldPosition(new THREE.Vector3()), distance: Infinity });
  }
  scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!(material instanceof THREE.MeshStandardMaterial)) continue;
      const legacy = legacyLanterns.get(material.name);
      if (legacy) {
        material.emissive.setHex(legacy[0]);
        windows.set(material, legacy[1]);
      } else if (material.name === 'P2_WIN_PAPER') {
        windows.set(material, 3.45);
      } else if (typeof material.userData.river_light === 'number') {
        windows.set(material, material.userData.river_light);
      }
    }
  });
  const [wheel] = wheels;
  const millLook = wheel?.getWorldPosition(new THREE.Vector3());
  if (millLook) water.setWaterwheel(millLook);

  return {
    millLook,
    setHour(hour: number) {
      const h = ((hour % 24) + 24) % 24;
      const morning = 1 - THREE.MathUtils.smoothstep(h, 4.7, 7.4);
      const evening = THREE.MathUtils.smoothstep(h, 16.9, 19.7);
      darkness = Math.max(morning, evening);
      for (const [material, level] of windows) {
        material.emissiveIntensity = level * darkness;
      }
    },
    update(dt: number, exterior: boolean, cameraPosition: THREE.Vector3) {
      root.visible = exterior;
      water.mesh.visible = exterior;
      if (!exterior) return;
      wheel?.rotateZ(dt * 0.23);
      for (const light of lights) light.distance = light.position.distanceToSquared(cameraPosition);
      lights.sort((a, b) => a.distance - b.distance);
      for (const [index, lamp] of pool.entries()) {
        const light = lights[index];
        lamp.distance = 8;
        lamp.color.setHex(0xffae68);
        lamp.intensity = light ? darkness * light.level * (1 - THREE.MathUtils.smoothstep(light.distance, 38 ** 2, 54 ** 2)) : 0;
        if (light) lamp.position.copy(light.position);
      }
    },
  };
}
