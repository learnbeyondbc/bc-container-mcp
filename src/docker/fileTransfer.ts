/**
 * Chunked base64 file transfer between host and BC containers.
 *
 * Ported from bc-docker-manager VS Code extension (src/docker/bcContainerService.ts).
 * Works with BOTH Process and Hyper-V isolation (docker cp doesn't work with Hyper-V).
 *
 * Protocol:
 * - Write: host reads file → base64 chunks → docker exec -i stdin → container decodes+writes
 * - Read: container reads+base64 → docker exec stdout → host decodes+writes
 * - Chunk size: 49,152 bytes (48KB, multiple of 3 for clean base64 without padding)
 * - Backpressure: pauses read stream when stdin/write stream is full
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProcessManager } from '../process/processManager.js';
import { ContainerExec } from './containerExec.js';
import { AppError, ErrorCode } from '../errors.js';
import type { Logger } from '../logger.js';

/**
 * 49,152 bytes = 48 KB = 16,384 × 3. Every full chunk base64-encodes with
 * zero padding characters. Only the final (smaller) chunk may carry '=' padding.
 */
const FILE_TRANSFER_CHUNK = 49_152;

/** Maximum wall-clock time for a single file transfer (30 minutes). */
const FILE_TRANSFER_TIMEOUT_MS = 1_800_000;

export class FileTransfer {
  constructor(
    private readonly pm: ProcessManager,
    private readonly containerExec: ContainerExec,
    private readonly logger: Logger,
  ) {}

