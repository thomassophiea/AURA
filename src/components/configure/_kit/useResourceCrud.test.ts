import { describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from 'sonner';
import { useResourceCrud } from './useResourceCrud';
import { ConfigureApiError } from '../../../services/configure';

const opts = { resourceLabel: 'thing', getId: (r: { id: string }) => r.id, getName: (r: { id: string }) => r.id };

function serviceFailingWith(status: number) {
  return {
    list: vi.fn().mockRejectedValue(new ConfigureApiError('list', '/v3/xlocation', status, 'nope')),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  };
}

describe('useResourceCrud unsupported state', () => {
  it('reports a 404 list as unsupported, without an error toast', async () => {
    vi.mocked(toast.error).mockClear();
    const svc = serviceFailingWith(404);
    const { result } = renderHook(() => useResourceCrud(svc as never, opts));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.unsupported).toBe(true);
    expect(result.current.items).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps any other failure a loud error, not "unsupported"', async () => {
    vi.mocked(toast.error).mockClear();
    const svc = serviceFailingWith(500);
    const { result } = renderHook(() => useResourceCrud(svc as never, opts));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.unsupported).toBe(false);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});
