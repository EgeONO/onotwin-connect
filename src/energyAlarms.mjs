export const createAlarmLoop = () => ({ enabled: false, url: null, intervalMs: null, status: () => ({ enabled: false }), round: async () => ({ ok: false, stage: 'off' }) })
