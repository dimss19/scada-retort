import { describe, expect, it } from 'vitest';
import { deduplicateLogsBySecond } from './historyHelpers';

describe('deduplicateLogsBySecond', () => {
    it('keeps only 1 entry per second using the latest timestamp and value', () => {
        const input = [
            { pv: 1000, created_at: '2026-12-06T10:00:10.100Z' },
            { pv: 1008, created_at: '2026-12-06T10:00:10.900Z' },
            { pv: 1015, created_at: '2026-12-06T10:00:11.050Z' },
            { pv: 1012, created_at: '2026-12-06T10:00:10.450Z' },
        ];

        const result = deduplicateLogsBySecond(input);

        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({ pv: 1008, created_at: '2026-12-06T10:00:10.900Z' });
        expect(result[1]).toEqual({ pv: 1015, created_at: '2026-12-06T10:00:11.050Z' });
    });

    it('uses the last received entry when timestamps are identical down to the millisecond', () => {
        const input = [
            { pv: 1200, created_at: '2026-12-06T10:00:10.000Z' },
            { pv: 1205, created_at: '2026-12-06T10:00:10.000Z' },
        ];

        const result = deduplicateLogsBySecond(input);

        expect(result).toHaveLength(1);
        expect(result[0].pv).toBe(1205);
    });
});
