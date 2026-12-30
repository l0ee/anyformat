import { describe, expect, it } from 'vitest';
import { UniversalTaskItem } from './types';
import { DEFAULT_QUEUE_FILTERS, filterUniversalTasks, hasQueueFilters, UniversalFilterOptions } from './universalFilter';

describe('filterUniversalTasks', () => {
  const sampleItems: UniversalTaskItem[] = [
    {
      id: '1',
      file: new File([], 'photo.png'),
      name: 'photo.png',
      sourceExt: 'png',
      targetExt: 'webp',
      status: 'completed',
      progress: 100,
    },
    {
      id: '2',
      file: new File([], 'doc.pdf'),
      name: 'doc.pdf',
      sourceExt: 'pdf',
      targetExt: 'png',
      status: 'error',
      progress: 0,
    },
    {
      id: '3',
      file: new File([], 'logo.svg'),
      name: 'logo.svg',
      sourceExt: 'svg',
      targetExt: 'png',
      status: 'idle',
      progress: 0,
    },
  ];

  it('filters by status correctly', () => {
    const res = filterUniversalTasks(sampleItems, {
      statusFilter: 'completed',
      categoryFilter: 'all',
      searchQuery: '',
    });
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('1');
  });

  it('filters by category correctly', () => {
    const res = filterUniversalTasks(sampleItems, {
      statusFilter: 'all',
      categoryFilter: 'document',
      searchQuery: '',
    });
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('2');
  });

  it('filters by search query correctly', () => {
    const res = filterUniversalTasks(sampleItems, {
      statusFilter: 'all',
      categoryFilter: 'all',
      searchQuery: 'logo',
    });
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('3');
  });

  it('sorts normalized HEIC files by the original size shown in the queue', () => {
    const photo = { ...sampleItems[0], sourceExt: 'heic', file: new File(['png'], 'photo.heic'), sourceBytes: 12 };
    const other = { ...sampleItems[2], file: new File(['vector'], 'logo.svg') };
    const sorted = filterUniversalTasks([photo, other], { ...DEFAULT_QUEUE_FILTERS, sortBy: 'size' });
    expect(sorted.map((item) => item.id)).toEqual([other.id, photo.id]);
  });

  it('sorts queue items by name and size correctly', () => {
    const sortItems: UniversalTaskItem[] = [
      {
        id: '1',
        file: { name: 'zebra.png', size: 3000 } as File,
        name: 'zebra.png',
        sourceExt: 'png',
        targetExt: 'webp',
        status: 'completed',
        progress: 100,
      },
      {
        id: '2',
        file: { name: 'apple.png', size: 1000 } as File,
        name: 'apple.png',
        sourceExt: 'png',
        targetExt: 'webp',
        status: 'idle',
        progress: 0,
      },
      {
        id: '3',
        file: { name: 'monkey.png', size: 2000 } as File,
        name: 'monkey.png',
        sourceExt: 'png',
        targetExt: 'webp',
        status: 'error',
        progress: 0,
      },
    ];

    const byName = filterUniversalTasks(sortItems, {
      statusFilter: 'all',
      categoryFilter: 'all',
      searchQuery: '',
      sortBy: 'name',
    });
    expect(byName.map((i) => i.name)).toEqual(['apple.png', 'monkey.png', 'zebra.png']);

    const bySizeDesc = filterUniversalTasks(sortItems, {
      statusFilter: 'all',
      categoryFilter: 'all',
      searchQuery: '',
      sortBy: 'size',
      sortOrder: 'desc',
    });
    expect(bySizeDesc.map((i) => i.name)).toEqual(['zebra.png', 'monkey.png', 'apple.png']);
  });

  const orderedItems: UniversalTaskItem[] = [
    { ...sampleItems[0], id: 'zebra', name: 'zebra.png', file: new File(['123'], 'zebra.png') },
    { ...sampleItems[0], id: 'apple-first', name: 'apple.png', file: new File(['1'], 'apple.png') },
    { ...sampleItems[2], id: 'vector', name: 'apple.svg', file: new File(['12'], 'apple.svg') },
    { ...sampleItems[0], id: 'apple-second', name: 'apple.png', file: new File(['1'], 'apple.png') },
    { ...sampleItems[1], id: 'document', name: 'manual.pdf', file: new File(['1234'], 'manual.pdf') },
  ];

  it.each<{
    sortBy: UniversalFilterOptions['sortBy'];
    sortOrder?: UniversalFilterOptions['sortOrder'];
    expected: string[];
  }>([
    { sortBy: 'name', expected: ['apple-first', 'apple-second', 'vector', 'document', 'zebra'] },
    { sortBy: 'name', sortOrder: 'desc', expected: ['zebra', 'document', 'vector', 'apple-first', 'apple-second'] },
    { sortBy: 'size', sortOrder: 'asc', expected: ['apple-first', 'apple-second', 'vector', 'zebra', 'document'] },
    { sortBy: 'size', sortOrder: 'desc', expected: ['document', 'zebra', 'vector', 'apple-first', 'apple-second'] },
    { sortBy: 'status', sortOrder: 'asc', expected: ['zebra', 'apple-first', 'apple-second', 'document', 'vector'] },
    { sortBy: 'default', sortOrder: 'desc', expected: ['zebra', 'apple-first', 'vector', 'apple-second', 'document'] },
    { sortBy: undefined, expected: ['zebra', 'apple-first', 'vector', 'apple-second', 'document'] },
  ])('keeps equal keys stable for $sortBy ($sortOrder)', ({ sortBy, sortOrder, expected }) => {
    const result = filterUniversalTasks(orderedItems, { ...DEFAULT_QUEUE_FILTERS, sortBy, sortOrder });
    expect(result.map((item) => item.id)).toEqual(expected);
  });

  it.each(['name', 'size'] as const)('combines descending %s sorting with category, status and search filters', (sortBy) => {
    const items = [
      ...orderedItems,
      { ...sampleItems[0], id: 'wrong-status', name: 'apple-idle.png', status: 'idle' as const },
      { ...sampleItems[2], id: 'wrong-category', name: 'apple.svg', status: 'completed' as const },
      { ...sampleItems[0], id: 'wrong-query', name: 'photo.png' },
    ];
    const result = filterUniversalTasks(items, {
      statusFilter: 'completed',
      categoryFilter: 'image',
      searchQuery: '  A  ',
      sortBy,
      sortOrder: 'desc',
    });
    expect(result.map((item) => item.id)).toEqual(['zebra', 'apple-first', 'apple-second']);
  });

  it('does not mutate the input order, settings or completed results when sorting', () => {
    const resultBlob = new Blob(['converted']);
    const items = orderedItems.map((item) => Object.freeze({
      ...item,
      imageOptions: Object.freeze({ width: 32, quality: 0.8 }),
      resultBlob,
      resultFilename: `${item.id}.webp`,
      resultUrl: `blob:${item.id}`,
    }));
    const original = [...items];
    Object.freeze(items);

    for (const sortBy of ['name', 'size', 'status'] as const) {
      const result = filterUniversalTasks(items, { ...DEFAULT_QUEUE_FILTERS, sortBy, sortOrder: 'desc' });
      expect(result).not.toBe(items);
      expect(items).toEqual(original);
      for (const item of result) expect(item).toBe(original.find((originalItem) => originalItem.id === item.id));
    }
  });

  it('restores insertion order and all files when filters are reset', () => {
    const filters: UniversalFilterOptions = {
      statusFilter: 'completed', categoryFilter: 'image', searchQuery: 'apple', sortBy: 'name', sortOrder: 'desc',
    };
    expect(hasQueueFilters(filters)).toBe(true);
    expect(filterUniversalTasks(orderedItems, filters)).toHaveLength(2);
    expect(hasQueueFilters(DEFAULT_QUEUE_FILTERS)).toBe(false);
    expect(filterUniversalTasks(orderedItems, DEFAULT_QUEUE_FILTERS)).toEqual(orderedItems);
  });
});
