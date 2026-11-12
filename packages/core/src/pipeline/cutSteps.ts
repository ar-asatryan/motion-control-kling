import { ValidationError } from '../common/errors.js';
import { pathExists } from '../common/fs.js';
import type { Job } from '../domain/job/Job.js';
import { buildCutRender, cutFrameSize, type CutProject, type CutSource } from '../domain/job/cut.js';
import type { MediaProcessor, VideoInfo } from '../media/MediaProcessor.js';
import { PipelineStep, type StepContext } from './PipelineStep.js';

/** The file a source of a saved cut points at (always one of the cut's own files). */
export function cutFile(project: CutProject, source: CutSource): string {
  if (source.kind !== 'stored') throw new ValidationError('The cut refers to media that was not saved with it');
  const file = project.files[source.index];
  if (!file) throw new ValidationError('The cut refers to a missing file');
  return file.path;
}

/** Renders a video-editor timeline with ffmpeg (cut jobs: everything happens here). */
export class RenderCutStep extends PipelineStep {
  readonly stage = 'generating' as const;
  override readonly usesEncoder = true;

  constructor(private readonly media: MediaProcessor) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const file = job.artifacts.outputPath;
    return Boolean(file && (await pathExists(file)));
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const project = job.input.cut;
    if (!project) throw new ValidationError('This job has no timeline');
    job.reportProgress(0, 'Reading the clips');
    await checkpoint();

    const infos = new Map<string, VideoInfo>();
    for (const clip of project.clips) {
      const file = cutFile(project, clip.source);
      if (!(await pathExists(file))) throw new ValidationError('A clip’s video is missing from the job folder');
      if (!infos.has(file)) infos.set(file, await this.media.inspectVideo(file, signal));
    }
    const first = infos.get(cutFile(project, project.clips[0]!.source))!;
    const frame = cutFrameSize(project, first);
    const texts = project.texts.filter((t) => t.image).map((t) => ({ text: t, image: t.image! }));
    const music = project.music ? { path: cutFile(project, project.music.source) } : undefined;

    const plan = buildCutRender(
      project,
      project.clips.map((clip) => {
        const file = cutFile(project, clip.source);
        return { clip, path: file, hasAudio: infos.get(file)!.hasAudio };
      }),
      frame,
      { texts, music, output: workspace.outputVideo },
    );
    job.log('info', `Rendering ${project.clips.length} clip${project.clips.length === 1 ? '' : 's'} at ${frame.width}×${frame.height}, ${plan.durationSec.toFixed(1)} s`);
    await this.media.renderCut(plan.args, plan.durationSec, signal, (fraction) => {
      job.reportProgress(fraction * 0.98, `Rendering · ${Math.round(fraction * 100)}%`);
      void checkpoint({ throttle: true });
    });
    job.setArtifacts({ outputPath: workspace.outputVideo });
    job.reportProgress(1);
    await checkpoint();
  }
}
