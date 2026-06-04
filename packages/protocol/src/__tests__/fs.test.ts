/**
 * Filesystem entity schemas (SCHEMAS.md §9.2 / Chains 9 + 10).
 */

import { describe, expect, it } from 'vitest';

import {
  fsEntrySchema,
  fsGitStatusSchema,
  fsKindSchema,
  type FsEntry,
} from '../fs';

describe('fsKindSchema', () => {
  it.each(['file', 'directory', 'symlink'] as const)('accepts %s', (k) => {
    expect(fsKindSchema.parse(k)).toBe(k);
  });

  it("rejects agent-core-ish 'dir' / 'other' literals", () => {
    expect(fsKindSchema.safeParse('dir').success).toBe(false);
    expect(fsKindSchema.safeParse('other').success).toBe(false);
  });
});

describe('fsGitStatusSchema', () => {
  it.each([
    'clean',
    'modified',
    'added',
    'deleted',
    'renamed',
    'untracked',
    'ignored',
    'conflicted',
  ] as const)('accepts %s', (s) => {
    expect(fsGitStatusSchema.parse(s)).toBe(s);
  });

  it('rejects unknown git status', () => {
    expect(fsGitStatusSchema.safeParse('staged').success).toBe(false);
  });
});

describe('fsEntrySchema', () => {
  const minimal: FsEntry = {
    path: 'src/index.ts',
    name: 'index.ts',
    kind: 'file',
    modified_at: '2026-06-04T10:00:00.000Z',
  };

  it('round-trips a minimal file entry (no optional fields)', () => {
    expect(fsEntrySchema.parse(minimal)).toEqual(minimal);
  });

  it('round-trips a fully populated entry', () => {
    const full: FsEntry = {
      ...minimal,
      size: 1234,
      etag: 'abcdef',
      mime: 'text/typescript',
      language_id: 'typescript',
      is_binary: false,
      git_status: 'modified',
    };
    expect(fsEntrySchema.parse(full)).toEqual(full);
  });

  it('round-trips a directory with child_count', () => {
    const dir: FsEntry = {
      path: 'src',
      name: 'src',
      kind: 'directory',
      modified_at: '2026-06-04T10:00:00.000Z',
      child_count: 42,
    };
    expect(fsEntrySchema.parse(dir).child_count).toBe(42);
  });

  it('round-trips a symlink with is_symlink_to', () => {
    const sym: FsEntry = {
      path: 'link',
      name: 'link',
      kind: 'symlink',
      modified_at: '2026-06-04T10:00:00.000Z',
      is_symlink_to: 'target',
    };
    expect(fsEntrySchema.parse(sym).is_symlink_to).toBe('target');
  });

  it('rejects negative size', () => {
    expect(fsEntrySchema.safeParse({ ...minimal, size: -1 }).success).toBe(false);
  });

  it('rejects malformed modified_at (no timezone)', () => {
    const bad = { ...minimal, modified_at: '2026-06-04T10:00:00' };
    expect(fsEntrySchema.safeParse(bad).success).toBe(false);
  });

  it('rejects negative child_count', () => {
    const bad: unknown = {
      path: 'src',
      name: 'src',
      kind: 'directory',
      modified_at: '2026-06-04T10:00:00.000Z',
      child_count: -1,
    };
    expect(fsEntrySchema.safeParse(bad).success).toBe(false);
  });
});
