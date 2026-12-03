export const Priority = {
  EMERGENCY: 100,
  DEFENSE: 90,
  SURVIVAL: 80,
  HAUL_SPAWN: 75,
  HARVEST: 70,
  HAUL_STORAGE: 55,
  BUILD: 50,
  REPAIR: 40,
  FORTIFY_OUTER: 38,
  FORTIFY_INNER: 32,
  UPGRADE: 25,
  REMOTE: 20,
  MANUAL: 65,
} as const;

export type PriorityValue = (typeof Priority)[keyof typeof Priority];
