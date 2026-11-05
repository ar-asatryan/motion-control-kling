import path from 'node:path';
import { ensureDir } from '../../common/fs.js';

/** Well-known file layout inside a job's directory. */
export class JobWorkspace {
  constructor(readonly dir: string) {}

  get inputsDir(): string {
    return path.join(this.dir, 'inputs');
  }

  get workDir(): string {
    return path.join(this.dir, 'work');
  }

  get outputDir(): string {
    return path.join(this.dir, 'output');
  }

  get outputVideo(): string {
    return path.join(this.outputDir, 'result.mp4');
  }

  get poster(): string {
    return path.join(this.outputDir, 'poster.jpg');
  }

  async prepare(): Promise<this> {
    await Promise.all([ensureDir(this.inputsDir), ensureDir(this.workDir), ensureDir(this.outputDir)]);
    return this;
  }
}
