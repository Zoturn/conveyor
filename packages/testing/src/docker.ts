import { execFileSync } from 'node:child_process';

/**
 * Is there a Docker daemon to talk to?
 *
 * Synchronous, because the answer decides whether a `describe` block is
 * declared or skipped, and jest wants that while the file is still loading.
 * Asked before Testcontainers gets a chance to fail, because its own error for
 * a missing daemon buries the one fact the reader needs under a wall of
 * connection detail.
 */
export function isDockerAvailable(): boolean {
  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * What to do when Docker is not there.
 *
 * Locally, say so plainly and let the suite skip - a developer without Docker
 * running should still get a green unit run and an obvious reason this suite
 * did nothing. In CI, throw: a suite that silently tests nothing reports the
 * same green as a suite that passed, which makes it worse than a red build.
 */
export function refuseOrWarnAboutMissingDocker(suite: string): void {
  const message =
    `Docker is not available, so the ${suite} cannot run.\n` +
    'Start Docker Desktop, or any daemon `docker info` can reach, and try again.';

  if (process.env['CI']) {
    throw new Error(
      `${message}\nFailing because CI is set: skipped does not count as passed.`,
    );
  }

  console.warn(`\n${message}\nSkipping it.\n`);
}
