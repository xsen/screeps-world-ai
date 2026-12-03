import type { CreepRoleTag } from "./task.ts";

export interface SpawnRequest {
  id: string;
  colony: string;
  role: CreepRoleTag;
  priority: number;
  body: string[];
  initialTaskId?: string;
}
