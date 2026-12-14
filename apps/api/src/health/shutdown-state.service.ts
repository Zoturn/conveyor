import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';

/**
 * Whether this process is on its way out.
 *
 * One boolean, but it is the difference between a rolling deploy that drops
 * requests and one that does not. When a pod is terminating, the orchestrator
 * sends `SIGTERM` and *at the same time* starts removing the pod from the
 * service's endpoints - those two are not ordered, so for a short window the
 * pod is shutting down and still being sent traffic. Failing readiness is how
 * the pod says "stop sending" during that window.
 *
 * `onModuleDestroy` is the first of Nest's three shutdown phases, which is
 * where this belongs: the flag should be true for the whole of the shutdown,
 * not just its last phase. Nest runs it on `app.close()`, and
 * `enableShutdownHooks()` in `main.ts` is what makes a signal call `close()`.
 */
@Injectable()
export class ShutdownState implements OnModuleDestroy {
  private readonly log = new Logger(ShutdownState.name);
  private shuttingDown = false;

  get draining(): boolean {
    return this.shuttingDown;
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
    this.log.log('Shutting down: failing readiness and refusing new uploads');
  }
}
