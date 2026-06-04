/**
 * Filesystem REST endpoint schemas (REST.md §3.9, Chains 9 + 10 / W10).
 */

import { describe, expect, it } from 'vitest';

import {
  fsListManyRequestSchema,
  fsListManyResponseSchema,
  fsListRequestSchema,
  fsListResponseSchema,
  fsReadRequestSchema,
  fsReadResponseSchema,
  fsStatManyRequestSchema,
  fsStatManyResponseSchema,
  fsStatRequestSchema,
} from '../rest/fs';

describe('fsListRequestSchema', () => {
  it('applies all defaults on empty body', () => {
    const parsed = fsListRequestSchema.parse({});
    expect(parsed).toEqual({
      path: '.',
      depth: 1,
      limit: 200,
      show_hidden: false,
      follow_gitignore: true,
      sort: 'type_first',
      include_git_status: false,
    });
  });

  it('round-trips a fully populated request', () => {
    const body = {
      path: 'src',
      depth: 3,
      limit: 500,
      show_hidden: true,
      follow_gitignore: false,
      exclude_globs: ['**/node_modules/**'],
      sort: 'mtime_desc' as const,
      include_git_status: true,
    };
    expect(fsListRequestSchema.parse(body)).toEqual(body);
  });

  it('rejects depth > 10', () => {
    expect(fsListRequestSchema.safeParse({ depth: 11 }).success).toBe(false);
  });

  it('rejects limit > 1000', () => {
    expect(fsListRequestSchema.safeParse({ limit: 1001 }).success).toBe(false);
  });
});

describe('fsListResponseSchema', () => {
  it('round-trips an empty truncated:false response', () => {
    expect(
      fsListResponseSchema.parse({ items: [], truncated: false }),
    ).toEqual({ items: [], truncated: false });
  });

  it('round-trips a response with children_by_path', () => {
    const r = {
      items: [
        {
          path: 'src',
          name: 'src',
          kind: 'directory' as const,
          modified_at: '2026-06-04T10:00:00.000Z',
          child_count: 2,
        },
      ],
      children_by_path: {
        src: [
          {
            path: 'src/index.ts',
            name: 'index.ts',
            kind: 'file' as const,
            size: 100,
            modified_at: '2026-06-04T10:00:00.000Z',
          },
        ],
      },
      truncated: false,
    };
    expect(fsListResponseSchema.parse(r)).toEqual(r);
  });
});

describe('fsReadRequestSchema', () => {
  it('applies defaults', () => {
    const parsed = fsReadRequestSchema.parse({ path: 'a.ts' });
    expect(parsed).toEqual({
      path: 'a.ts',
      offset: 0,
      length: 1_048_576,
      encoding: 'auto',
    });
  });

  it('rejects length > 10 MB', () => {
    expect(
      fsReadRequestSchema.safeParse({ path: 'a', length: 10_485_761 }).success,
    ).toBe(false);
  });

  it('rejects empty path', () => {
    expect(fsReadRequestSchema.safeParse({ path: '' }).success).toBe(false);
  });

  it('rejects negative offset', () => {
    expect(
      fsReadRequestSchema.safeParse({ path: 'a', offset: -1 }).success,
    ).toBe(false);
  });
});

describe('fsReadResponseSchema', () => {
  it('round-trips a text response', () => {
    const r = {
      path: 'a.ts',
      content: 'hello',
      encoding: 'utf-8' as const,
      size: 5,
      truncated: false,
      etag: 'deadbeef',
      mime: 'text/typescript',
      language_id: 'typescript',
      line_count: 1,
      is_binary: false,
    };
    expect(fsReadResponseSchema.parse(r)).toEqual(r);
  });

  it('round-trips a base64 response with line_count omitted', () => {
    const r = {
      path: 'a.png',
      content: 'iVBORw0KGgo=',
      encoding: 'base64' as const,
      size: 9,
      truncated: false,
      etag: 'cafebabe',
      mime: 'image/png',
      is_binary: true,
    };
    expect(fsReadResponseSchema.parse(r)).toEqual(r);
  });
});

describe('fsListManyRequestSchema', () => {
  it('requires at least one path', () => {
    expect(fsListManyRequestSchema.safeParse({ paths: [] }).success).toBe(false);
  });

  it('caps paths at 100', () => {
    const paths = Array.from({ length: 101 }, (_, i) => `p${i}`);
    expect(fsListManyRequestSchema.safeParse({ paths }).success).toBe(false);
  });

  it('applies depth/limit defaults', () => {
    const parsed = fsListManyRequestSchema.parse({ paths: ['a', 'b'] });
    expect(parsed.depth).toBe(1);
    expect(parsed.limit).toBe(200);
  });
});

describe('fsListManyResponseSchema', () => {
  it('round-trips a per-path results map with partial_errors', () => {
    const r = {
      results: {
        src: [
          {
            path: 'src/index.ts',
            name: 'index.ts',
            kind: 'file' as const,
            size: 100,
            modified_at: '2026-06-04T10:00:00.000Z',
          },
        ],
      },
      partial_errors: {
        'does/not/exist': { code: 40409, msg: 'fs.path_not_found' },
      },
    };
    expect(fsListManyResponseSchema.parse(r)).toEqual(r);
  });
});

describe('fsStatRequestSchema', () => {
  it('requires non-empty path', () => {
    expect(fsStatRequestSchema.safeParse({ path: '' }).success).toBe(false);
    expect(fsStatRequestSchema.parse({ path: 'a' })).toEqual({ path: 'a' });
  });
});

describe('fsStatManyRequestSchema', () => {
  it('caps paths at 1000', () => {
    const paths = Array.from({ length: 1001 }, (_, i) => `p${i}`);
    expect(fsStatManyRequestSchema.safeParse({ paths }).success).toBe(false);
  });

  it('accepts exactly 1000 paths', () => {
    const paths = Array.from({ length: 1000 }, (_, i) => `p${i}`);
    expect(fsStatManyRequestSchema.safeParse({ paths }).success).toBe(true);
  });

  it('rejects empty paths array', () => {
    expect(fsStatManyRequestSchema.safeParse({ paths: [] }).success).toBe(false);
  });
});

describe('fsStatManyResponseSchema', () => {
  it('accepts null per-path entries (miss marker)', () => {
    const r = {
      entries: {
        present: {
          path: 'present',
          name: 'present',
          kind: 'file' as const,
          modified_at: '2026-06-04T10:00:00.000Z',
        },
        missing: null,
      },
    };
    expect(fsStatManyResponseSchema.parse(r)).toEqual(r);
  });
});
