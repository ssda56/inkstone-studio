import { describe, expect, it, vi } from 'vitest';
import { saveCoordinator } from '@/core/saveCoordinator';
import { vaultService } from '@/core/vaultService';
import { vaultExternalMutex } from '@/features/workspace/externalMutex';
import {
  cleanupUnreferencedAssetsExclusive,
  flushAllBeforeExternal,
  runVaultExternal,
} from '@/features/workspace/vaultExternal';

describe('vault external mutex', () => {
  it('runs external tasks FIFO and never overlaps history deletion/GC work', async () => {
    const events: string[] = [];
    let release!: () => void;
    const first = vaultExternalMutex.run(async () => {
      events.push('first:start');
      await new Promise<void>((resolve) => { release = resolve; });
      events.push('first:end');
      return 1;
    });
    const second = vaultExternalMutex.run(async () => {
      events.push('second:run');
      return 2;
    });
    await vi.waitFor(() => expect(events).toEqual(['first:start']));
    expect(vaultExternalMutex.busy).toBe(true);
    release();
    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(2);
    expect(events).toEqual(['first:start', 'first:end', 'second:run']);
    expect(vaultExternalMutex.busy).toBe(false);
  });

  it('releases the lock when a task throws', async () => {
    await expect(vaultExternalMutex.run(async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
    await expect(vaultExternalMutex.run(async () => 42)).resolves.toBe(42);
    expect(vaultExternalMutex.busy).toBe(false);
  });
});

describe('flushAll gate before destructive external operations', () => {
  it('aborts when any note flush was rejected and surfaces the reason', async () => {
    vi.spyOn(saveCoordinator, 'flushAll').mockResolvedValue([
      { status: 'rejected', reason: new Error('disk full') },
    ]);
    const task = vi.fn(async () => 1);
    await expect(runVaultExternal(task)).rejects.toThrow(/disk full/);
    expect(task).not.toHaveBeenCalled();
  });

  it('aborts while composing, saving, unreadable or draft work remains unsettled', async () => {
    vi.spyOn(saveCoordinator, 'flushAll').mockResolvedValue([]);
    vi.spyOn(saveCoordinator, 'hasUnsettledWork').mockReturnValue(true);
    const task = vi.fn(async () => 1);
    await expect(runVaultExternal(task)).rejects.toThrow(/仍有未完成/);
    expect(task).not.toHaveBeenCalled();
  });

  it('flushes the whole vault before the task starts', async () => {
    const events: string[] = [];
    vi.spyOn(saveCoordinator, 'flushAll').mockImplementation(async () => { events.push('flushAll'); return []; });
    vi.spyOn(saveCoordinator, 'hasUnsettledWork').mockReturnValue(false);
    const task = vi.fn(async () => { events.push('task'); return 7; });
    await expect(runVaultExternal(task)).resolves.toBe(7);
    expect(events).toEqual(['flushAll', 'task']);
  });

  it('runs full-vault GC only after the verified flushAll and passes no cherry-picked candidates', async () => {
    const events: string[] = [];
    vi.spyOn(saveCoordinator, 'flushAll').mockImplementation(async () => { events.push('flushAll'); return []; });
    vi.spyOn(saveCoordinator, 'hasUnsettledWork').mockReturnValue(false);
    const gc = vi.spyOn(vaultService, 'cleanupUnreferencedAssets').mockImplementation(async () => { events.push('gc'); return 2; });
    await expect(cleanupUnreferencedAssetsExclusive()).resolves.toBe(2);
    expect(events).toEqual(['flushAll', 'gc']);
    expect(gc).toHaveBeenCalledWith([]);
  });

  it('propagates a flushAll transport failure instead of treating it as success', async () => {
    vi.spyOn(saveCoordinator, 'flushAll').mockRejectedValue(new Error('storage offline'));
    await expect(flushAllBeforeExternal()).rejects.toThrow('storage offline');
  });
});
