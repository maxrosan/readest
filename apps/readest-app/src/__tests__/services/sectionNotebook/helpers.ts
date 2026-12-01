import type { BaseDir, FileSystem } from '@/types/system';
import type { NotebookFs } from '@/services/sectionNotebook/storage';

/** A device's files, whose reads and writes can be made to fail or wait. */
export class FakeFs implements NotebookFs {
  files = new Map<string, string>();
  writes: string[] = [];
  beforeWrite: (path: string) => Promise<void> | void = () => {};
  beforeRead: (path: string) => Promise<void> | void = () => {};

  readFile = async (path: string, _base: BaseDir) => {
    await this.beforeRead(path);
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`File not found: ${path}`);
    return content;
  };
  writeFile = async (path: string, _base: BaseDir, content: string | ArrayBuffer | File) => {
    await this.beforeWrite(path);
    this.writes.push(path);
    this.files.set(path, content as string);
  };
  exists = async (path: string) => this.files.has(path);
}

/** The same with folders, which exist while something is in them. */
export class FakeFolders extends FakeFs {
  removed: string[] = [];
  override exists = async (path: string) =>
    [...this.files.keys()].some((name) => name === path || name.startsWith(`${path}/`));
  readDir = async (dir: string) =>
    [...this.files]
      .filter(([name]) => name.startsWith(`${dir}/`))
      .map(([name, content]) => ({ path: name.slice(dir.length + 1), size: content.length }));
  removeFile = async (path: string) => void this.files.delete(path);
  removeDir = async (dir: string) => {
    this.removed.push(dir);
    for (const name of [...this.files.keys()]) {
      if (name.startsWith(`${dir}/`)) this.files.delete(name);
    }
  };
  createDir = async () => {};
  getImageURL = async () => '';
  getBlobURL = async () => '';
  getPrefix = async () => '';
  getURL = () => '';

  asFileSystem = () => this as unknown as FileSystem;
}

/** `navigator.locks` as every tab of a browser shares it. */
export class FakeLocks {
  held: string[] = [];
  private queues = new Map<string, Promise<unknown>>();

  request = async <T>(name: string, task: () => Promise<T>): Promise<T> => {
    const before = this.queues.get(name) ?? Promise.resolve();
    const run = before.then(async () => {
      this.held.push(name);
      try {
        return await task();
      } finally {
        this.held.splice(this.held.indexOf(name), 1);
      }
    });
    this.queues.set(
      name,
      run.catch(() => {}),
    );
    return run;
  };
}

/** A promise to settle by hand. */
export const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