  /**
   * Write a host file into a container via streaming base64 over docker exec stdin.
   *
   * A single spawn replaces N sequential exec calls, eliminating per-chunk
   * PowerShell process startup overhead (~400ms each).
   */
  writeFile(
    containerName: string,
    hostPath: string,
    containerPath: string,
    timeoutMs = FILE_TRANSFER_TIMEOUT_MS,
  ): Promise<void> {
    if (!fs.existsSync(hostPath)) {
      throw new AppError(ErrorCode.PATH_VALIDATION_FAILED, `Host file not found: ${hostPath}`);
    }

    const ep = ContainerExec.escapePsPath(containerPath);
    const psCmd =
      `$s=[IO.File]::Create('${ep}');` +
      `while(($l=[Console]::In.ReadLine()) -ne $null){` +
      `$t=$l.Trim();if($t.Length -gt 0){$b=[Convert]::FromBase64String($t);$s.Write($b,0,$b.Length)}};` +
      `$s.Dispose()`;

    return new Promise<void>((resolve, reject) => {
      const proc = this.pm.spawn('docker', ['exec', '-i', containerName, 'powershell', '-NoProfile', '-Command', psCmd]);
      let stderr = '';
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        proc.kill();
        reject(err);
      };

      const timer = setTimeout(
        () => fail(new AppError(ErrorCode.FILE_TRANSFER_FAILED, 'File transfer timed out')),
        timeoutMs,
      );

      proc.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
      proc.on('error', (err: Error) => { clearTimeout(timer); fail(err); });
      proc.on('close', (code: number | null) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (code !== 0) {
          reject(new AppError(ErrorCode.FILE_TRANSFER_FAILED,
            ContainerExec.cleanPsError(stderr) || `Transfer process exited with code ${code}`));
        } else {
          this.logger.debug({ containerName, containerPath, hostPath }, 'File written to container');
          resolve();
        }
      });

      const readStream = fs.createReadStream(hostPath, { highWaterMark: FILE_TRANSFER_CHUNK });
      let pending = Buffer.alloc(0);

      readStream.on('data', (chunk: Buffer | string) => {
        const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const buf = pending.length ? Buffer.concat([pending, raw]) : raw;
        const usable = buf.length - (buf.length % 3);
        if (usable > 0) {
          const canContinue = proc.stdin!.write(buf.subarray(0, usable).toString('base64') + '\n');
          pending = Buffer.from(buf.subarray(usable));
          if (!canContinue) {
            readStream.pause();
            proc.stdin!.once('drain', () => readStream.resume());
          }
        } else {
          pending = Buffer.from(buf);
        }
      });

      readStream.on('end', () => {
        if (pending.length > 0) proc.stdin!.write(pending.toString('base64') + '\n');
        proc.stdin!.end();
      });

      readStream.on('error', (err: Error) => { clearTimeout(timer); fail(err); });
    });
  }

  /**
   * Read a file from a container to the host via streaming base64 over docker exec stdout.
   */
  readFile(
    containerName: string,
    containerPath: string,
    hostPath: string,
    timeoutMs = FILE_TRANSFER_TIMEOUT_MS,
  ): Promise<void> {
    const ep = ContainerExec.escapePsPath(containerPath);
    const psCmd =
      `$f=[IO.File]::OpenRead('${ep}');` +
      `$b=New-Object byte[] ${FILE_TRANSFER_CHUNK};` +
      `while(($r=$f.Read($b,0,${FILE_TRANSFER_CHUNK}))-gt 0){[Console]::Write([Convert]::ToBase64String($b,0,$r))};` +
      `$f.Close()`;

    return new Promise<void>((resolve, reject) => {
      const proc = this.pm.spawn('docker', ['exec', containerName, 'powershell', '-NoProfile', '-Command', psCmd]);
      const writeStream = fs.createWriteStream(hostPath);
      let b64Buf = '';
      let stderr = '';
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        writeStream.destroy();
        try { fs.unlinkSync(hostPath); } catch { /* ignore */ }
        reject(err);
      };

      const timer = setTimeout(() => { proc.kill(); fail(new AppError(ErrorCode.FILE_TRANSFER_FAILED, 'File transfer timed out')); }, timeoutMs);

      writeStream.on('error', (err: Error) => { clearTimeout(timer); proc.kill(); fail(err); });
      proc.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });

      proc.stdout!.on('data', (chunk: Buffer) => {
        b64Buf += chunk.toString('ascii');
        const usable = b64Buf.length - (b64Buf.length % 4);
        if (usable >= 4) {
          const decoded = Buffer.from(b64Buf.substring(0, usable), 'base64');
          b64Buf = b64Buf.substring(usable);
          const canContinue = writeStream.write(decoded);
          if (!canContinue) {
            proc.stdout!.pause();
            writeStream.once('drain', () => proc.stdout!.resume());
          }
        }
      });

      proc.on('error', (err: Error) => { clearTimeout(timer); fail(err); });
      proc.on('close', (code: number | null) => {
        clearTimeout(timer);
        if (settled) return;
        if (code !== 0) {
          fail(new AppError(ErrorCode.FILE_TRANSFER_FAILED,
            ContainerExec.cleanPsError(stderr) || `Transfer process exited with code ${code}`));
          return;
        }
        if (b64Buf.length > 0) {
          writeStream.write(Buffer.from(b64Buf, 'base64'));
          b64Buf = '';
        }
        writeStream.end(() => {
          settled = true;
          this.logger.debug({ containerName, containerPath, hostPath }, 'File read from container');
          resolve();
        });
      });
    });
  }

  /**
   * Copy a host directory into a container using zip transfer.
   * Compresses on host, transfers zip, expands inside container.
   */
  async writeDir(
    containerName: string,
    hostDir: string,
    containerDir: string,
  ): Promise<void> {
    const zipPath = path.join(os.tmpdir(), `bcmcp_${Date.now()}.zip`);
    const eZip = ContainerExec.escapePsPath(zipPath);
    const eHostDir = ContainerExec.escapePsPath(hostDir);
    const eContainerDir = ContainerExec.escapePsPath(containerDir);
    const containerZip = `${containerDir}.zip`;
    const eContainerZip = ContainerExec.escapePsPath(containerZip);

    try {
      await this.pm.exec(
        'powershell',
        ['-NoProfile', '-Command', `Compress-Archive -Path '${eHostDir}\\*' -DestinationPath '${eZip}' -Force`],
        { timeoutMs: 60_000 },
      );
      await this.containerExec.exec(
        containerName,
        `New-Item -Path '${eContainerDir}' -ItemType Directory -Force | Out-Null`,
        15_000,
      );
      await this.writeFile(containerName, zipPath, containerZip);
      await this.containerExec.exec(
        containerName,
        `Expand-Archive -Path '${eContainerZip}' -DestinationPath '${eContainerDir}' -Force; Remove-Item '${eContainerZip}' -Force -ErrorAction SilentlyContinue`,
        120_000,
      );
    } finally {
      fs.rmSync(zipPath, { force: true });
    }
  }
}
