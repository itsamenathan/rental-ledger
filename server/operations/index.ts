import { utilityOperations } from "./utilities.ts";
import { mortgageOperations } from "./mortgage.ts";
/**
 * Every operation, in the order REST mounts them (a fixed path before a `:param` one it would otherwise match) and the
 * guide lists them within an area.
 */
import type { Operation } from "./define.ts";
import { entryOperations } from "./entries.ts";
import { fileOperations } from "./files.ts";
import { categoryOperations } from "./categories.ts";
import { importOperations } from "./imports.ts";
import { managerOperations } from "./manager.ts";
import { stayOperations } from "./stays.ts";
import { reportOperations } from "./reports.ts";
import { peopleOperations } from "./people.ts";

export const operations: Operation[] = [
  ...entryOperations,
  ...fileOperations,
  ...categoryOperations,
  ...importOperations,
  ...managerOperations,
  ...stayOperations,
  ...utilityOperations,
  ...mortgageOperations,
  ...reportOperations,
  ...peopleOperations,
];
