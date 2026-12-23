// Messages between the main thread and the separation worker.

export const STEM_NAMES = ['vocals', 'other', 'bass', 'drums'] as const;
export type StemName = (typeof STEM_NAMES)[number];

export interface Stem {
  left: Float32Array;
  right: Float32Array;
}

export type WorkerRequest = {
  type: 'separate';
  left: Float32Array;
  right: Float32Array;
  /** Load the model one small piece at a time (slower, much less memory). */
  lowMemory: boolean;
};

export type WorkerResponse =
  | { type: 'progress'; stage: 'download' | 'load' | 'separate' | 'resample'; value: number; detail?: string }
  | { type: 'log'; message: string }
  | {
      type: 'result';
      backend: string;
      seconds: number;
      stems: Record<StemName, Stem>;
      /** Mono 22.05 kHz versions for analysis. */
      mono22k: Record<StemName, Float32Array>;
      /**
       * Mono 22.05 kHz "other" with guitar and piano taken out (6-stem server split only): where a lead
       * instrument such as a harmonica, sax or synth lead ends up on its own.
       */
      lead?: Float32Array;
    }
  | { type: 'error'; message: string };
