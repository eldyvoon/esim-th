import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { JobsService } from './jobs.service';

const POLL_MS = 1000;

/** Polls the job table in-process. Disabled with JOBS_WORKER=false (tests drain the queue explicitly). */
@Injectable()
export class JobsWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(JobsWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopping = false;
  private inFlight: Promise<void> = Promise.resolve();

  constructor(
    private readonly jobs: JobsService,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.env.JOBS_WORKER) return;
    this.timer = setInterval(() => {
      this.inFlight = this.tick();
    }, POLL_MS);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await this.inFlight;
  }

  private async tick(): Promise<void> {
    if (this.running || this.isStopping()) return;
    this.running = true;
    try {
      while ((await this.jobs.runDue()) > 0) {
        if (this.isStopping()) break;
      }
    } catch (error) {
      this.logger.error(error);
    } finally {
      this.running = false;
    }
  }

  /** Re-read each loop: shutdown can flip the flag while runDue is awaited. */
  private isStopping(): boolean {
    return this.stopping;
  }
}
