// The model catalog, read from `agy models` so it always matches what the
// signed-in account offers.
import { execFile } from 'node:child_process';

/** A type alias so it is plain JSON to the host's storage. */
export type CatalogModel = {
  /** The value of the ACP `model` session option, such as `gemini-4-neon`. */
  id: string;
  name: string;
  /** Values of the ACP `thought_level` session option this model offers. */
  efforts: string[];
};

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX = new RegExp(`-(${EFFORTS.join('|')})$`);

/**
 * `agy models` prints one `id<TAB>name` line per model and thinking level
 * (`gemini-4-neon-high<TAB>Gemini 4 Neon (High)`). The levels of one model are
 * folded into a single entry; a model without levels keeps its ID.
 */
export function parseModels(output: string): CatalogModel[] {
  const models = new Map<string, CatalogModel>();
  for (const line of output.split('\n')) {
    const [rawID, rawName] = line.split('\t');
    const fullID = rawID?.trim();
    const fullName = rawName?.trim();
    if (!fullID || !fullName) {
      continue;
    }
    const effort = EFFORT_SUFFIX.exec(fullID)?.[1];
    const id = effort ? fullID.slice(0, -effort.length - 1) : fullID;
    const name = effort ? fullName.replace(/\s*\([^)]*\)$/, '') : fullName;
    const model = models.get(id) ?? { id, name, efforts: [] };
    if (effort && !model.efforts.includes(effort)) {
      model.efforts.push(effort);
    }
    models.set(id, model);
  }
  for (const model of models.values()) {
    model.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  }
  return [...models.values()];
}

/** Whether a value read back from storage is a catalog this version wrote. */
export function isCatalog(value: unknown): value is CatalogModel[] {
  return (
    Array.isArray(value) &&
    value.every((model: Partial<CatalogModel> | null) => {
      return (
        typeof model?.id === 'string' &&
        typeof model.name === 'string' &&
        Array.isArray(model.efforts) &&
        model.efforts.every((effort) => typeof effort === 'string')
      );
    })
  );
}

export function listModels(command: string): Promise<CatalogModel[]> {
  return new Promise((resolve, reject) => {
    execFile(command, ['models'], { env: process.env, timeout: 15_000 }, (error, stdout) => {
      if (error) {
        reject(error);
      } else {
        resolve(parseModels(stdout));
      }
    });
  });
}
