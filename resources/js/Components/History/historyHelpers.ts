export type HistoryStatus = 'running' | 'unverified' | 'verified';

export function getHistoryStatus(h: { end_time?: string | null; verification_status?: string }): HistoryStatus {
    if (!h.end_time) return 'running';
    return h.verification_status === 'verified' ? 'verified' : 'unverified';
}

export function compareF0(systemF0: number, targetF0: number | null | undefined): 'VALID' | 'FAIL' | null {
    if (targetF0 === null || targetF0 === undefined || Number.isNaN(targetF0) || Number.isNaN(systemF0)) return null;
    return systemF0 < targetF0 ? 'FAIL' : 'VALID';
}

export interface HistoryFilter {
    status: 'all' | HistoryStatus;
    groupId: 'all' | number;
    query: string;
}

export function filterHistories<T extends { end_time?: string | null; verification_status?: string; group_id?: number | null; product?: string | null; batch_code?: string | null }>(list: T[], f: HistoryFilter): T[] {
    const q = f.query.trim().toLowerCase();
    return list.filter((h) => {
        if (f.status !== 'all' && getHistoryStatus(h) !== f.status) return false;
        if (f.groupId !== 'all' && h.group_id !== f.groupId) return false;
        if (q && !`${h.product ?? ''} ${h.batch_code ?? ''}`.toLowerCase().includes(q)) return false;
        return true;
    });
}

/**
 * Deduplikasi daftar log berdasarkan detik timestamp (1 detik maksimal 1 data).
 * Jika ada beberapa entri dalam detik yang sama, ubah/timpa dengan data & timestamp terbaru.
 */
export function deduplicateLogsBySecond<T extends Record<string, any>>(logs: T[]): T[] {
    if (!Array.isArray(logs) || logs.length <= 1) {
        return Array.isArray(logs) ? [...logs] : [];
    }

    const indexed = logs.map((item, idx) => {
        const rawTs = item?.created_at ?? item?.timestamp ?? null;
        const parsed = rawTs ? new Date(rawTs).getTime() : NaN;
        const ms = Number.isFinite(parsed) ? parsed : null;
        return { item, ms, idx };
    });

    indexed.sort((a, b) => {
        if (a.ms !== null && b.ms !== null && a.ms !== b.ms) return a.ms - b.ms;
        return a.idx - b.idx;
    });

    const bySecond = new Map<number, T>();
    const withoutTs: T[] = [];

    for (const entry of indexed) {
        if (entry.ms === null) {
            withoutTs.push(entry.item);
            continue;
        }
        const secondKey = Math.floor(entry.ms / 1000);
        // Karena sudah terurut kronologis (timestamp naik, lalu urutan masuk),
        // penimpaan otomatis mempertahankan data dengan timestamp terbaru pada detik tersebut.
        bySecond.set(secondKey, entry.item);
    }

    return [...Array.from(bySecond.values()), ...withoutTs];
}
