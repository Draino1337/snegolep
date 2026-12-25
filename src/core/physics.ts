import RAPIER from '@dimforge/rapier3d-compat';

export { RAPIER };

/** Группы столкновений Rapier. */
export const G = {
  TERRAIN: 1,
  SNOW: 2,
  PROP: 4,
  PLAYER: 8,
  FRAG: 16,
  STATIC: 32,
  ITEM: 64,
} as const;
export const ALL = 0xffff;
export const groups = (member: number, filter: number) => ((member << 16) | filter) >>> 0;

export const GRAVITY = 9.81;
export const STEP = 1 / 60;

export let world: RAPIER.World;
export let events: RAPIER.EventQueue;

export async function initPhysics() {
  await RAPIER.init();
  world = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
  world.timestep = STEP;
  world.numSolverIterations = 8;
  events = new RAPIER.EventQueue(true);
}

export type V3 = { x: number; y: number; z: number };

/** Привязка коллайдера к игровому объекту. */
export interface Tag {
  kind: 'tree' | 'wood' | 'metal' | 'stone' | 'glass' | 'snow' | 'prop' | 'house' | 'fabric' | 'item';
  /** Вызывается до удара: замороженный предмет становится подвижным. */
  wake?: () => void;
  onHit?: (point: V3, vel: V3, mass: number) => void;
  ref?: unknown;
}
const tags = new Map<number, Tag>();
export const setTag = (c: RAPIER.Collider, t: Tag) => void tags.set(c.handle, t);
export const getTag = (h: number) => tags.get(h);
export const clearTag = (c: RAPIER.Collider) => void tags.delete(c.handle);
